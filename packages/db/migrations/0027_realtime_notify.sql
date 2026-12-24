-- CLOUD-46: realtime change hints (ADR-0026).
--
-- Triggers announce *which view changed*, never what changed, on the
-- `cloud_realtime` channel. Postgres delivers a notification only when its
-- transaction commits, and drops identical payloads within one transaction, so
-- every write path (web, WebDAV, office saves, the worker) is covered once, and
-- a rolled-back change is never announced. Open clients refetch through the
-- normal API, which applies row-level security as usual.
--
-- Topics:
--   files:<space>:<folder id|root>  a folder listing
--   node:<id>                       one file or folder (details, viewer)
--   trash:<space>                   a space's trash
--   library:<space>                 a photo library (items, renditions, albums)
--   album:<id>                      one album's contents
--   access                          grants or memberships changed somewhere
--   sessions                        a session ended or an account was disabled

CREATE FUNCTION events.realtime(topic text) RETURNS void
LANGUAGE sql AS $$ SELECT pg_notify('cloud_realtime', topic) $$;
--> statement-breakpoint

CREATE FUNCTION files.nodes_realtime() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    -- Path upkeep after a move, timestamps: nothing anyone can see changed.
    IF NEW.parent_id IS NOT DISTINCT FROM OLD.parent_id
       AND NEW.name = OLD.name
       AND NEW.current_version_id IS NOT DISTINCT FROM OLD.current_version_id
       AND NEW.trashed_at IS NOT DISTINCT FROM OLD.trashed_at THEN
      RETURN NULL;
    END IF;
    -- Items carried into or out of the trash with a folder: the folder's own
    -- row announces the change, so a huge subtree costs one notification.
    IF NEW.trashed_at IS DISTINCT FROM OLD.trashed_at
       AND coalesce(NEW.trash_root_id, OLD.trash_root_id) <> NEW.id THEN
      RETURN NULL;
    END IF;
  ELSIF TG_OP = 'DELETE' AND OLD.trash_root_id IS NOT NULL AND OLD.trash_root_id <> OLD.id THEN
    RETURN NULL;
  END IF;

  IF TG_OP <> 'DELETE' THEN
    PERFORM events.realtime('files:' || NEW.space_id || ':' || coalesce(NEW.parent_id::text, 'root'));
    PERFORM events.realtime('node:' || NEW.id);
    IF NEW.trashed_at IS NOT NULL THEN
      PERFORM events.realtime('trash:' || NEW.space_id);
    END IF;
  END IF;
  IF TG_OP <> 'INSERT' THEN
    PERFORM events.realtime('files:' || OLD.space_id || ':' || coalesce(OLD.parent_id::text, 'root'));
    PERFORM events.realtime('node:' || OLD.id);
    IF OLD.trashed_at IS NOT NULL THEN
      PERFORM events.realtime('trash:' || OLD.space_id);
    END IF;
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER nodes_realtime
AFTER INSERT OR UPDATE OR DELETE ON files.nodes
FOR EACH ROW EXECUTE FUNCTION files.nodes_realtime();
--> statement-breakpoint

CREATE FUNCTION media.library_realtime() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  rec record;
  sid uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN rec := OLD; ELSE rec := NEW; END IF;
  IF TG_TABLE_NAME = 'assets' OR TG_TABLE_NAME = 'albums' THEN
    sid := rec.space_id;
  ELSIF TG_TABLE_NAME = 'derivatives' THEN
    -- Only the grid's own rendition matters to open views.
    IF rec.kind <> 'thumb' THEN RETURN NULL; END IF;
    SELECT a.space_id INTO sid FROM media.assets a WHERE a.id = rec.asset_id;
  END IF;
  IF TG_TABLE_NAME = 'albums' THEN
    PERFORM events.realtime('album:' || rec.id);
  ELSIF TG_TABLE_NAME = 'album_items' THEN
    PERFORM events.realtime('album:' || rec.album_id);
    SELECT a.space_id INTO sid FROM media.albums a WHERE a.id = rec.album_id;
  END IF;
  IF sid IS NOT NULL THEN
    PERFORM events.realtime('library:' || sid);
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER assets_realtime
AFTER INSERT OR UPDATE OR DELETE ON media.assets
FOR EACH ROW EXECUTE FUNCTION media.library_realtime();
--> statement-breakpoint
CREATE TRIGGER derivatives_realtime
AFTER INSERT OR UPDATE OR DELETE ON media.derivatives
FOR EACH ROW EXECUTE FUNCTION media.library_realtime();
--> statement-breakpoint
CREATE TRIGGER albums_realtime
AFTER INSERT OR UPDATE OR DELETE ON media.albums
FOR EACH ROW EXECUTE FUNCTION media.library_realtime();
--> statement-breakpoint
CREATE TRIGGER album_items_realtime
AFTER INSERT OR UPDATE OR DELETE ON media.album_items
FOR EACH ROW EXECUTE FUNCTION media.library_realtime();
--> statement-breakpoint

-- Who can see what changed: subscriptions are re-checked, "Shared with me" refreshes.
CREATE FUNCTION authz.access_realtime() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM events.realtime('access');
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER grants_realtime
AFTER INSERT OR UPDATE OR DELETE ON authz.grants
FOR EACH STATEMENT EXECUTE FUNCTION authz.access_realtime();
--> statement-breakpoint
CREATE TRIGGER space_members_realtime
AFTER INSERT OR UPDATE OR DELETE ON authz.space_members
FOR EACH STATEMENT EXECUTE FUNCTION authz.access_realtime();
--> statement-breakpoint
CREATE TRIGGER group_members_realtime
AFTER INSERT OR UPDATE OR DELETE ON authz.group_members
FOR EACH STATEMENT EXECUTE FUNCTION authz.access_realtime();
--> statement-breakpoint
CREATE TRIGGER spaces_realtime
AFTER DELETE ON authz.spaces
FOR EACH STATEMENT EXECUTE FUNCTION authz.access_realtime();
--> statement-breakpoint

-- Open event streams close as soon as their session ends.
CREATE FUNCTION identity.sessions_realtime() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM events.realtime('sessions');
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER sessions_realtime
AFTER UPDATE OF revoked_at OR DELETE ON identity.sessions
FOR EACH STATEMENT EXECUTE FUNCTION identity.sessions_realtime();
--> statement-breakpoint
CREATE TRIGGER users_realtime
AFTER UPDATE OF status OR DELETE ON identity.users
FOR EACH STATEMENT EXECUTE FUNCTION identity.sessions_realtime();
