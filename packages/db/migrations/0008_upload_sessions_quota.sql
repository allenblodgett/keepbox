CREATE TABLE "files"."upload_parts" (
	"session_id" uuid NOT NULL,
	"part_number" integer NOT NULL,
	"size_bytes" bigint NOT NULL,
	"sha256" text NOT NULL,
	"etag" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "upload_parts_session_id_part_number_pk" PRIMARY KEY("session_id","part_number")
);
--> statement-breakpoint
CREATE TABLE "files"."upload_sessions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"user_id" uuid NOT NULL,
	"space_id" uuid NOT NULL,
	"parent_id" uuid,
	"name" text NOT NULL,
	"size_bytes" bigint NOT NULL,
	"chunk_size" integer NOT NULL,
	"expected_sha256" text,
	"content_type" text,
	"on_conflict" text DEFAULT 'version' NOT NULL,
	"blob_key" text NOT NULL,
	"storage_upload_id" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"result_node_id" uuid,
	"error" text,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "upload_sessions_size_nonnegative" CHECK ("files"."upload_sessions"."size_bytes" >= 0)
);
--> statement-breakpoint
ALTER TABLE "authz"."spaces" ADD COLUMN "quota_bytes" bigint;--> statement-breakpoint
ALTER TABLE "files"."upload_parts" ADD CONSTRAINT "upload_parts_session_id_upload_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "files"."upload_sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "files"."upload_sessions" ADD CONSTRAINT "upload_sessions_space_id_spaces_id_fk" FOREIGN KEY ("space_id") REFERENCES "authz"."spaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "upload_sessions_user_idx" ON "files"."upload_sessions" USING btree ("user_id","status");--> statement-breakpoint
CREATE INDEX "upload_sessions_active_space_idx" ON "files"."upload_sessions" USING btree ("space_id") WHERE "files"."upload_sessions"."status" in ('active', 'completing');--> statement-breakpoint
CREATE INDEX "upload_sessions_expiry_idx" ON "files"."upload_sessions" USING btree ("expires_at") WHERE "files"."upload_sessions"."status" = 'active';