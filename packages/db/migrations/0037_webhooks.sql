CREATE SCHEMA "integrations";
--> statement-breakpoint
CREATE TABLE "integrations"."webhook_deliveries" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"webhook_id" uuid NOT NULL,
	"event_key" text NOT NULL,
	"event_type" text NOT NULL,
	"payload" jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_attempt_at" timestamp with time zone,
	"last_status" integer,
	"last_error" text,
	"duration_ms" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "integrations"."webhooks" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"owner_id" uuid NOT NULL,
	"name" text NOT NULL,
	"url" text NOT NULL,
	"secret" text NOT NULL,
	"events" text[] DEFAULT '{}'::text[] NOT NULL,
	"folder_id" uuid,
	"allow_private" boolean DEFAULT false NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"disabled_reason" text,
	"consecutive_failures" integer DEFAULT 0 NOT NULL,
	"last_delivery_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "integrations"."webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_webhook_id_webhooks_id_fk" FOREIGN KEY ("webhook_id") REFERENCES "integrations"."webhooks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integrations"."webhooks" ADD CONSTRAINT "webhooks_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "identity"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "webhook_deliveries_event_unique" ON "integrations"."webhook_deliveries" USING btree ("webhook_id","event_key");--> statement-breakpoint
CREATE INDEX "webhook_deliveries_due_idx" ON "integrations"."webhook_deliveries" USING btree ("next_attempt_at") WHERE "integrations"."webhook_deliveries"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "webhook_deliveries_webhook_idx" ON "integrations"."webhook_deliveries" USING btree ("webhook_id","created_at");--> statement-breakpoint
CREATE INDEX "webhooks_owner_idx" ON "integrations"."webhooks" USING btree ("owner_id");--> statement-breakpoint

-- Webhooks belong to their owner; the worker (system) delivers.
ALTER TABLE integrations.webhooks ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE integrations.webhooks FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY webhooks_own ON integrations.webhooks FOR ALL
USING (authz.is_system() OR owner_id = authz.current_principal())
WITH CHECK (authz.is_system() OR owner_id = authz.current_principal());
--> statement-breakpoint
ALTER TABLE integrations.webhook_deliveries ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE integrations.webhook_deliveries FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY webhook_deliveries_own ON integrations.webhook_deliveries FOR ALL
USING (authz.is_system() OR webhook_id IN (SELECT w.id FROM integrations.webhooks w))
WITH CHECK (authz.is_system() OR webhook_id IN (SELECT w.id FROM integrations.webhooks w));
--> statement-breakpoint

-- Every activity event (and each further save counted into one) becomes an
-- outbox event for the webhooks queue, in the same transaction (ADR-0006).
CREATE FUNCTION activity.events_outbox() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.count = OLD.count THEN
    RETURN NULL;
  END IF;
  INSERT INTO events.outbox (type, payload, actor_id)
  VALUES ('activity.recorded@v1', jsonb_build_object('activityId', NEW.id, 'count', NEW.count), NEW.actor_id);
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER events_outbox AFTER INSERT OR UPDATE ON activity.events
FOR EACH ROW EXECUTE FUNCTION activity.events_outbox();
