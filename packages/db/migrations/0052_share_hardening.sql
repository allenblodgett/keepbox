-- Sharing hardening (security review M2, L6).
--
-- Shares and public links made by someone whose account is disabled are
-- suspended until the account is enabled again: hidden by row-level security
-- like a share the space's sharing rules pause (CLOUD-66), never deleted.
-- Shares made by someone who lost their access are removed by the
-- application when that happens (packages/authz revokeSharesOfLostAccess).
--
-- Links count wrong passwords across all visitors, so guessing is limited
-- per link and not only per address.

ALTER TABLE "sharing"."links" ADD COLUMN "failed_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "sharing"."links" ADD COLUMN "locked_until" timestamp with time zone;
--> statement-breakpoint

-- Whether shares made by this person count. Null (made by the system) and
-- people who no longer exist count; disabled accounts' shares don't.
CREATE FUNCTION authz.grantor_active(uid uuid) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT uid IS NULL
    OR NOT EXISTS (SELECT 1 FROM identity.users u WHERE u.id = uid AND u.status <> 'active')
$$;
--> statement-breakpoint
DROP POLICY grants_select ON authz.grants;
--> statement-breakpoint
CREATE POLICY grants_select ON authz.grants FOR SELECT USING (
  authz.is_system()
  OR (
    principal_id = ANY ((SELECT authz.principal_ids())::uuid[])
    AND authz.sharing_allows(space_id, principal_type)
    AND authz.grantor_active(granted_by)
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
      AND authz.grantor_active(g.granted_by)
    UNION
    SELECT g.principal_id FROM media.album_items ai
    JOIN authz.grants g ON g.resource_type = 'media.album' AND g.resource_id = ai.album_id
    WHERE rtype = 'media.asset' AND ai.asset_id = rid
      AND (g.expires_at IS NULL OR g.expires_at > now())
      AND authz.sharing_allows(g.space_id, g.principal_type)
      AND authz.grantor_active(g.granted_by)
  ) x;

  RETURN QUERY
  SELECT u.id FROM identity.users u
  WHERE u.status = 'active'
    AND (u.id = ANY (principals)
      OR EXISTS (SELECT 1 FROM authz.group_members gm WHERE gm.user_id = u.id AND gm.group_id = ANY (principals)));
END
$$;
--> statement-breakpoint

-- Disabling or enabling someone suspends or restores the shares they made:
-- tell open clients to re-check access.
CREATE TRIGGER users_access_realtime
AFTER UPDATE OF status ON identity.users
FOR EACH STATEMENT EXECUTE FUNCTION authz.access_realtime();
