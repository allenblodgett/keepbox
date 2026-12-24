CREATE TABLE "media"."derivatives" (
	"asset_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"recipe" integer NOT NULL,
	"storage_pool" text NOT NULL,
	"blob_key" text NOT NULL,
	"mime_type" text NOT NULL,
	"width" integer,
	"height" integer,
	"size_bytes" bigint NOT NULL,
	"sha256" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "derivatives_asset_id_kind_pk" PRIMARY KEY("asset_id","kind"),
	CONSTRAINT "derivatives_kind_valid" CHECK ("media"."derivatives"."kind" in ('thumb', 'preview', 'poster', 'video'))
);
--> statement-breakpoint
ALTER TABLE "media"."assets" ADD COLUMN "derivatives_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "media"."assets" ADD COLUMN "derivatives_error" text;--> statement-breakpoint
ALTER TABLE "media"."derivatives" ADD CONSTRAINT "derivatives_asset_id_assets_id_fk" FOREIGN KEY ("asset_id") REFERENCES "media"."assets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media"."derivatives" ADD CONSTRAINT "derivatives_blob_key_blobs_key_fk" FOREIGN KEY ("blob_key") REFERENCES "storage"."blobs"("key") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "derivatives_blob_idx" ON "media"."derivatives" USING btree ("blob_key");--> statement-breakpoint
ALTER TABLE media.derivatives ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE media.derivatives FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
-- Readable wherever the asset is; only the worker (system) writes.
CREATE POLICY derivatives_select ON media.derivatives FOR SELECT USING (
  authz.is_system() OR EXISTS (SELECT 1 FROM media.assets a WHERE a.id = asset_id)
);
--> statement-breakpoint
CREATE POLICY derivatives_write ON media.derivatives FOR ALL
USING (authz.is_system()) WITH CHECK (authz.is_system());
