CREATE TABLE "storage"."pools" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"provider" text NOT NULL,
	"settings" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"credentials" text,
	"access_key_hint" text,
	"accepting_writes" boolean DEFAULT true NOT NULL,
	"last_checked_at" timestamp with time zone,
	"last_check_ok" boolean,
	"last_check_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pools_id_slug" CHECK ("storage"."pools"."id" ~ '^[a-z0-9][a-z0-9-]{1,39}$'),
	CONSTRAINT "pools_credentials_kind" CHECK (("storage"."pools"."provider" = 'builtin') = ("storage"."pools"."credentials" is null))
);
--> statement-breakpoint
-- The built-in pool (configured by environment variables) that every existing blob already lives in.
INSERT INTO "storage"."pools" ("id", "name", "provider") VALUES ('default', 'Built-in storage', 'builtin');--> statement-breakpoint
ALTER TABLE "admin"."instance" ADD COLUMN "default_storage_pool" text DEFAULT 'default' NOT NULL;--> statement-breakpoint
ALTER TABLE "authz"."spaces" ADD COLUMN "storage_pool" text;--> statement-breakpoint
ALTER TABLE "files"."upload_sessions" ADD COLUMN "storage_pool" text DEFAULT 'default' NOT NULL;--> statement-breakpoint
ALTER TABLE "admin"."instance" ADD CONSTRAINT "instance_default_storage_pool_pools_id_fk" FOREIGN KEY ("default_storage_pool") REFERENCES "storage"."pools"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "authz"."spaces" ADD CONSTRAINT "spaces_storage_pool_pools_id_fk" FOREIGN KEY ("storage_pool") REFERENCES "storage"."pools"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "files"."upload_sessions" ADD CONSTRAINT "upload_sessions_storage_pool_pools_id_fk" FOREIGN KEY ("storage_pool") REFERENCES "storage"."pools"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "storage"."blobs" ADD CONSTRAINT "blobs_storage_pool_pools_id_fk" FOREIGN KEY ("storage_pool") REFERENCES "storage"."pools"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "blobs_pool_idx" ON "storage"."blobs" USING btree ("storage_pool");--> statement-breakpoint
-- Locked down last, after the foreign keys above have validated existing rows.
ALTER TABLE "storage"."pools" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "storage"."pools" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY pools_system_only ON "storage"."pools" FOR ALL USING (authz.is_system()) WITH CHECK (authz.is_system());
