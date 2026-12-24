CREATE SCHEMA "notifications";
--> statement-breakpoint
CREATE TABLE "notifications"."preferences" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"email_frequency" text DEFAULT 'immediate' NOT NULL,
	"email_include_content" boolean DEFAULT false NOT NULL,
	"types" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"last_digest_at" timestamp with time zone,
	CONSTRAINT "preferences_email_frequency_valid" CHECK ("notifications"."preferences"."email_frequency" in ('off', 'immediate', 'daily'))
);
--> statement-breakpoint
CREATE TABLE "notifications"."notifications" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"user_id" uuid NOT NULL,
	"type" text NOT NULL,
	"actor_id" uuid,
	"resource_type" text,
	"resource_id" uuid,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"group_key" text,
	"count" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"read_at" timestamp with time zone,
	"email_state" text DEFAULT 'none' NOT NULL,
	"emailed_at" timestamp with time zone,
	CONSTRAINT "notifications_email_state_valid" CHECK ("notifications"."notifications"."email_state" in ('none', 'pending', 'sent', 'skipped'))
);
--> statement-breakpoint
ALTER TABLE "notifications"."preferences" ADD CONSTRAINT "preferences_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "identity"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notifications"."notifications" ADD CONSTRAINT "notifications_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "identity"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notifications"."notifications" ADD CONSTRAINT "notifications_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "identity"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "notifications_user_idx" ON "notifications"."notifications" USING btree ("user_id","updated_at");--> statement-breakpoint
CREATE INDEX "notifications_email_pending_idx" ON "notifications"."notifications" USING btree ("user_id") WHERE "notifications"."notifications"."email_state" = 'pending';--> statement-breakpoint
CREATE UNIQUE INDEX "notifications_unread_group_unique" ON "notifications"."notifications" USING btree ("user_id","group_key") WHERE "notifications"."notifications"."read_at" is null and "notifications"."notifications"."group_key" is not null;--> statement-breakpoint

-- Row-level security: you see, mark read and dismiss your own notifications;
-- only the system (the worker) creates them. Preferences are yours alone.
ALTER TABLE notifications.notifications ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE notifications.notifications FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY notifications_select ON notifications.notifications FOR SELECT
USING (authz.is_system() OR user_id = authz.current_principal());
--> statement-breakpoint
CREATE POLICY notifications_update ON notifications.notifications FOR UPDATE
USING (authz.is_system() OR user_id = authz.current_principal())
WITH CHECK (authz.is_system() OR user_id = authz.current_principal());
--> statement-breakpoint
CREATE POLICY notifications_delete ON notifications.notifications FOR DELETE
USING (authz.is_system() OR user_id = authz.current_principal());
--> statement-breakpoint
CREATE POLICY notifications_insert ON notifications.notifications FOR INSERT
WITH CHECK (authz.is_system());
--> statement-breakpoint
ALTER TABLE notifications.preferences ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE notifications.preferences FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY preferences_own ON notifications.preferences FOR ALL
USING (authz.is_system() OR user_id = authz.current_principal())
WITH CHECK (authz.is_system() OR user_id = authz.current_principal());
--> statement-breakpoint

-- Realtime (ADR-0026): the bell updates in every open tab of its owner.
CREATE FUNCTION notifications.notifications_realtime() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM events.realtime('notifications:' || CASE WHEN TG_OP = 'DELETE' THEN OLD.user_id ELSE NEW.user_id END);
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER notifications_realtime AFTER INSERT OR UPDATE OR DELETE ON notifications.notifications
FOR EACH ROW EXECUTE FUNCTION notifications.notifications_realtime();
