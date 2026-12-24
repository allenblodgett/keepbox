-- CLOUD-17: one effective-role function shared by the engine and RLS, and
-- row-level security on the authorization tables themselves (ADR-0015).

-- The caller's strongest role on a resource: through space membership, a grant
-- on the resource or (for files) any ancestor folder, or (for assets) a shared
-- album containing it. Returns NULL when the caller has no access. It runs as
-- the caller, so a resource they can't see also yields NULL.
CREATE FUNCTION authz.effective_role(rtype text, rid uuid) RETURNS text
LANGUAGE plpgsql STABLE AS $$
DECLARE
  target_space uuid;
  grant_ids uuid[];
  best integer := 0;
BEGIN
  CASE rtype
    WHEN 'files.node' THEN
      SELECT n.space_id, n.path || n.id INTO target_space, grant_ids FROM files.nodes n WHERE n.id = rid;
    WHEN 'media.album' THEN
      SELECT a.space_id, ARRAY[a.id] INTO target_space, grant_ids FROM media.albums a WHERE a.id = rid;
    WHEN 'media.asset' THEN
      SELECT s.space_id, ARRAY[s.id] INTO target_space, grant_ids FROM media.assets s WHERE s.id = rid;
    WHEN 'documents.document' THEN
      SELECT d.space_id, ARRAY[d.id] INTO target_space, grant_ids FROM documents.documents d WHERE d.id = rid;
    WHEN 'authz.space' THEN
      SELECT s.id, '{}'::uuid[] INTO target_space, grant_ids FROM authz.spaces s WHERE s.id = rid;
    ELSE
      RAISE EXCEPTION 'unknown resource type %', rtype USING ERRCODE = 'invalid_parameter_value';
  END CASE;

  IF target_space IS NULL THEN
    RETURN NULL;
  END IF;
  IF authz.is_system() THEN
    RETURN 'owner';
  END IF;

  SELECT coalesce(max(authz.role_rank(m.role)), 0) INTO best
  FROM authz.space_members m
  WHERE m.space_id = target_space AND m.principal_id = ANY (authz.principal_ids());

  IF rtype <> 'authz.space' THEN
    SELECT greatest(best, coalesce(max(authz.role_rank(g.role)), 0)) INTO best
    FROM authz.grants g
    WHERE g.resource_type = rtype
      AND g.resource_id = ANY (grant_ids)
      AND g.principal_id = ANY (authz.principal_ids())
      AND (g.expires_at IS NULL OR g.expires_at > now());
  END IF;

  IF best = 0 AND rtype = 'media.asset' AND media.asset_in_shared_album(rid) THEN
    best := 1;
  END IF;

  RETURN CASE best WHEN 4 THEN 'owner' WHEN 3 THEN 'editor' WHEN 2 THEN 'commenter' WHEN 1 THEN 'viewer' END;
END
$$;
--> statement-breakpoint

-- Authorization tables. Users see only the memberships and grants that apply
-- to them (which is all the content policies need). Every change to who has
-- access goes through the authorization engine in explicit system context.
-- No user-context SQL can grant itself anything.

ALTER TABLE authz.grants ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE authz.grants FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY grants_select ON authz.grants FOR SELECT USING (
  authz.is_system() OR principal_id = ANY ((SELECT authz.principal_ids())::uuid[])
);
--> statement-breakpoint
CREATE POLICY grants_write ON authz.grants FOR ALL USING (authz.is_system()) WITH CHECK (authz.is_system());
--> statement-breakpoint

ALTER TABLE authz.space_members ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE authz.space_members FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY space_members_select ON authz.space_members FOR SELECT USING (
  authz.is_system() OR principal_id = ANY ((SELECT authz.principal_ids())::uuid[])
);
--> statement-breakpoint
CREATE POLICY space_members_write ON authz.space_members FOR ALL USING (authz.is_system()) WITH CHECK (authz.is_system());
--> statement-breakpoint

ALTER TABLE authz.spaces ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE authz.spaces FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY spaces_select ON authz.spaces FOR SELECT USING (
  authz.has_space_role(id, 'viewer')
);
--> statement-breakpoint
CREATE POLICY spaces_write ON authz.spaces FOR ALL USING (authz.is_system()) WITH CHECK (authz.is_system());
--> statement-breakpoint

