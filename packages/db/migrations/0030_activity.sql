CREATE SCHEMA "activity";
--> statement-breakpoint
CREATE TABLE "activity"."events" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"action" text NOT NULL,
	"actor_id" uuid,
	"actor_kind" text NOT NULL,
	"space_id" uuid NOT NULL,
	"node_id" uuid NOT NULL,
	"path" uuid[] NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"parent_id" uuid,
	"parent_name" text,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"count" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE INDEX "activity_events_at_idx" ON "activity"."events" USING btree ("at");--> statement-breakpoint
CREATE INDEX "activity_events_space_idx" ON "activity"."events" USING btree ("space_id","at");--> statement-breakpoint
CREATE INDEX "activity_events_node_idx" ON "activity"."events" USING btree ("node_id","at");--> statement-breakpoint
CREATE INDEX "activity_events_path_idx" ON "activity"."events" USING gin ("path");--> statement-breakpoint

-- Row-level security: you see events about items in your spaces, or under
-- something currently shared with you (the item's path at the time). Only
-- the system writes (the triggers below elevate for the insert).
ALTER TABLE activity.events ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE activity.events FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY events_select ON activity.events FOR SELECT USING (
  authz.is_system()
  OR space_id = ANY ((SELECT authz.my_space_ids('viewer'))::uuid[])
  OR path && (
    SELECT coalesce(array_agg(g.resource_id), '{}'::uuid[]) FROM authz.grants g
    WHERE g.resource_type = 'files.node' AND (g.expires_at IS NULL OR g.expires_at > now())
  )
);
--> statement-breakpoint
CREATE POLICY events_write ON activity.events FOR ALL
USING (authz.is_system()) WITH CHECK (authz.is_system());
--> statement-breakpoint

-- Records one event about a file or folder, as whoever is acting: a person,
-- a public link, or the system. Repeated saves by the same person within 15
-- minutes (office autosave, sync clients) count as one event.
CREATE FUNCTION activity.record(p_action text, n files.nodes, p_data jsonb DEFAULT '{}') RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  prev text := current_setting('app.system', true);
  who uuid := authz.current_principal();
  who_kind text;
  pname text;
BEGIN
  who_kind := CASE
    WHEN who IS NOT NULL THEN 'user'
    WHEN coalesce(current_setting('app.via_link', true), '') <> '' THEN 'link'
    WHEN NOT authz.is_system() AND coalesce(current_setting('app.principal_ids', true), '') NOT IN ('', '{}') THEN 'link'
    ELSE 'system'
  END;
  PERFORM set_config('app.system', 'on', true);
  IF n.parent_id IS NOT NULL THEN
    SELECT p.name INTO pname FROM files.nodes p WHERE p.id = n.parent_id;
  END IF;
  IF p_action = 'updated' THEN
    UPDATE activity.events e SET at = now(), count = e.count + 1
    WHERE e.node_id = n.id AND e.action = 'updated'
      AND e.actor_kind = who_kind AND e.actor_id IS NOT DISTINCT FROM who
      AND e.at > now() - interval '15 minutes';
    IF FOUND THEN
      PERFORM set_config('app.system', coalesce(prev, ''), true);
      RETURN;
    END IF;
  END IF;
  INSERT INTO activity.events
    (action, actor_id, actor_kind, space_id, node_id, path, kind, name, parent_id, parent_name, data)
  VALUES
    (p_action, who, who_kind, n.space_id, n.id, n.path || n.id, n.kind, n.name, n.parent_id, pname, p_data);
  PERFORM set_config('app.system', coalesce(prev, ''), true);
END
$$;
--> statement-breakpoint

CREATE FUNCTION activity.nodes_activity() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM activity.record('created', NEW);
  ELSIF TG_OP = 'UPDATE' THEN
    IF NEW.trashed_at IS DISTINCT FROM OLD.trashed_at THEN
      -- Only the item that was trashed or restored; not everything carried with it.
      IF coalesce(NEW.trash_root_id, OLD.trash_root_id) = NEW.id THEN
        PERFORM activity.record(CASE WHEN NEW.trashed_at IS NULL THEN 'restored' ELSE 'trashed' END, NEW);
      END IF;
      RETURN NULL;
    END IF;
    IF NEW.parent_id IS DISTINCT FROM OLD.parent_id THEN
      PERFORM activity.record('moved', NEW, jsonb_build_object(
        'fromParentId', OLD.parent_id,
        'fromParentName', (SELECT p.name FROM files.nodes p WHERE p.id = OLD.parent_id)));
    END IF;
    IF NEW.name <> OLD.name THEN
      PERFORM activity.record('renamed', NEW, jsonb_build_object('from', OLD.name));
    END IF;
  ELSIF TG_OP = 'DELETE' THEN
    -- Deleted for good from the trash (not a whole space going away).
    IF OLD.trashed_at IS NOT NULL AND OLD.trash_root_id = OLD.id THEN
      PERFORM activity.record('deleted', OLD);
    END IF;
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER nodes_activity AFTER INSERT OR UPDATE OR DELETE ON files.nodes
FOR EACH ROW EXECUTE FUNCTION activity.nodes_activity();
--> statement-breakpoint

-- A new version of an existing file (the first one is the "created" event).
CREATE FUNCTION activity.versions_activity() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  n files.nodes;
BEGIN
  IF NEW.version_number > 1 THEN
    SELECT * INTO n FROM files.nodes WHERE id = NEW.node_id;
    IF FOUND THEN
      PERFORM activity.record('updated', n, jsonb_build_object('version', NEW.version_number));
    END IF;
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER versions_activity AFTER INSERT ON files.versions
FOR EACH ROW EXECUTE FUNCTION activity.versions_activity();
--> statement-breakpoint

-- Sharing with people and groups, and public links.
CREATE FUNCTION activity.grants_activity() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  g authz.grants;
  n files.nodes;
  who_name text;
BEGIN
  IF TG_OP = 'DELETE' THEN g := OLD; ELSE g := NEW; END IF;
  IF g.resource_type <> 'files.node' THEN RETURN NULL; END IF;
  SELECT * INTO n FROM files.nodes WHERE id = g.resource_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF g.principal_type = 'user' THEN
    SELECT u.display_name INTO who_name FROM identity.users u WHERE u.id = g.principal_id;
  ELSE
    SELECT gr.name INTO who_name FROM authz.groups gr WHERE gr.id = g.principal_id;
  END IF;
  PERFORM activity.record(
    CASE WHEN TG_OP = 'DELETE' THEN 'unshared' ELSE 'shared' END, n,
    jsonb_build_object('principalType', g.principal_type, 'principalId', g.principal_id,
      'principalName', who_name, 'role', g.role));
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER grants_activity AFTER INSERT OR DELETE ON authz.grants
FOR EACH ROW EXECUTE FUNCTION activity.grants_activity();
--> statement-breakpoint
CREATE FUNCTION activity.links_activity() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  n files.nodes;
BEGIN
  IF NEW.resource_type <> 'files.node' THEN RETURN NULL; END IF;
  SELECT * INTO n FROM files.nodes WHERE id = NEW.resource_id;
  IF FOUND THEN
    PERFORM activity.record('link_created', n, jsonb_build_object('scope', NEW.scope));
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER links_activity AFTER INSERT ON sharing.links
FOR EACH ROW EXECUTE FUNCTION activity.links_activity();
--> statement-breakpoint

CREATE FUNCTION activity.comments_activity() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  n files.nodes;
BEGIN
  IF NEW.resource_type <> 'files.node' THEN RETURN NULL; END IF;
  SELECT * INTO n FROM files.nodes WHERE id = NEW.resource_id;
  IF FOUND THEN
    PERFORM activity.record('commented', n,
      jsonb_build_object('commentId', NEW.id, 'excerpt', left(NEW.body, 300)));
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER comments_activity AFTER INSERT ON comments.comments
FOR EACH ROW EXECUTE FUNCTION activity.comments_activity();
--> statement-breakpoint

-- Realtime (ADR-0026): open Activity views of the space refresh.
CREATE FUNCTION activity.events_realtime() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM events.realtime('activity:' || NEW.space_id);
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER events_realtime AFTER INSERT OR UPDATE ON activity.events
FOR EACH ROW EXECUTE FUNCTION activity.events_realtime();
