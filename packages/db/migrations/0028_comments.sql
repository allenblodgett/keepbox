CREATE SCHEMA "comments";
--> statement-breakpoint
CREATE TABLE "comments"."reads" (
	"user_id" uuid NOT NULL,
	"resource_type" text NOT NULL,
	"resource_id" uuid NOT NULL,
	"read_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "reads_user_id_resource_type_resource_id_pk" PRIMARY KEY("user_id","resource_type","resource_id")
);
--> statement-breakpoint
CREATE TABLE "comments"."comments" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"resource_type" text NOT NULL,
	"resource_id" uuid NOT NULL,
	"author_id" uuid,
	"body" text NOT NULL,
	"mentions" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"edited_at" timestamp with time zone,
	CONSTRAINT "comments_body_length" CHECK (length("comments"."comments"."body") between 1 and 10000),
	CONSTRAINT "comments_resource_type_valid" CHECK ("comments"."comments"."resource_type" in ('files.node', 'media.asset', 'media.album'))
);
--> statement-breakpoint
ALTER TABLE "comments"."reads" ADD CONSTRAINT "reads_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "identity"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "comments"."comments" ADD CONSTRAINT "comments_author_id_users_id_fk" FOREIGN KEY ("author_id") REFERENCES "identity"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "comments_resource_idx" ON "comments"."comments" USING btree ("resource_type","resource_id","created_at");--> statement-breakpoint

-- Row-level security: you read the comments on what you can see, write them
-- where you are at least a commenter, and change or delete only your own. The
-- resource's owner may delete anyone's (moderation).
ALTER TABLE comments.comments ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE comments.comments FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY comments_select ON comments.comments FOR SELECT USING (
  authz.is_system() OR authz.effective_role(resource_type, resource_id) IS NOT NULL
);
--> statement-breakpoint
CREATE POLICY comments_insert ON comments.comments FOR INSERT WITH CHECK (
  authz.is_system() OR (
    author_id = authz.current_principal()
    AND authz.role_rank(authz.effective_role(resource_type, resource_id)) >= authz.role_rank('commenter')
  )
);
--> statement-breakpoint
CREATE POLICY comments_update ON comments.comments FOR UPDATE
USING (authz.is_system() OR author_id = authz.current_principal())
WITH CHECK (
  authz.is_system() OR (
    author_id = authz.current_principal()
    AND authz.role_rank(authz.effective_role(resource_type, resource_id)) >= authz.role_rank('commenter')
  )
);
--> statement-breakpoint
CREATE POLICY comments_delete ON comments.comments FOR DELETE USING (
  authz.is_system()
  OR author_id = authz.current_principal()
  OR authz.effective_role(resource_type, resource_id) = 'owner'
);
--> statement-breakpoint
ALTER TABLE comments.reads ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE comments.reads FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY reads_own ON comments.reads FOR ALL
USING (authz.is_system() OR user_id = authz.current_principal())
WITH CHECK (authz.is_system() OR user_id = authz.current_principal());
--> statement-breakpoint

-- Everyone who can see a resource, as user IDs: space members, grants on it
-- (or, for files, any folder above it), shared albums containing a photo, with
-- groups expanded. The same sources as authz.effective_role(). Used to offer
-- and check @mentions; needs system context (call it after authorizing).
CREATE FUNCTION authz.users_with_access(rtype text, rid uuid) RETURNS SETOF uuid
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
    WHERE rtype <> 'authz.space' AND g.resource_type = rtype AND g.resource_id = ANY (grant_ids)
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
--> statement-breakpoint

-- Comments go with their resource when it is deleted for good. Runs elevated:
-- by then the resource is gone, so nobody's role on it can be checked.
CREATE FUNCTION comments.forget_resource() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  prev text := current_setting('app.system', true);
BEGIN
  PERFORM set_config('app.system', 'on', true);
  DELETE FROM comments.comments WHERE resource_type = TG_ARGV[0] AND resource_id = OLD.id;
  DELETE FROM comments.reads WHERE resource_type = TG_ARGV[0] AND resource_id = OLD.id;
  PERFORM set_config('app.system', coalesce(prev, ''), true);
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER nodes_forget_comments AFTER DELETE ON files.nodes
FOR EACH ROW EXECUTE FUNCTION comments.forget_resource('files.node');
--> statement-breakpoint
CREATE TRIGGER assets_forget_comments AFTER DELETE ON media.assets
FOR EACH ROW EXECUTE FUNCTION comments.forget_resource('media.asset');
--> statement-breakpoint
CREATE TRIGGER albums_forget_comments AFTER DELETE ON media.albums
FOR EACH ROW EXECUTE FUNCTION comments.forget_resource('media.album');
--> statement-breakpoint

-- Realtime hints (ADR-0026): the thread, and the folder listing that shows its badge.
CREATE FUNCTION comments.comments_realtime() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  rec record;
  listing text;
BEGIN
  IF TG_OP = 'DELETE' THEN rec := OLD; ELSE rec := NEW; END IF;
  PERFORM events.realtime('comments:' || rec.resource_type || ':' || rec.resource_id);
  IF rec.resource_type = 'files.node' THEN
    SELECT 'files:' || n.space_id || ':' || coalesce(n.parent_id::text, 'root') INTO listing
    FROM files.nodes n WHERE n.id = rec.resource_id;
    IF listing IS NOT NULL THEN
      PERFORM events.realtime(listing);
    END IF;
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER comments_realtime AFTER INSERT OR UPDATE OR DELETE ON comments.comments
FOR EACH ROW EXECUTE FUNCTION comments.comments_realtime();
