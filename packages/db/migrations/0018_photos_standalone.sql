ALTER TABLE "media"."assets" ADD COLUMN "file_modified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "media"."assets" ADD COLUMN "sidecar_blob_key" text;--> statement-breakpoint
ALTER TABLE "media"."assets" ADD CONSTRAINT "assets_sidecar_blob_key_blobs_key_fk" FOREIGN KEY ("sidecar_blob_key") REFERENCES "storage"."blobs"("key") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
-- sort_at gains the file-modified fallback. Dropping it drops the timeline index, re-created below.
ALTER TABLE "media"."assets" DROP COLUMN "sort_at";--> statement-breakpoint
ALTER TABLE "media"."assets" ADD COLUMN "sort_at" timestamp with time zone GENERATED ALWAYS AS (coalesce(taken_at, file_modified_at, created_at)) STORED NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "assets_timeline_idx" ON "media"."assets" USING btree ("space_id","sort_at" DESC NULLS LAST,"id" DESC NULLS LAST) WHERE "media"."assets"."trashed_at" is null;