ALTER TABLE authz.group_members ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE authz.group_members FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY group_members_select ON authz.group_members FOR SELECT USING (
  authz.is_system() OR user_id = authz.current_principal()
);
--> statement-breakpoint
CREATE POLICY group_members_write ON authz.group_members FOR ALL USING (authz.is_system()) WITH CHECK (authz.is_system());
--> statement-breakpoint

-- Group names are a directory every signed-in user can see (to share with a group).
ALTER TABLE authz.groups ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE authz.groups FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY groups_select ON authz.groups FOR SELECT USING (
  authz.is_system() OR authz.current_principal() IS NOT NULL
);
--> statement-breakpoint
CREATE POLICY groups_write ON authz.groups FOR ALL USING (authz.is_system()) WITH CHECK (authz.is_system());
--> statement-breakpoint

-- Hot-path optimisation for the file tree (benchmarked in bench/listing.ts).
-- The caller's spaces and granted resource IDs are computed once per query
-- (the `(SELECT …)` wrappers become InitPlans) instead of once per row. Same
-- semantics as has_space_role/has_grant.
CREATE FUNCTION authz.my_space_ids(min_role text) RETURNS uuid[]
LANGUAGE plpgsql STABLE AS $$
DECLARE
  ids uuid[] := authz.principal_ids();  -- read once, so the index on principal_id is used
BEGIN
  RETURN (
    SELECT coalesce(array_agg(m.space_id), '{}'::uuid[])
    FROM authz.space_members m
    WHERE m.principal_id = ANY (ids)
      AND authz.role_rank(m.role) >= authz.role_rank(min_role)
  );
END
$$;
--> statement-breakpoint
CREATE FUNCTION authz.my_granted_ids(rtype text, min_role text) RETURNS uuid[]
LANGUAGE plpgsql STABLE AS $$
DECLARE
  ids uuid[] := authz.principal_ids();
BEGIN
  RETURN (
    SELECT coalesce(array_agg(g.resource_id), '{}'::uuid[])
    FROM authz.grants g
    WHERE g.principal_id = ANY (ids)
      AND g.resource_type = rtype
      AND authz.role_rank(g.role) >= authz.role_rank(min_role)
      AND (g.expires_at IS NULL OR g.expires_at > now())
  );
END
$$;
--> statement-breakpoint
DROP POLICY nodes_select ON files.nodes;
--> statement-breakpoint
DROP POLICY nodes_insert ON files.nodes;
--> statement-breakpoint
DROP POLICY nodes_update ON files.nodes;
--> statement-breakpoint
DROP POLICY nodes_delete ON files.nodes;
--> statement-breakpoint
CREATE POLICY nodes_select ON files.nodes FOR SELECT USING (
  authz.is_system()
  OR space_id = ANY ((SELECT authz.my_space_ids('viewer'))::uuid[])
  OR (path || id) && (SELECT authz.my_granted_ids('files.node', 'viewer'))
);
--> statement-breakpoint
CREATE POLICY nodes_insert ON files.nodes FOR INSERT WITH CHECK (
  authz.is_system()
  OR space_id = ANY ((SELECT authz.my_space_ids('editor'))::uuid[])
  OR path && (SELECT authz.my_granted_ids('files.node', 'editor'))
);
--> statement-breakpoint
CREATE POLICY nodes_update ON files.nodes FOR UPDATE
USING (
  authz.is_system()
  OR space_id = ANY ((SELECT authz.my_space_ids('editor'))::uuid[])
  OR (path || id) && (SELECT authz.my_granted_ids('files.node', 'editor'))
)
WITH CHECK (
  authz.is_system()
  OR space_id = ANY ((SELECT authz.my_space_ids('editor'))::uuid[])
  OR (path || id) && (SELECT authz.my_granted_ids('files.node', 'editor'))
);
--> statement-breakpoint
CREATE POLICY nodes_delete ON files.nodes FOR DELETE USING (
  authz.is_system()
  OR space_id = ANY ((SELECT authz.my_space_ids('editor'))::uuid[])
  OR (path || id) && (SELECT authz.my_granted_ids('files.node', 'editor'))
);
