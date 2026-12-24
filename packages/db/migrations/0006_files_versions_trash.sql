CREATE SCHEMA "storage";
--> statement-breakpoint
CREATE TABLE "storage"."blobs" (
	"key" text PRIMARY KEY NOT NULL,
	"storage_pool" text DEFAULT 'default' NOT NULL,
	"size_bytes" bigint NOT NULL,
	"sha256" text NOT NULL,
	"content_type" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "blobs_sha256_hex" CHECK ("storage"."blobs"."sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "blobs_size_nonnegative" CHECK ("storage"."blobs"."size_bytes" >= 0)
);
--> statement-breakpoint
DROP INDEX "files"."versions_node_idx";--> statement-breakpoint
ALTER TABLE "files"."nodes" ADD COLUMN "trashed_by" uuid;--> statement-breakpoint
ALTER TABLE "files"."nodes" ADD COLUMN "trash_root_id" uuid;--> statement-breakpoint
ALTER TABLE "files"."versions" ADD COLUMN "version_number" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "files"."versions" ADD COLUMN "restored_from_id" uuid;--> statement-breakpoint
CREATE INDEX "blobs_sha256_idx" ON "storage"."blobs" USING btree ("sha256");--> statement-breakpoint
ALTER TABLE "files"."versions" ADD CONSTRAINT "versions_blob_key_blobs_key_fk" FOREIGN KEY ("blob_key") REFERENCES "storage"."blobs"("key") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media"."assets" ADD CONSTRAINT "assets_blob_key_blobs_key_fk" FOREIGN KEY ("blob_key") REFERENCES "storage"."blobs"("key") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "nodes_trash_idx" ON "files"."nodes" USING btree ("space_id","trashed_at") WHERE "files"."nodes"."trashed_at" is not null and "files"."nodes"."trash_root_id" = "files"."nodes"."id";--> statement-breakpoint
CREATE UNIQUE INDEX "versions_node_number_unique" ON "files"."versions" USING btree ("node_id","version_number");--> statement-breakpoint
CREATE INDEX "versions_blob_idx" ON "files"."versions" USING btree ("blob_key");--> statement-breakpoint
CREATE INDEX "assets_blob_idx" ON "media"."assets" USING btree ("blob_key");