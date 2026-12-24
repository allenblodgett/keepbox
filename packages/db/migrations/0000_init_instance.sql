CREATE SCHEMA "admin";
--> statement-breakpoint
CREATE TABLE "admin"."instance" (
	"singleton" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"instance_id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "instance_singleton" CHECK ("admin"."instance"."singleton" = true)
);
