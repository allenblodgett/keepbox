-- Public links and the audit log are system-only: users reach them through
-- the sharing service, which authorizes first (ADR-0018).
ALTER TABLE sharing.links ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE sharing.links FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY links_system_only ON sharing.links FOR ALL
  USING (authz.is_system()) WITH CHECK (authz.is_system());
--> statement-breakpoint
ALTER TABLE audit.events ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE audit.events FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
-- Append-only even for system code: rows can be added and read, never changed.
CREATE POLICY audit_insert ON audit.events FOR INSERT WITH CHECK (authz.is_system());
--> statement-breakpoint
CREATE POLICY audit_select ON audit.events FOR SELECT USING (authz.is_system());
