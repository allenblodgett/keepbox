CREATE TABLE "files"."extract_jobs" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"user_id" uuid NOT NULL,
	"space_id" uuid NOT NULL,
	"node_id" uuid NOT NULL,
	"version_id" uuid NOT NULL,
	"archive_name" text NOT NULL,
	"target_id" uuid,
	"status" text DEFAULT 'queued' NOT NULL,
	"cancel_requested" integer DEFAULT 0 NOT NULL,
	"total_entries" integer,
	"done_entries" integer DEFAULT 0 NOT NULL,
	"total_bytes" bigint,
	"done_bytes" bigint DEFAULT 0 NOT NULL,
	"skipped" integer DEFAULT 0 NOT NULL,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "files"."extract_jobs" ADD CONSTRAINT "extract_jobs_space_id_spaces_id_fk" FOREIGN KEY ("space_id") REFERENCES "authz"."spaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "extract_jobs_user_idx" ON "files"."extract_jobs" USING btree ("user_id","created_at");--> statement-breakpoint
-- Each person sees and cancels their own extractions; the worker updates them.
ALTER TABLE files.extract_jobs ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE files.extract_jobs FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY extract_jobs_own ON files.extract_jobs FOR ALL
USING (authz.is_system() OR user_id = authz.current_principal())
WITH CHECK (authz.is_system() OR user_id = authz.current_principal());
