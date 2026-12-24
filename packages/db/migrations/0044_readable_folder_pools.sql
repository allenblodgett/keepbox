CREATE TABLE "storage"."mirror_dirty" (
	"space_id" uuid PRIMARY KEY NOT NULL,
	"since" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
-- Readable folder pools: which spaces' on-disk copy needs catching up. System-only.
ALTER TABLE storage.mirror_dirty ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE storage.mirror_dirty FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY mirror_dirty_system_only ON storage.mirror_dirty FOR ALL
  USING (authz.is_system()) WITH CHECK (authz.is_system());
--> statement-breakpoint
CREATE FUNCTION storage.mirror_mark(spaces uuid[]) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  prev text := current_setting('app.system', true);
BEGIN
  IF spaces IS NULL OR cardinality(spaces) = 0 THEN
    RETURN;
  END IF;
  PERFORM set_config('app.system', 'on', true);
  INSERT INTO storage.mirror_dirty (space_id)
  SELECT DISTINCT s FROM unnest(spaces) AS s WHERE s IS NOT NULL
  ON CONFLICT (space_id) DO NOTHING;
  PERFORM set_config('app.system', coalesce(prev, ''), true);
END
$$;
--> statement-breakpoint
-- One mark per statement and space, however many rows it touched (a moved folder
-- of 10,000 files is one catch-up).
CREATE FUNCTION storage.mirror_by_space_id() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM storage.mirror_mark(ARRAY(SELECT DISTINCT space_id FROM o));
  ELSE
    PERFORM storage.mirror_mark(ARRAY(SELECT DISTINCT space_id FROM n));
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE FUNCTION storage.mirror_by_id() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM storage.mirror_mark(ARRAY(SELECT id FROM o));
  ELSE
    PERFORM storage.mirror_mark(ARRAY(SELECT id FROM n));
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER nodes_mirror_insert AFTER INSERT ON files.nodes
REFERENCING NEW TABLE AS n FOR EACH STATEMENT EXECUTE FUNCTION storage.mirror_by_space_id();
--> statement-breakpoint
CREATE TRIGGER nodes_mirror_update AFTER UPDATE ON files.nodes
REFERENCING NEW TABLE AS n FOR EACH STATEMENT EXECUTE FUNCTION storage.mirror_by_space_id();
--> statement-breakpoint
CREATE TRIGGER nodes_mirror_delete AFTER DELETE ON files.nodes
REFERENCING OLD TABLE AS o FOR EACH STATEMENT EXECUTE FUNCTION storage.mirror_by_space_id();
--> statement-breakpoint
CREATE TRIGGER assets_mirror_insert AFTER INSERT ON media.assets
REFERENCING NEW TABLE AS n FOR EACH STATEMENT EXECUTE FUNCTION storage.mirror_by_space_id();
--> statement-breakpoint
CREATE TRIGGER assets_mirror_update AFTER UPDATE ON media.assets
REFERENCING NEW TABLE AS n FOR EACH STATEMENT EXECUTE FUNCTION storage.mirror_by_space_id();
--> statement-breakpoint
CREATE TRIGGER assets_mirror_delete AFTER DELETE ON media.assets
REFERENCING OLD TABLE AS o FOR EACH STATEMENT EXECUTE FUNCTION storage.mirror_by_space_id();
--> statement-breakpoint
CREATE TRIGGER spaces_mirror_update AFTER UPDATE ON authz.spaces
REFERENCING NEW TABLE AS n FOR EACH STATEMENT EXECUTE FUNCTION storage.mirror_by_id();
--> statement-breakpoint
CREATE TRIGGER spaces_mirror_delete AFTER DELETE ON authz.spaces
REFERENCING OLD TABLE AS o FOR EACH STATEMENT EXECUTE FUNCTION storage.mirror_by_id();
