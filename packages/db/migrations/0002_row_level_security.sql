-- Row-level security as defense in depth for per-user access boundaries (ADR-0013).
--
-- The application sets these transaction-local settings (see src/access.ts):
--   app.principal_id   the acting user
--   app.principal_ids  that user plus their group IDs (and share-link IDs later)
--   app.system         'on' for explicit system work (workers, admin tasks)
-- When none are set, content tables return no rows and reject writes (fail closed).

CREATE FUNCTION authz.current_principal() RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('app.principal_id', true), '')::uuid
$$;
--> statement-breakpoint
CREATE FUNCTION authz.principal_ids() RETURNS uuid[]
LANGUAGE sql STABLE AS $$
  SELECT coalesce(nullif(current_setting('app.principal_ids', true), '')::uuid[], '{}'::uuid[])
$$;
--> statement-breakpoint
CREATE FUNCTION authz.is_system() RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT coalesce(current_setting('app.system', true), '') = 'on'
$$;
--> statement-breakpoint
CREATE FUNCTION authz.role_rank(role text) RETURNS integer
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE role
    WHEN 'viewer' THEN 1 WHEN 'commenter' THEN 2 WHEN 'editor' THEN 3 WHEN 'owner' THEN 4
    ELSE 0 END
$$;
--> statement-breakpoint
CREATE FUNCTION authz.has_space_role(target_space uuid, min_role text) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT authz.is_system() OR EXISTS (
    SELECT 1 FROM authz.space_members m
    WHERE m.space_id = target_space
      AND m.principal_id = ANY (authz.principal_ids())
      AND authz.role_rank(m.role) >= authz.role_rank(min_role)
  )
$$;
--> statement-breakpoint
CREATE FUNCTION authz.has_grant(rtype text, resource_ids uuid[], min_role text) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1 FROM authz.grants g
    WHERE g.resource_type = rtype
      AND g.resource_id = ANY (resource_ids)
      AND g.principal_id = ANY (authz.principal_ids())
      AND authz.role_rank(g.role) >= authz.role_rank(min_role)
      AND (g.expires_at IS NULL OR g.expires_at > now())
  )
$$;
--> statement-breakpoint

-- files.nodes: keep `path` (ancestor IDs) correct and the tree well-formed.
CREATE FUNCTION files.nodes_set_path() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  parent record;
BEGIN
  -- Moving between spaces changes who owns the content. The application does it
  -- as copy + delete so both sides get permission checks.
  IF TG_OP = 'UPDATE' AND NEW.space_id <> OLD.space_id THEN
    RAISE EXCEPTION 'nodes cannot change space; copy then delete instead' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.parent_id IS NULL THEN
    NEW.path := '{}';
    RETURN NEW;
  END IF;
  -- Runs as the caller, so an invisible parent looks like a missing one.
  SELECT n.space_id, n.path, n.kind INTO parent FROM files.nodes n WHERE n.id = NEW.parent_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'parent node % not found', NEW.parent_id USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF parent.kind <> 'folder' THEN
    RAISE EXCEPTION 'parent node % is not a folder', NEW.parent_id USING ERRCODE = 'check_violation';
  END IF;
  IF parent.space_id <> NEW.space_id THEN
    RAISE EXCEPTION 'parent node % is in a different space', NEW.parent_id USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.id = NEW.parent_id OR NEW.id = ANY (parent.path) THEN
    RAISE EXCEPTION 'moving node % under itself would create a cycle', NEW.id USING ERRCODE = 'check_violation';
  END IF;
  NEW.path := parent.path || NEW.parent_id;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER nodes_set_path
BEFORE INSERT OR UPDATE OF parent_id, space_id ON files.nodes
FOR EACH ROW EXECUTE FUNCTION files.nodes_set_path();
--> statement-breakpoint
CREATE FUNCTION files.nodes_move_subtree() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  -- Only `path` changes on descendants, and `path` isn't a trigger column, so
  -- this doesn't cascade.
  IF NEW.path IS DISTINCT FROM OLD.path THEN
    UPDATE files.nodes d
    SET path = NEW.path || NEW.id || d.path[array_position(d.path, NEW.id) + 1:]
    WHERE NEW.id = ANY (d.path);
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER nodes_move_subtree
AFTER UPDATE OF parent_id ON files.nodes
FOR EACH ROW EXECUTE FUNCTION files.nodes_move_subtree();
--> statement-breakpoint
CREATE FUNCTION files.can_edit_node(target uuid) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1 FROM files.nodes n
    WHERE n.id = target
      AND (authz.has_space_role(n.space_id, 'editor')
           OR authz.has_grant('files.node', n.path || n.id, 'editor'))
  )
$$;
--> statement-breakpoint
CREATE FUNCTION media.can_edit_album(target uuid) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1 FROM media.albums a
    WHERE a.id = target
      AND (authz.has_space_role(a.space_id, 'editor')
           OR authz.has_grant('media.album', ARRAY[a.id], 'editor'))
  )
$$;
--> statement-breakpoint

