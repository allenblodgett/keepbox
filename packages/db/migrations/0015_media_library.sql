CREATE TABLE "media"."asset_tags" (
	"asset_id" uuid NOT NULL,
	"tag_id" uuid NOT NULL,
	CONSTRAINT "asset_tags_asset_id_tag_id_pk" PRIMARY KEY("asset_id","tag_id")
);
--> statement-breakpoint
CREATE TABLE "media"."collections" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"space_id" uuid NOT NULL,
	"title" text NOT NULL,
	"description" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "media"."favorites" (
	"user_id" uuid NOT NULL,
	"asset_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "favorites_user_id_asset_id_pk" PRIMARY KEY("user_id","asset_id")
);
--> statement-breakpoint
CREATE TABLE "media"."tags" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"space_id" uuid NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DROP INDEX "media"."assets_space_taken_idx";--> statement-breakpoint
DROP INDEX "media"."assets_sha256_idx";--> statement-breakpoint
ALTER TABLE "media"."albums" ADD COLUMN "description" text;--> statement-breakpoint
ALTER TABLE "media"."albums" ADD COLUMN "collection_id" uuid;--> statement-breakpoint
ALTER TABLE "media"."assets" ADD COLUMN "original_name" text;--> statement-breakpoint
ALTER TABLE "media"."assets" ADD COLUMN "title" text;--> statement-breakpoint
ALTER TABLE "media"."assets" ADD COLUMN "description" text;--> statement-breakpoint
ALTER TABLE "media"."assets" ADD COLUMN "rating" smallint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "media"."assets" ADD COLUMN "archived_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "media"."assets" ADD COLUMN "trashed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "media"."assets" ADD COLUMN "sort_at" timestamp with time zone GENERATED ALWAYS AS (coalesce(taken_at, created_at)) STORED NOT NULL;--> statement-breakpoint
ALTER TABLE "media"."asset_tags" ADD CONSTRAINT "asset_tags_asset_id_assets_id_fk" FOREIGN KEY ("asset_id") REFERENCES "media"."assets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media"."asset_tags" ADD CONSTRAINT "asset_tags_tag_id_tags_id_fk" FOREIGN KEY ("tag_id") REFERENCES "media"."tags"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media"."collections" ADD CONSTRAINT "collections_space_id_spaces_id_fk" FOREIGN KEY ("space_id") REFERENCES "authz"."spaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media"."favorites" ADD CONSTRAINT "favorites_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "identity"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media"."favorites" ADD CONSTRAINT "favorites_asset_id_assets_id_fk" FOREIGN KEY ("asset_id") REFERENCES "media"."assets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media"."tags" ADD CONSTRAINT "tags_space_id_spaces_id_fk" FOREIGN KEY ("space_id") REFERENCES "authz"."spaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "asset_tags_tag_idx" ON "media"."asset_tags" USING btree ("tag_id");--> statement-breakpoint
CREATE INDEX "collections_space_idx" ON "media"."collections" USING btree ("space_id");--> statement-breakpoint
CREATE INDEX "favorites_asset_idx" ON "media"."favorites" USING btree ("asset_id");--> statement-breakpoint
CREATE UNIQUE INDEX "tags_space_name_unique" ON "media"."tags" USING btree ("space_id",lower("name"));--> statement-breakpoint
ALTER TABLE "media"."albums" ADD CONSTRAINT "albums_collection_id_collections_id_fk" FOREIGN KEY ("collection_id") REFERENCES "media"."collections"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "assets_timeline_idx" ON "media"."assets" USING btree ("space_id","sort_at" DESC NULLS LAST,"id" DESC NULLS LAST) WHERE "media"."assets"."trashed_at" is null;--> statement-breakpoint
-- Earlier ingestion could register the same content twice in a space; keep the oldest.
DELETE FROM "media"."assets" a USING "media"."assets" b
WHERE a.space_id = b.space_id AND a.sha256 = b.sha256 AND (a.created_at, a.id) > (b.created_at, b.id);--> statement-breakpoint
CREATE UNIQUE INDEX "assets_space_sha256_unique" ON "media"."assets" USING btree ("space_id","sha256") WHERE "media"."assets"."trashed_at" is null;--> statement-breakpoint
ALTER TABLE "media"."assets" ADD CONSTRAINT "assets_rating_range" CHECK ("media"."assets"."rating" between 0 and 5);;--> statement-breakpoint
-- The name each asset arrived with, from the file version it came from.
UPDATE "media"."assets" a SET original_name = n.name
FROM "files"."versions" v JOIN "files"."nodes" n ON n.id = v.node_id
WHERE v.id = a.source_version_id AND a.original_name IS NULL;
--> statement-breakpoint
-- Row-level security (CLOUD-22). Same rules as before for assets and albums,
-- rewritten with the per-query InitPlan helpers the file tree uses, so large
-- libraries don't evaluate permission functions row by row.
DROP POLICY assets_select ON media.assets;
--> statement-breakpoint
DROP POLICY assets_insert ON media.assets;
--> statement-breakpoint
DROP POLICY assets_update ON media.assets;
--> statement-breakpoint
DROP POLICY assets_delete ON media.assets;
--> statement-breakpoint
CREATE POLICY assets_select ON media.assets FOR SELECT USING (
  authz.is_system()
  OR space_id = ANY ((SELECT authz.my_space_ids('viewer'))::uuid[])
  OR id = ANY ((SELECT authz.my_granted_ids('media.asset', 'viewer'))::uuid[])
  OR media.asset_in_shared_album(id)
);
--> statement-breakpoint
CREATE POLICY assets_insert ON media.assets FOR INSERT WITH CHECK (
  authz.is_system() OR space_id = ANY ((SELECT authz.my_space_ids('editor'))::uuid[])
);
--> statement-breakpoint
CREATE POLICY assets_update ON media.assets FOR UPDATE
USING (authz.is_system() OR space_id = ANY ((SELECT authz.my_space_ids('editor'))::uuid[]))
WITH CHECK (authz.is_system() OR space_id = ANY ((SELECT authz.my_space_ids('editor'))::uuid[]));
--> statement-breakpoint
CREATE POLICY assets_delete ON media.assets FOR DELETE USING (
  authz.is_system() OR space_id = ANY ((SELECT authz.my_space_ids('owner'))::uuid[])
);
--> statement-breakpoint
DROP POLICY albums_select ON media.albums;
--> statement-breakpoint
CREATE POLICY albums_select ON media.albums FOR SELECT USING (
  authz.is_system()
  OR space_id = ANY ((SELECT authz.my_space_ids('viewer'))::uuid[])
  OR id = ANY ((SELECT authz.my_granted_ids('media.album', 'viewer'))::uuid[])
);
--> statement-breakpoint
ALTER TABLE media.collections ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE media.collections FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY collections_select ON media.collections FOR SELECT USING (
  authz.is_system() OR space_id = ANY ((SELECT authz.my_space_ids('viewer'))::uuid[])
);
--> statement-breakpoint
CREATE POLICY collections_write ON media.collections FOR ALL
USING (authz.is_system() OR space_id = ANY ((SELECT authz.my_space_ids('editor'))::uuid[]))
WITH CHECK (authz.is_system() OR space_id = ANY ((SELECT authz.my_space_ids('editor'))::uuid[]));
--> statement-breakpoint
ALTER TABLE media.favorites ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE media.favorites FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
-- Favorites are private to each person, and only for assets they can see.
CREATE POLICY favorites_own ON media.favorites FOR ALL
USING (authz.is_system() OR user_id = authz.current_principal())
WITH CHECK (
  authz.is_system()
  OR (user_id = authz.current_principal() AND EXISTS (SELECT 1 FROM media.assets s WHERE s.id = asset_id))
);
--> statement-breakpoint
ALTER TABLE media.tags ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE media.tags FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tags_select ON media.tags FOR SELECT USING (
  authz.is_system() OR space_id = ANY ((SELECT authz.my_space_ids('viewer'))::uuid[])
);
--> statement-breakpoint
CREATE POLICY tags_write ON media.tags FOR ALL
USING (authz.is_system() OR space_id = ANY ((SELECT authz.my_space_ids('editor'))::uuid[]))
WITH CHECK (authz.is_system() OR space_id = ANY ((SELECT authz.my_space_ids('editor'))::uuid[]));
--> statement-breakpoint
ALTER TABLE media.asset_tags ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE media.asset_tags FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY asset_tags_select ON media.asset_tags FOR SELECT USING (
  EXISTS (SELECT 1 FROM media.assets s WHERE s.id = asset_id)
);
--> statement-breakpoint
-- Tag an asset with a tag from its own space, if you can edit that space.
CREATE POLICY asset_tags_write ON media.asset_tags FOR ALL
USING (
  authz.is_system() OR EXISTS (
    SELECT 1 FROM media.assets s
    WHERE s.id = asset_id AND s.space_id = ANY ((SELECT authz.my_space_ids('editor'))::uuid[])
  )
)
WITH CHECK (
  authz.is_system() OR EXISTS (
    SELECT 1 FROM media.assets s JOIN media.tags t ON t.space_id = s.space_id
    WHERE s.id = asset_id AND t.id = tag_id
      AND s.space_id = ANY ((SELECT authz.my_space_ids('editor'))::uuid[])
  )
);
