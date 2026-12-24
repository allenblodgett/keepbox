-- pgvector (CLOUD-44). Not a trusted extension: a superuser runs
-- "CREATE EXTENSION vector" once per database; this then only confirms it.
CREATE EXTENSION IF NOT EXISTS vector;--> statement-breakpoint
CREATE TABLE "media"."face_rejections" (
	"face_id" uuid NOT NULL,
	"person_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "face_rejections_face_id_person_id_pk" PRIMARY KEY("face_id","person_id")
);
--> statement-breakpoint
CREATE TABLE "media"."faces" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"asset_id" uuid NOT NULL,
	"space_id" uuid NOT NULL,
	"person_id" uuid,
	"box_x" real NOT NULL,
	"box_y" real NOT NULL,
	"box_w" real NOT NULL,
	"box_h" real NOT NULL,
	"landmarks" jsonb NOT NULL,
	"score" real NOT NULL,
	"embedding" vector(128) NOT NULL,
	"assigned_by" text,
	"locked" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "media"."library_settings" (
	"space_id" uuid PRIMARY KEY NOT NULL,
	"faces_enabled" boolean DEFAULT false NOT NULL,
	"faces_changed_by" uuid,
	"faces_changed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "media"."people" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"space_id" uuid NOT NULL,
	"name" text,
	"hidden" boolean DEFAULT false NOT NULL,
	"cover_face_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "admin"."instance" ADD COLUMN "faces_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "media"."assets" ADD COLUMN "faces_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "media"."assets" ADD COLUMN "faces_error" text;--> statement-breakpoint
ALTER TABLE "media"."face_rejections" ADD CONSTRAINT "face_rejections_face_id_faces_id_fk" FOREIGN KEY ("face_id") REFERENCES "media"."faces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media"."face_rejections" ADD CONSTRAINT "face_rejections_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "media"."people"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media"."faces" ADD CONSTRAINT "faces_asset_id_assets_id_fk" FOREIGN KEY ("asset_id") REFERENCES "media"."assets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media"."faces" ADD CONSTRAINT "faces_space_id_spaces_id_fk" FOREIGN KEY ("space_id") REFERENCES "authz"."spaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media"."faces" ADD CONSTRAINT "faces_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "media"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media"."library_settings" ADD CONSTRAINT "library_settings_space_id_spaces_id_fk" FOREIGN KEY ("space_id") REFERENCES "authz"."spaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media"."people" ADD CONSTRAINT "people_space_id_spaces_id_fk" FOREIGN KEY ("space_id") REFERENCES "authz"."spaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "faces_asset_idx" ON "media"."faces" USING btree ("asset_id");--> statement-breakpoint
CREATE INDEX "faces_space_person_idx" ON "media"."faces" USING btree ("space_id","person_id");--> statement-breakpoint
CREATE INDEX "faces_embedding_idx" ON "media"."faces" USING hnsw ("embedding" vector_cosine_ops);--> statement-breakpoint
CREATE INDEX "people_space_idx" ON "media"."people" USING btree ("space_id");;--> statement-breakpoint
ALTER TABLE media.library_settings ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE media.library_settings FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY library_settings_select ON media.library_settings FOR SELECT USING (
  authz.is_system() OR space_id = ANY ((SELECT authz.my_space_ids('viewer'))::uuid[])
);
--> statement-breakpoint
-- Turning face recognition on or off is for a library's owners.
CREATE POLICY library_settings_write ON media.library_settings FOR ALL
USING (authz.is_system() OR space_id = ANY ((SELECT authz.my_space_ids('owner'))::uuid[]))
WITH CHECK (authz.is_system() OR space_id = ANY ((SELECT authz.my_space_ids('owner'))::uuid[]));
--> statement-breakpoint
ALTER TABLE media.people ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE media.people FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY people_select ON media.people FOR SELECT USING (
  authz.is_system() OR space_id = ANY ((SELECT authz.my_space_ids('viewer'))::uuid[])
);
--> statement-breakpoint
CREATE POLICY people_write ON media.people FOR ALL
USING (authz.is_system() OR space_id = ANY ((SELECT authz.my_space_ids('editor'))::uuid[]))
WITH CHECK (authz.is_system() OR space_id = ANY ((SELECT authz.my_space_ids('editor'))::uuid[]));
--> statement-breakpoint
ALTER TABLE media.faces ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE media.faces FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY faces_select ON media.faces FOR SELECT USING (
  authz.is_system() OR space_id = ANY ((SELECT authz.my_space_ids('viewer'))::uuid[])
);
--> statement-breakpoint
-- Only the worker finds faces; editors can move them between people.
CREATE POLICY faces_insert ON media.faces FOR INSERT WITH CHECK (authz.is_system());
--> statement-breakpoint
CREATE POLICY faces_update ON media.faces FOR UPDATE
USING (authz.is_system() OR space_id = ANY ((SELECT authz.my_space_ids('editor'))::uuid[]))
WITH CHECK (authz.is_system() OR space_id = ANY ((SELECT authz.my_space_ids('editor'))::uuid[]));
--> statement-breakpoint
CREATE POLICY faces_delete ON media.faces FOR DELETE USING (
  authz.is_system() OR space_id = ANY ((SELECT authz.my_space_ids('owner'))::uuid[])
);
--> statement-breakpoint
ALTER TABLE media.face_rejections ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE media.face_rejections FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY face_rejections_all ON media.face_rejections FOR ALL
USING (authz.is_system() OR EXISTS (SELECT 1 FROM media.faces f WHERE f.id = face_id))
WITH CHECK (
  authz.is_system() OR EXISTS (
    SELECT 1 FROM media.faces f
    WHERE f.id = face_id AND f.space_id = ANY ((SELECT authz.my_space_ids('editor'))::uuid[])
  )
);
