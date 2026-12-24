CREATE SCHEMA "identity";
--> statement-breakpoint
CREATE SCHEMA "authz";
--> statement-breakpoint
CREATE SCHEMA "files";
--> statement-breakpoint
CREATE SCHEMA "media";
--> statement-breakpoint
CREATE SCHEMA "documents";
--> statement-breakpoint
CREATE SCHEMA "events";
--> statement-breakpoint
CREATE TABLE "identity"."users" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"email" text NOT NULL,
	"display_name" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_status_valid" CHECK ("identity"."users"."status" in ('active', 'disabled'))
);
--> statement-breakpoint
CREATE TABLE "authz"."grants" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"resource_type" text NOT NULL,
	"resource_id" uuid NOT NULL,
	"principal_type" text NOT NULL,
	"principal_id" uuid NOT NULL,
	"role" text NOT NULL,
	"granted_by" uuid,
	"expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "grants_resource_principal_unique" UNIQUE("resource_type","resource_id","principal_id"),
	CONSTRAINT "grants_role_valid" CHECK (role in ('viewer', 'commenter', 'editor', 'owner')),
	CONSTRAINT "grants_resource_type_valid" CHECK (resource_type in ('files.node', 'media.asset', 'media.album', 'documents.document')),
	CONSTRAINT "grants_principal_type_valid" CHECK ("authz"."grants"."principal_type" in ('user', 'group', 'link'))
);
--> statement-breakpoint
CREATE TABLE "authz"."group_members" (
	"group_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"role" text DEFAULT 'member' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "group_members_group_id_user_id_pk" PRIMARY KEY("group_id","user_id"),
	CONSTRAINT "group_members_role_valid" CHECK ("authz"."group_members"."role" in ('member', 'manager'))
);
--> statement-breakpoint
CREATE TABLE "authz"."groups" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "authz"."space_members" (
	"space_id" uuid NOT NULL,
	"principal_type" text NOT NULL,
	"principal_id" uuid NOT NULL,
	"role" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "space_members_space_id_principal_id_pk" PRIMARY KEY("space_id","principal_id"),
	CONSTRAINT "space_members_role_valid" CHECK (role in ('viewer', 'commenter', 'editor', 'owner')),
	CONSTRAINT "space_members_principal_type_valid" CHECK ("authz"."space_members"."principal_type" in ('user', 'group'))
);
--> statement-breakpoint
CREATE TABLE "authz"."spaces" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"owner_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "spaces_owner_matches_kind" CHECK (("authz"."spaces"."kind" = 'personal') = ("authz"."spaces"."owner_user_id" is not null))
);
--> statement-breakpoint
CREATE TABLE "files"."nodes" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"space_id" uuid NOT NULL,
	"parent_id" uuid,
	"path" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"current_version_id" uuid,
	"created_by" uuid,
	"trashed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "nodes_kind_valid" CHECK ("files"."nodes"."kind" in ('folder', 'file')),
	CONSTRAINT "nodes_name_valid" CHECK (length("files"."nodes"."name") between 1 and 255 and position('/' in "files"."nodes"."name") = 0)
);
--> statement-breakpoint
CREATE TABLE "files"."versions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"node_id" uuid NOT NULL,
	"storage_pool" text DEFAULT 'default' NOT NULL,
	"blob_key" text NOT NULL,
	"size_bytes" bigint NOT NULL,
	"sha256" text NOT NULL,
	"mime_type" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "versions_sha256_hex" CHECK ("files"."versions"."sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "versions_size_nonnegative" CHECK ("files"."versions"."size_bytes" >= 0)
);
--> statement-breakpoint
CREATE TABLE "media"."album_items" (
	"album_id" uuid NOT NULL,
	"asset_id" uuid NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"added_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "album_items_album_id_asset_id_pk" PRIMARY KEY("album_id","asset_id")
);
--> statement-breakpoint
CREATE TABLE "media"."albums" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"space_id" uuid NOT NULL,
	"title" text NOT NULL,
	"cover_asset_id" uuid,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "media"."assets" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"space_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"source_version_id" uuid,
	"storage_pool" text DEFAULT 'default' NOT NULL,
	"blob_key" text NOT NULL,
	"size_bytes" bigint NOT NULL,
	"sha256" text NOT NULL,
	"mime_type" text NOT NULL,
	"taken_at" timestamp with time zone,
	"width" integer,
	"height" integer,
	"duration_ms" integer,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "assets_kind_valid" CHECK ("media"."assets"."kind" in ('photo', 'video')),
	CONSTRAINT "assets_sha256_hex" CHECK ("media"."assets"."sha256" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "documents"."documents" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"space_id" uuid NOT NULL,
	"node_id" uuid,
	"kind" text NOT NULL,
	"title" text NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "documents_kind_valid" CHECK ("documents"."documents"."kind" in ('text', 'spreadsheet', 'presentation'))
);
--> statement-breakpoint
CREATE TABLE "events"."outbox" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"type" text NOT NULL,
	"payload" jsonb NOT NULL,
	"actor_id" uuid,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"published_at" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
