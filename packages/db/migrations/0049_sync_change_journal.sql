CREATE TABLE "files"."changes" (
	"seq" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "files"."changes_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"xid" bigint NOT NULL,
	"space_id" uuid NOT NULL,
	"node_id" uuid NOT NULL,
	"path" uuid[] NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "files"."changes_horizon" (
	"id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
	"xid" bigint NOT NULL
);
--> statement-breakpoint
CREATE INDEX "changes_space_order_idx" ON "files"."changes" USING btree ("space_id","xid","seq");--> statement-breakpoint
CREATE INDEX "changes_at_idx" ON "files"."changes" USING btree ("at");--> statement-breakpoint
-- ADR-0042: the sync change journal. System-only: clients read it through the
-- API, which authorizes the space or folder and then loads nodes under RLS.
ALTER TABLE files.changes ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE files.changes FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY changes_system_only ON files.changes FOR ALL
  USING (authz.is_system()) WITH CHECK (authz.is_system());
--> statement-breakpoint
-- Nothing has been pruned yet: every cursor is good.
INSERT INTO files.changes_horizon (id, xid) VALUES (1, 0);
--> statement-breakpoint
ALTER TABLE files.changes_horizon ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE files.changes_horizon FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY changes_horizon_system_only ON files.changes_horizon FOR ALL
  USING (authz.is_system()) WITH CHECK (authz.is_system());
--> statement-breakpoint
-- Writes journal rows as the system, whoever made the change (and restores the
-- caller's setting afterwards).
CREATE FUNCTION files.changes_append(rows_space uuid[], rows_node uuid[], rows_path text[]) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  prev text := current_setting('app.system', true);
  x bigint := pg_current_xact_id()::text::bigint;
BEGIN
  IF rows_node IS NULL OR cardinality(rows_node) = 0 THEN
    RETURN;
  END IF;
  PERFORM set_config('app.system', 'on', true);
  INSERT INTO files.changes (xid, space_id, node_id, path)
  SELECT x, s, n, p::uuid[]
  FROM unnest(rows_space, rows_node, rows_path) AS r(s, n, p);
  PERFORM set_config('app.system', coalesce(prev, ''), true);
END
$$;
--> statement-breakpoint
CREATE FUNCTION files.nodes_journal() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  sp uuid[];
  nd uuid[];
  pt text[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT array_agg(space_id), array_agg(id), array_agg(path::text) INTO sp, nd, pt FROM n;
  ELSIF TG_OP = 'DELETE' THEN
    SELECT array_agg(space_id), array_agg(id), array_agg(path::text) INTO sp, nd, pt FROM o;
  ELSE
    -- Only what a sync client can see: name, place, content, trash. A move also
    -- records the old place, so feeds for the folder it left hear about it.
    SELECT array_agg(c.space_id), array_agg(c.id), array_agg(c.path) INTO sp, nd, pt
    FROM (
      SELECT nn.space_id, nn.id, nn.path::text AS path
      FROM n nn JOIN o oo ON oo.id = nn.id
      WHERE nn.parent_id IS DISTINCT FROM oo.parent_id
         OR nn.name <> oo.name
         OR nn.current_version_id IS DISTINCT FROM oo.current_version_id
         OR nn.trashed_at IS DISTINCT FROM oo.trashed_at
         OR nn.path <> oo.path
      UNION ALL
      SELECT oo.space_id, oo.id, oo.path::text
      FROM n nn JOIN o oo ON oo.id = nn.id
      WHERE nn.path <> oo.path
    ) c;
  END IF;
  PERFORM files.changes_append(sp, nd, pt);
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER nodes_journal_insert AFTER INSERT ON files.nodes
REFERENCING NEW TABLE AS n FOR EACH STATEMENT EXECUTE FUNCTION files.nodes_journal();
--> statement-breakpoint
CREATE TRIGGER nodes_journal_update AFTER UPDATE ON files.nodes
REFERENCING OLD TABLE AS o NEW TABLE AS n FOR EACH STATEMENT EXECUTE FUNCTION files.nodes_journal();
--> statement-breakpoint
CREATE TRIGGER nodes_journal_delete AFTER DELETE ON files.nodes
REFERENCING OLD TABLE AS o FOR EACH STATEMENT EXECUTE FUNCTION files.nodes_journal();
