CREATE TABLE "admin"."office" (
	"singleton" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"server_url" text NOT NULL,
	"wopi_url" text,
	"discovery" jsonb,
	"last_check_at" timestamp with time zone,
	"last_check_ok" boolean,
	"last_check_error" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "office_singleton" CHECK ("admin"."office"."singleton" = true)
);
--> statement-breakpoint
CREATE TABLE "files"."wopi_locks" (
	"node_id" uuid PRIMARY KEY NOT NULL,
	"lock" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "files"."wopi_locks" ADD CONSTRAINT "wopi_locks_node_id_nodes_id_fk" FOREIGN KEY ("node_id") REFERENCES "files"."nodes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE admin.office ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE admin.office FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY office_system ON admin.office FOR ALL USING (authz.is_system()) WITH CHECK (authz.is_system());
--> statement-breakpoint
ALTER TABLE files.wopi_locks ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE files.wopi_locks FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY wopi_locks_system ON files.wopi_locks FOR ALL USING (authz.is_system()) WITH CHECK (authz.is_system());
