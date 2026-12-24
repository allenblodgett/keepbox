CREATE SCHEMA "audit";
--> statement-breakpoint
CREATE SCHEMA "sharing";
--> statement-breakpoint
CREATE TABLE "audit"."events" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"action" text NOT NULL,
	"actor_user_id" uuid,
	"actor_link_id" uuid,
	"resource_type" text,
	"resource_id" uuid,
	"details" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"ip" text
);
--> statement-breakpoint
CREATE TABLE "sharing"."links" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"resource_type" text NOT NULL,
	"resource_id" uuid NOT NULL,
	"space_id" uuid NOT NULL,
	"scope" text NOT NULL,
	"token_hash" text NOT NULL,
	"label" text,
	"password_hash" text,
	"expires_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"access_count" integer DEFAULT 0 NOT NULL,
	"last_accessed_at" timestamp with time zone,
	CONSTRAINT "links_scope_valid" CHECK ("sharing"."links"."scope" in ('view', 'upload', 'edit'))
);
--> statement-breakpoint
ALTER TABLE "sharing"."links" ADD CONSTRAINT "links_space_id_spaces_id_fk" FOREIGN KEY ("space_id") REFERENCES "authz"."spaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "audit_events_at_idx" ON "audit"."events" USING btree ("at");--> statement-breakpoint
CREATE INDEX "audit_events_resource_idx" ON "audit"."events" USING btree ("resource_type","resource_id");--> statement-breakpoint
CREATE INDEX "audit_events_actor_idx" ON "audit"."events" USING btree ("actor_user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "links_token_hash_unique" ON "sharing"."links" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "links_resource_idx" ON "sharing"."links" USING btree ("resource_type","resource_id");