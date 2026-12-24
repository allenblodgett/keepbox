-- CLOUD-20: the blob ledger is system-only, and version numbers are assigned
-- under a row lock so concurrent uploads to one file can't collide.

ALTER TABLE storage.blobs ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE storage.blobs FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
-- Foreign-key checks from versions/assets bypass RLS, so users can reference
-- a blob the system recorded for them without being able to read or change the ledger.
CREATE POLICY blobs_system_only ON storage.blobs FOR ALL
  USING (authz.is_system()) WITH CHECK (authz.is_system());
--> statement-breakpoint

CREATE FUNCTION files.versions_assign_number() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  -- Serialise version creation per file (runs as the caller; needs edit rights).
  PERFORM 1 FROM files.nodes WHERE id = NEW.node_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'file % not found', NEW.node_id USING ERRCODE = 'foreign_key_violation';
  END IF;
  SELECT coalesce(max(v.version_number), 0) + 1 INTO NEW.version_number
  FROM files.versions v WHERE v.node_id = NEW.node_id;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER versions_assign_number
BEFORE INSERT ON files.versions
FOR EACH ROW EXECUTE FUNCTION files.versions_assign_number();
--> statement-breakpoint
-- Versions stay immutable for users (no user UPDATE policy). System maintenance
-- may still update them, e.g. to record a move to another storage pool (CLOUD-38).
CREATE POLICY versions_system_update ON files.versions FOR UPDATE
  USING (authz.is_system()) WITH CHECK (authz.is_system());
