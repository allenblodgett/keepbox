CREATE TABLE "admin"."mailer" (
	"singleton" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"provider" text NOT NULL,
	"from_name" text NOT NULL,
	"from_address" text NOT NULL,
	"settings" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"secret" text,
	"last_test_at" timestamp with time zone,
	"last_test_ok" boolean,
	"last_test_error" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mailer_singleton" CHECK ("admin"."mailer"."singleton" = true)
);
--> statement-breakpoint
ALTER TABLE "admin"."mailer" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "admin"."mailer" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY mailer_system_only ON "admin"."mailer" FOR ALL USING (authz.is_system()) WITH CHECK (authz.is_system());
