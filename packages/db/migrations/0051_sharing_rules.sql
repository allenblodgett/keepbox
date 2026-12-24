-- Sharing rules (CLOUD-66, ADR-0046): administrators decide whether personal
-- and team spaces may share with people and groups, and with public links.
-- Team spaces must also turn each one on themselves. A share in a space that
-- doesn't allow it right now is suspended (hidden by row-level security), not
-- deleted, so turning sharing back on restores it.

-- Backfills below read and write row-protected tables.
SELECT set_config('app.system', 'on', true);
--> statement-breakpoint
CREATE TABLE "authz"."space_sharing" (
	"space_id" uuid PRIMARY KEY NOT NULL,
	"personal" boolean NOT NULL,
	"links" boolean DEFAULT false NOT NULL,
	"shares" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "admin"."instance" ADD COLUMN "personal_links" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "admin"."instance" ADD COLUMN "personal_shares" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "admin"."instance" ADD COLUMN "team_links" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "admin"."instance" ADD COLUMN "team_shares" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "authz"."grants" ADD COLUMN "space_id" uuid;--> statement-breakpoint
ALTER TABLE "authz"."space_sharing" ADD CONSTRAINT "space_sharing_space_id_spaces_id_fk" FOREIGN KEY ("space_id") REFERENCES "authz"."spaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "authz"."grants" ADD CONSTRAINT "grants_space_id_spaces_id_fk" FOREIGN KEY ("space_id") REFERENCES "authz"."spaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "grants_space_idx" ON "authz"."grants" USING btree ("space_id");
--> statement-breakpoint

-- The space a grantable resource lives in (null if it doesn't exist).
CREATE FUNCTION authz.resource_space(rtype text, rid uuid) RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT CASE rtype
    WHEN 'files.node' THEN (SELECT n.space_id FROM files.nodes n WHERE n.id = rid)
    WHEN 'media.album' THEN (SELECT a.space_id FROM media.albums a WHERE a.id = rid)
    WHEN 'media.asset' THEN (SELECT s.space_id FROM media.assets s WHERE s.id = rid)
    WHEN 'documents.document' THEN (SELECT d.space_id FROM documents.documents d WHERE d.id = rid)
  END
$$;
--> statement-breakpoint

-- Grants always carry their resource's space. Nodes can't change space (see
-- files.nodes_set_path), so setting it on insert is enough.
CREATE FUNCTION authz.grants_set_space() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.space_id := authz.resource_space(NEW.resource_type, NEW.resource_id);
  -- Only the system may write grants; leave anyone else to row-level security.
  IF NEW.space_id IS NULL AND authz.is_system() THEN
    RAISE EXCEPTION 'cannot share a % that does not exist', NEW.resource_type
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER grants_set_space BEFORE INSERT OR UPDATE OF resource_type, resource_id ON authz.grants
FOR EACH ROW EXECUTE FUNCTION authz.grants_set_space();
--> statement-breakpoint
UPDATE authz.grants SET space_id = authz.resource_space(resource_type, resource_id);
--> statement-breakpoint
-- Grants on things that no longer exist gave nobody anything.
DELETE FROM authz.grants WHERE space_id IS NULL;
--> statement-breakpoint
ALTER TABLE "authz"."grants" ALTER COLUMN "space_id" SET NOT NULL;
--> statement-breakpoint

-- Every space gets its switches. Team spaces start off, except that existing
-- team spaces keep what they already use, so nothing shared today breaks.
CREATE FUNCTION authz.spaces_add_sharing() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  prev text := current_setting('app.system', true);
BEGIN
  PERFORM set_config('app.system', 'on', true);
  INSERT INTO authz.space_sharing (space_id, personal) VALUES (NEW.id, NEW.kind = 'personal');
  PERFORM set_config('app.system', coalesce(prev, ''), true);
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER spaces_add_sharing AFTER INSERT ON authz.spaces
FOR EACH ROW EXECUTE FUNCTION authz.spaces_add_sharing();
--> statement-breakpoint
INSERT INTO authz.space_sharing (space_id, personal, links, shares)
SELECT s.id, s.kind = 'personal',
  EXISTS (
    SELECT 1 FROM sharing.links l
    WHERE l.space_id = s.id AND l.revoked_at IS NULL
      AND (l.expires_at IS NULL OR l.expires_at > now())
  ),
  EXISTS (
    SELECT 1 FROM authz.grants g
    WHERE g.space_id = s.id AND g.principal_type IN ('user', 'group')
      AND (g.expires_at IS NULL OR g.expires_at > now())
  )
FROM authz.spaces s;
--> statement-breakpoint

ALTER TABLE authz.space_sharing ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE authz.space_sharing FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
-- Only switches: anyone may read them, so the grants policy works for people
-- outside the space. Changes go through the application in system context.
CREATE POLICY space_sharing_select ON authz.space_sharing FOR SELECT USING (true);
--> statement-breakpoint
CREATE POLICY space_sharing_write ON authz.space_sharing FOR ALL USING (authz.is_system()) WITH CHECK (authz.is_system());
--> statement-breakpoint

-- Whether a grant to this kind of principal counts in this space right now.
-- `link` principals are public links; users and groups are shares.
CREATE FUNCTION authz.sharing_allows(sid uuid, ptype text) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT coalesce((
    SELECT CASE
      WHEN ss.personal AND ptype = 'link' THEN i.personal_links
      WHEN ss.personal THEN i.personal_shares
      WHEN ptype = 'link' THEN i.team_links AND ss.links
      ELSE i.team_shares AND ss.shares
    END
    FROM authz.space_sharing ss CROSS JOIN admin.instance i
    WHERE ss.space_id = sid
  ), false)
$$;
--> statement-breakpoint

-- Suspended grants disappear for everyone but the system, so every check that
-- reads grants (has_grant, my_granted_ids, effective_role, the content
-- policies) honors the rules without changing.
DROP POLICY grants_select ON authz.grants;
--> statement-breakpoint
CREATE POLICY grants_select ON authz.grants FOR SELECT USING (
  authz.is_system()
  OR (
    principal_id = ANY ((SELECT authz.principal_ids())::uuid[])
    AND authz.sharing_allows(space_id, principal_type)
  )
);
--> statement-breakpoint

-- users_with_access runs as the system, so it filters suspended grants itself.
CREATE OR REPLACE FUNCTION authz.users_with_access(rtype text, rid uuid) RETURNS SETOF uuid
LANGUAGE plpgsql STABLE AS $$
DECLARE
  target_space uuid;
  grant_ids uuid[];
  principals uuid[];
BEGIN
  IF NOT authz.is_system() THEN
    RAISE EXCEPTION 'authz.users_with_access needs system context' USING ERRCODE = 'insufficient_privilege';
  END IF;
  CASE rtype
    WHEN 'files.node' THEN
      SELECT n.space_id, n.path || n.id INTO target_space, grant_ids FROM files.nodes n WHERE n.id = rid;
    WHEN 'media.album' THEN
      SELECT a.space_id, ARRAY[a.id] INTO target_space, grant_ids FROM media.albums a WHERE a.id = rid;
    WHEN 'media.asset' THEN
      SELECT s.space_id, ARRAY[s.id] INTO target_space, grant_ids FROM media.assets s WHERE s.id = rid;
    WHEN 'pages.page' THEN
      SELECT p.space_id, '{}'::uuid[] INTO target_space, grant_ids FROM pages.pages p WHERE p.id = rid;
    WHEN 'authz.space' THEN
      SELECT s.id, '{}'::uuid[] INTO target_space, grant_ids FROM authz.spaces s WHERE s.id = rid;
    ELSE
      RAISE EXCEPTION 'unknown resource type %', rtype USING ERRCODE = 'invalid_parameter_value';
  END CASE;
  IF target_space IS NULL THEN
    RETURN;
  END IF;

  SELECT coalesce(array_agg(p), '{}') INTO principals FROM (
    SELECT m.principal_id AS p FROM authz.space_members m WHERE m.space_id = target_space
    UNION
    SELECT g.principal_id FROM authz.grants g
    WHERE rtype NOT IN ('authz.space', 'pages.page') AND g.resource_type = rtype AND g.resource_id = ANY (grant_ids)
      AND (g.expires_at IS NULL OR g.expires_at > now())
      AND authz.sharing_allows(g.space_id, g.principal_type)
    UNION
    SELECT g.principal_id FROM media.album_items ai
    JOIN authz.grants g ON g.resource_type = 'media.album' AND g.resource_id = ai.album_id
    WHERE rtype = 'media.asset' AND ai.asset_id = rid
      AND (g.expires_at IS NULL OR g.expires_at > now())
      AND authz.sharing_allows(g.space_id, g.principal_type)
  ) x;

  RETURN QUERY
  SELECT u.id FROM identity.users u
  WHERE u.status = 'active'
    AND (u.id = ANY (principals)
      OR EXISTS (SELECT 1 FROM authz.group_members gm WHERE gm.user_id = u.id AND gm.group_id = ANY (principals)));
END
$$;
--> statement-breakpoint

-- Changing a rule changes who can see what: tell open clients to re-check.
CREATE TRIGGER space_sharing_realtime
AFTER UPDATE ON authz.space_sharing
FOR EACH STATEMENT EXECUTE FUNCTION authz.access_realtime();
--> statement-breakpoint
CREATE TRIGGER instance_sharing_realtime
AFTER UPDATE OF personal_links, personal_shares, team_links, team_shares ON admin.instance
FOR EACH STATEMENT EXECUTE FUNCTION authz.access_realtime();
--> statement-breakpoint
SELECT set_config('app.system', '', true);