-- Content tables: FORCE applies the policies to the table owner too, so the
-- application role cannot bypass them.
ALTER TABLE files.nodes ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE files.nodes FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY nodes_select ON files.nodes FOR SELECT USING (
  authz.has_space_role(space_id, 'viewer')
  OR authz.has_grant('files.node', path || id, 'viewer')
);
--> statement-breakpoint
CREATE POLICY nodes_insert ON files.nodes FOR INSERT WITH CHECK (
  authz.has_space_role(space_id, 'editor')
  OR authz.has_grant('files.node', path, 'editor')
);
--> statement-breakpoint
CREATE POLICY nodes_update ON files.nodes FOR UPDATE
USING (
  authz.has_space_role(space_id, 'editor')
  OR authz.has_grant('files.node', path || id, 'editor')
)
WITH CHECK (
  authz.has_space_role(space_id, 'editor')
  OR authz.has_grant('files.node', path || id, 'editor')
);
--> statement-breakpoint
CREATE POLICY nodes_delete ON files.nodes FOR DELETE USING (
  authz.has_space_role(space_id, 'editor')
  OR authz.has_grant('files.node', path || id, 'editor')
);
--> statement-breakpoint

ALTER TABLE files.versions ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE files.versions FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
-- The subquery is itself filtered by the nodes policy.
CREATE POLICY versions_select ON files.versions FOR SELECT USING (
  EXISTS (SELECT 1 FROM files.nodes n WHERE n.id = node_id)
);
--> statement-breakpoint
CREATE POLICY versions_insert ON files.versions FOR INSERT WITH CHECK (files.can_edit_node(node_id));
--> statement-breakpoint
CREATE POLICY versions_delete ON files.versions FOR DELETE USING (files.can_edit_node(node_id));
--> statement-breakpoint
-- Versions are immutable: no UPDATE policy, so updates match no rows.

ALTER TABLE media.albums ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE media.albums FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY albums_select ON media.albums FOR SELECT USING (
  authz.has_space_role(space_id, 'viewer')
  OR authz.has_grant('media.album', ARRAY[id], 'viewer')
);
--> statement-breakpoint
CREATE POLICY albums_insert ON media.albums FOR INSERT WITH CHECK (
  authz.has_space_role(space_id, 'editor')
);
--> statement-breakpoint
CREATE POLICY albums_update ON media.albums FOR UPDATE
USING (authz.has_space_role(space_id, 'editor') OR authz.has_grant('media.album', ARRAY[id], 'editor'))
WITH CHECK (authz.has_space_role(space_id, 'editor') OR authz.has_grant('media.album', ARRAY[id], 'editor'));
--> statement-breakpoint
CREATE POLICY albums_delete ON media.albums FOR DELETE USING (authz.has_space_role(space_id, 'editor'));
--> statement-breakpoint

ALTER TABLE media.album_items ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE media.album_items FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY album_items_select ON media.album_items FOR SELECT USING (
  EXISTS (SELECT 1 FROM media.albums a WHERE a.id = album_id)
);
--> statement-breakpoint
-- You can only add assets you can already see to albums you can edit.
CREATE POLICY album_items_insert ON media.album_items FOR INSERT WITH CHECK (
  media.can_edit_album(album_id)
  AND EXISTS (SELECT 1 FROM media.assets s WHERE s.id = asset_id)
);
--> statement-breakpoint
CREATE POLICY album_items_update ON media.album_items FOR UPDATE
USING (media.can_edit_album(album_id)) WITH CHECK (media.can_edit_album(album_id));
--> statement-breakpoint
CREATE POLICY album_items_delete ON media.album_items FOR DELETE USING (media.can_edit_album(album_id));
--> statement-breakpoint

ALTER TABLE media.assets ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE media.assets FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
-- plpgsql (never inlined), so the album_items -> assets -> album_items policy
-- reference resolves at run time instead of failing as policy recursion.
CREATE FUNCTION media.asset_in_shared_album(target uuid) RETURNS boolean
LANGUAGE plpgsql STABLE AS $$
BEGIN
  RETURN EXISTS (
    SELECT 1 FROM media.album_items ai
    WHERE ai.asset_id = target
      AND authz.has_grant('media.album', ARRAY[ai.album_id], 'viewer')
  );
END
$$;
--> statement-breakpoint
-- An asset is visible from its own space, through a direct grant, or through a
-- shared album that contains it.
CREATE POLICY assets_select ON media.assets FOR SELECT USING (
  authz.has_space_role(space_id, 'viewer')
  OR authz.has_grant('media.asset', ARRAY[id], 'viewer')
  OR media.asset_in_shared_album(id)
);
--> statement-breakpoint
CREATE POLICY assets_insert ON media.assets FOR INSERT WITH CHECK (authz.has_space_role(space_id, 'editor'));
--> statement-breakpoint
CREATE POLICY assets_update ON media.assets FOR UPDATE
USING (authz.has_space_role(space_id, 'editor')) WITH CHECK (authz.has_space_role(space_id, 'editor'));
--> statement-breakpoint
CREATE POLICY assets_delete ON media.assets FOR DELETE USING (authz.has_space_role(space_id, 'editor'));
--> statement-breakpoint

ALTER TABLE documents.documents ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE documents.documents FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY documents_select ON documents.documents FOR SELECT USING (
  authz.has_space_role(space_id, 'viewer')
  OR authz.has_grant('documents.document', ARRAY[id], 'viewer')
);
--> statement-breakpoint
CREATE POLICY documents_insert ON documents.documents FOR INSERT WITH CHECK (
  authz.has_space_role(space_id, 'editor')
);
--> statement-breakpoint
CREATE POLICY documents_update ON documents.documents FOR UPDATE
USING (authz.has_space_role(space_id, 'editor') OR authz.has_grant('documents.document', ARRAY[id], 'editor'))
WITH CHECK (authz.has_space_role(space_id, 'editor') OR authz.has_grant('documents.document', ARRAY[id], 'editor'));
--> statement-breakpoint
CREATE POLICY documents_delete ON documents.documents FOR DELETE USING (
  authz.has_space_role(space_id, 'editor')
);
