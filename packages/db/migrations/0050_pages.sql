CREATE SCHEMA "pages";
--> statement-breakpoint
CREATE TABLE "pages"."versions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"page_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"title" text NOT NULL,
	"content" jsonb NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pages"."pages" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"space_id" uuid NOT NULL,
	"parent_id" uuid,
	"position" integer DEFAULT 0 NOT NULL,
	"title" text NOT NULL,
	"icon" text,
	"content" jsonb DEFAULT '{"type":"doc","content":[]}'::jsonb NOT NULL,
	"content_text" text DEFAULT '' NOT NULL,
	"is_home" integer DEFAULT 0 NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"trashed_at" timestamp with time zone,
	"trashed_by" uuid,
	"trash_root_id" uuid,
	CONSTRAINT "pages_title_length" CHECK (length("pages"."pages"."title") between 1 and 300),
	CONSTRAINT "pages_is_home_valid" CHECK ("pages"."pages"."is_home" in (0, 1)),
	CONSTRAINT "pages_not_own_parent" CHECK ("pages"."pages"."parent_id" is distinct from "pages"."pages"."id")
);
--> statement-breakpoint
ALTER TABLE "comments"."comments" DROP CONSTRAINT "comments_resource_type_valid";--> statement-breakpoint
ALTER TABLE "pages"."versions" ADD CONSTRAINT "versions_page_id_pages_id_fk" FOREIGN KEY ("page_id") REFERENCES "pages"."pages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pages"."pages" ADD CONSTRAINT "pages_space_id_spaces_id_fk" FOREIGN KEY ("space_id") REFERENCES "authz"."spaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pages"."pages" ADD CONSTRAINT "pages_parent_id_pages_id_fk" FOREIGN KEY ("parent_id") REFERENCES "pages"."pages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "page_versions_page_idx" ON "pages"."versions" USING btree ("page_id","updated_at");--> statement-breakpoint
CREATE INDEX "pages_space_tree_idx" ON "pages"."pages" USING btree ("space_id","parent_id","position");--> statement-breakpoint
CREATE UNIQUE INDEX "pages_one_home_idx" ON "pages"."pages" USING btree ("space_id") WHERE "pages"."pages"."is_home" = 1;--> statement-breakpoint
CREATE INDEX "pages_search_idx" ON "pages"."pages" USING gin (to_tsvector('simple', "title" || ' ' || "content_text"));--> statement-breakpoint
ALTER TABLE "comments"."comments" ADD CONSTRAINT "comments_resource_type_valid" CHECK ("comments"."comments"."resource_type" in ('files.node', 'media.asset', 'media.album', 'pages.page'));--> statement-breakpoint
-- ADR-0045 (CLOUD-65): Pages. Access follows the space: viewers (and up) read,
-- editors write. There are no grants on single pages.
ALTER TABLE pages.pages ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE pages.pages FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY pages_select ON pages.pages FOR SELECT USING (authz.has_space_role(space_id, 'viewer'));
--> statement-breakpoint
CREATE POLICY pages_insert ON pages.pages FOR INSERT WITH CHECK (authz.has_space_role(space_id, 'editor'));
--> statement-breakpoint
CREATE POLICY pages_update ON pages.pages FOR UPDATE
USING (authz.has_space_role(space_id, 'editor')) WITH CHECK (authz.has_space_role(space_id, 'editor'));
--> statement-breakpoint
CREATE POLICY pages_delete ON pages.pages FOR DELETE USING (authz.has_space_role(space_id, 'editor'));
--> statement-breakpoint
ALTER TABLE pages.versions ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE pages.versions FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY versions_select ON pages.versions FOR SELECT USING (
  EXISTS (SELECT 1 FROM pages.pages p WHERE p.id = page_id)
);
--> statement-breakpoint
CREATE POLICY versions_write ON pages.versions FOR ALL
USING (EXISTS (SELECT 1 FROM pages.pages p WHERE p.id = page_id AND authz.has_space_role(p.space_id, 'editor')))
WITH CHECK (EXISTS (SELECT 1 FROM pages.pages p WHERE p.id = page_id AND authz.has_space_role(p.space_id, 'editor')));
--> statement-breakpoint

-- The authorization engine learns pages: a page's role is its space's role.
CREATE OR REPLACE FUNCTION authz.effective_role(rtype text, rid uuid) RETURNS text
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
    WHEN 'pages.page' THEN
      -- Looked up as the system: whether you may see it is decided below.
      SELECT p.space_id, '{}'::uuid[] INTO target_space, grant_ids FROM pages.pages p WHERE p.id = rid;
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

  IF rtype NOT IN ('authz.space', 'pages.page') THEN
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

-- Comments go with their page.
CREATE TRIGGER pages_forget_comments AFTER DELETE ON pages.pages
FOR EACH ROW EXECUTE FUNCTION comments.forget_resource('pages.page');
--> statement-breakpoint

