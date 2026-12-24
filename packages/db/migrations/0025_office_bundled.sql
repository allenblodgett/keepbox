ALTER TABLE "admin"."office" ADD COLUMN "discovery_url" text;--> statement-breakpoint
ALTER TABLE "admin"."office" ADD COLUMN "source" text DEFAULT 'admin' NOT NULL;