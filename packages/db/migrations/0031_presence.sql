CREATE SCHEMA "presence";
--> statement-breakpoint
CREATE UNLOGGED TABLE "presence"."connections" (
	"connection_id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"topic" text,
	"idle" boolean DEFAULT false NOT NULL,
	"seen_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "presence"."statuses" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"availability" text DEFAULT 'auto' NOT NULL,
	"message" text,
	"clear_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "statuses_availability_valid" CHECK ("presence"."statuses"."availability" in ('auto', 'away', 'dnd', 'invisible')),
	CONSTRAINT "statuses_message_length" CHECK ("presence"."statuses"."message" is null or length("presence"."statuses"."message") <= 100)
);
--> statement-breakpoint
ALTER TABLE "presence"."connections" ADD CONSTRAINT "connections_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "identity"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "presence"."statuses" ADD CONSTRAINT "statuses_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "identity"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "presence_connections_topic_idx" ON "presence"."connections" USING btree ("topic");--> statement-breakpoint
CREATE INDEX "presence_connections_user_idx" ON "presence"."connections" USING btree ("user_id");--> statement-breakpoint

-- Connections are live state kept by the API (system context only). Statuses
-- are visible to everyone signed in, as in a team chat; each person sets
-- their own.
ALTER TABLE presence.connections ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE presence.connections FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY connections_system ON presence.connections FOR ALL
USING (authz.is_system()) WITH CHECK (authz.is_system());
--> statement-breakpoint
ALTER TABLE presence.statuses ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE presence.statuses FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY statuses_select ON presence.statuses FOR SELECT
USING (authz.is_system() OR authz.current_principal() IS NOT NULL);
--> statement-breakpoint
CREATE POLICY statuses_write ON presence.statuses FOR ALL
USING (authz.is_system() OR user_id = authz.current_principal())
WITH CHECK (authz.is_system() OR user_id = authz.current_principal());
--> statement-breakpoint

-- Realtime (ADR-0026): "presence>" + a view's topic tells the people
-- following that view to refresh who else is there. Heartbeats alone
-- (seen_at) announce nothing.
CREATE FUNCTION presence.connections_realtime() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.topic IS NOT DISTINCT FROM OLD.topic AND NEW.idle = OLD.idle THEN
    RETURN NULL;
  END IF;
  IF TG_OP <> 'INSERT' AND OLD.topic IS NOT NULL THEN
    PERFORM events.realtime('presence>' || OLD.topic);
  END IF;
  IF TG_OP <> 'DELETE' AND NEW.topic IS NOT NULL THEN
    PERFORM events.realtime('presence>' || NEW.topic);
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER connections_realtime AFTER INSERT OR UPDATE OR DELETE ON presence.connections
FOR EACH ROW EXECUTE FUNCTION presence.connections_realtime();
--> statement-breakpoint
-- A changed status shows in every view the person is in. Runs elevated: only
-- the system may read connections.
CREATE FUNCTION presence.statuses_realtime() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  prev text := current_setting('app.system', true);
  t text;
BEGIN
  PERFORM set_config('app.system', 'on', true);
  FOR t IN SELECT DISTINCT c.topic FROM presence.connections c
           WHERE c.user_id = NEW.user_id AND c.topic IS NOT NULL LOOP
    PERFORM events.realtime('presence>' || t);
  END LOOP;
  PERFORM set_config('app.system', coalesce(prev, ''), true);
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER statuses_realtime AFTER INSERT OR UPDATE ON presence.statuses
FOR EACH ROW EXECUTE FUNCTION presence.statuses_realtime();