-- Realtime (ADR-0026):
--   pages:<space>  the space's page tree (titles, order, trash, home)
--   page:<id>      one page (its content, title, versions)
CREATE FUNCTION pages.pages_realtime() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  rec pages.pages;
BEGIN
  IF TG_OP = 'DELETE' THEN rec := OLD; ELSE rec := NEW; END IF;
  IF TG_OP <> 'UPDATE'
     OR NEW.title <> OLD.title
     OR NEW.icon IS DISTINCT FROM OLD.icon
     OR NEW.parent_id IS DISTINCT FROM OLD.parent_id
     OR NEW.position <> OLD.position
     OR NEW.is_home <> OLD.is_home
     OR NEW.trashed_at IS DISTINCT FROM OLD.trashed_at THEN
    PERFORM events.realtime('pages:' || rec.space_id);
  END IF;
  PERFORM events.realtime('page:' || rec.id);
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER pages_realtime AFTER INSERT OR UPDATE OR DELETE ON pages.pages
FOR EACH ROW EXECUTE FUNCTION pages.pages_realtime();
--> statement-breakpoint

-- Activity (CLOUD-49): pages appear in a space's activity as kind 'page'.
-- One person's saves within 15 minutes count as one "updated" event.
CREATE FUNCTION activity.record_page(p_action text, pg pages.pages, p_data jsonb DEFAULT '{}') RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  prev text := current_setting('app.system', true);
  who uuid := authz.current_principal();
  pname text;
BEGIN
  PERFORM set_config('app.system', 'on', true);
  IF pg.parent_id IS NOT NULL THEN
    SELECT p.title INTO pname FROM pages.pages p WHERE p.id = pg.parent_id;
  END IF;
  IF p_action = 'updated' THEN
    UPDATE activity.events e SET at = now(), count = e.count + 1
    WHERE e.node_id = pg.id AND e.action = 'updated'
      AND e.actor_id IS NOT DISTINCT FROM who
      AND e.at > now() - interval '15 minutes';
    IF FOUND THEN
      PERFORM set_config('app.system', coalesce(prev, ''), true);
      RETURN;
    END IF;
  END IF;
  INSERT INTO activity.events
    (action, actor_id, actor_kind, space_id, node_id, path, kind, name, parent_id, parent_name, data)
  VALUES
    (p_action, who, CASE WHEN who IS NULL THEN 'system' ELSE 'user' END, pg.space_id, pg.id,
     ARRAY[pg.id], 'page', pg.title, pg.parent_id, pname, p_data);
  PERFORM set_config('app.system', coalesce(prev, ''), true);
END
$$;
--> statement-breakpoint
CREATE FUNCTION activity.pages_activity() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM activity.record_page('created', NEW);
  ELSIF TG_OP = 'UPDATE' THEN
    IF NEW.trashed_at IS DISTINCT FROM OLD.trashed_at THEN
      IF coalesce(NEW.trash_root_id, OLD.trash_root_id) = NEW.id THEN
        PERFORM activity.record_page(CASE WHEN NEW.trashed_at IS NULL THEN 'restored' ELSE 'trashed' END, NEW);
      END IF;
      RETURN NULL;
    END IF;
    IF NEW.parent_id IS DISTINCT FROM OLD.parent_id THEN
      PERFORM activity.record_page('moved', NEW, jsonb_build_object(
        'fromParentId', OLD.parent_id,
        'fromParentName', (SELECT p.title FROM pages.pages p WHERE p.id = OLD.parent_id)));
    END IF;
    IF NEW.title <> OLD.title THEN
      PERFORM activity.record_page('renamed', NEW, jsonb_build_object('from', OLD.title));
    END IF;
    IF NEW.revision <> OLD.revision AND NEW.content IS DISTINCT FROM OLD.content THEN
      PERFORM activity.record_page('updated', NEW);
    END IF;
  ELSIF TG_OP = 'DELETE' THEN
    IF OLD.trashed_at IS NOT NULL AND OLD.trash_root_id = OLD.id THEN
      PERFORM activity.record_page('deleted', OLD);
    END IF;
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER pages_activity AFTER INSERT OR UPDATE OR DELETE ON pages.pages
FOR EACH ROW EXECUTE FUNCTION activity.pages_activity();
--> statement-breakpoint

-- Comments on a page show in the space's activity too.
CREATE OR REPLACE FUNCTION activity.comments_activity() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  n files.nodes;
  pg pages.pages;
BEGIN
  IF NEW.resource_type = 'pages.page' THEN
    SELECT * INTO pg FROM pages.pages WHERE id = NEW.resource_id;
    IF FOUND THEN
      PERFORM activity.record_page('commented', pg,
        jsonb_build_object('commentId', NEW.id, 'excerpt', left(NEW.body, 300)));
    END IF;
    RETURN NULL;
  END IF;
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

-- Who to tell about comments and mentions on a page: its space's members.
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
    UNION
    SELECT g.principal_id FROM media.album_items ai
    JOIN authz.grants g ON g.resource_type = 'media.album' AND g.resource_id = ai.album_id
    WHERE rtype = 'media.asset' AND ai.asset_id = rid
      AND (g.expires_at IS NULL OR g.expires_at > now())
  ) x;

  RETURN QUERY
  SELECT u.id FROM identity.users u
  WHERE u.status = 'active'
    AND (u.id = ANY (principals)
      OR EXISTS (SELECT 1 FROM authz.group_members gm WHERE gm.user_id = u.id AND gm.group_id = ANY (principals)));
END
$$;