ALTER TABLE "authz"."group_members" ADD CONSTRAINT "group_members_group_id_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "authz"."groups"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "authz"."group_members" ADD CONSTRAINT "group_members_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "identity"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "authz"."space_members" ADD CONSTRAINT "space_members_space_id_spaces_id_fk" FOREIGN KEY ("space_id") REFERENCES "authz"."spaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "authz"."spaces" ADD CONSTRAINT "spaces_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "identity"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "files"."nodes" ADD CONSTRAINT "nodes_space_id_spaces_id_fk" FOREIGN KEY ("space_id") REFERENCES "authz"."spaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "files"."nodes" ADD CONSTRAINT "nodes_parent_id_nodes_id_fk" FOREIGN KEY ("parent_id") REFERENCES "files"."nodes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "files"."versions" ADD CONSTRAINT "versions_node_id_nodes_id_fk" FOREIGN KEY ("node_id") REFERENCES "files"."nodes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media"."album_items" ADD CONSTRAINT "album_items_album_id_albums_id_fk" FOREIGN KEY ("album_id") REFERENCES "media"."albums"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media"."album_items" ADD CONSTRAINT "album_items_asset_id_assets_id_fk" FOREIGN KEY ("asset_id") REFERENCES "media"."assets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media"."albums" ADD CONSTRAINT "albums_space_id_spaces_id_fk" FOREIGN KEY ("space_id") REFERENCES "authz"."spaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media"."assets" ADD CONSTRAINT "assets_space_id_spaces_id_fk" FOREIGN KEY ("space_id") REFERENCES "authz"."spaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "documents"."documents" ADD CONSTRAINT "documents_space_id_spaces_id_fk" FOREIGN KEY ("space_id") REFERENCES "authz"."spaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "users_email_unique" ON "identity"."users" USING btree (lower("email"));--> statement-breakpoint
CREATE INDEX "grants_principal_idx" ON "authz"."grants" USING btree ("principal_id");--> statement-breakpoint
CREATE INDEX "group_members_user_idx" ON "authz"."group_members" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "groups_name_unique" ON "authz"."groups" USING btree (lower("name"));--> statement-breakpoint
CREATE INDEX "space_members_principal_idx" ON "authz"."space_members" USING btree ("principal_id");--> statement-breakpoint
CREATE UNIQUE INDEX "spaces_personal_owner_unique" ON "authz"."spaces" USING btree ("owner_user_id") WHERE "authz"."spaces"."kind" = 'personal';--> statement-breakpoint
CREATE UNIQUE INDEX "nodes_sibling_name_unique" ON "files"."nodes" USING btree ("space_id",coalesce("parent_id", '00000000-0000-0000-0000-000000000000'::uuid),lower("name")) WHERE "files"."nodes"."trashed_at" is null;--> statement-breakpoint
CREATE INDEX "nodes_parent_idx" ON "files"."nodes" USING btree ("parent_id");--> statement-breakpoint
CREATE INDEX "nodes_path_idx" ON "files"."nodes" USING gin ("path");--> statement-breakpoint
CREATE INDEX "versions_node_idx" ON "files"."versions" USING btree ("node_id");--> statement-breakpoint
CREATE INDEX "album_items_asset_idx" ON "media"."album_items" USING btree ("asset_id");--> statement-breakpoint
CREATE INDEX "albums_space_idx" ON "media"."albums" USING btree ("space_id");--> statement-breakpoint
CREATE INDEX "assets_space_taken_idx" ON "media"."assets" USING btree ("space_id","taken_at");--> statement-breakpoint
CREATE INDEX "assets_sha256_idx" ON "media"."assets" USING btree ("space_id","sha256");--> statement-breakpoint
CREATE INDEX "documents_space_idx" ON "documents"."documents" USING btree ("space_id");--> statement-breakpoint
CREATE INDEX "outbox_unpublished_idx" ON "events"."outbox" USING btree ("occurred_at") WHERE "events"."outbox"."published_at" is null;