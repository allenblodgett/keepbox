ALTER TABLE "identity"."sessions" ADD COLUMN "scopes" text[];--> statement-breakpoint
ALTER TABLE "identity"."users" ADD COLUMN "is_service" boolean DEFAULT false NOT NULL;