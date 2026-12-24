-- Upload sessions belong to the user who started them. Nobody else (other
-- than system maintenance) can see, resume or complete them.
ALTER TABLE files.upload_sessions ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE files.upload_sessions FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY upload_sessions_owner ON files.upload_sessions FOR ALL
  USING (authz.is_system() OR user_id = authz.current_principal())
  WITH CHECK (authz.is_system() OR user_id = authz.current_principal());
--> statement-breakpoint
ALTER TABLE files.upload_parts ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE files.upload_parts FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
-- Filtered through the sessions policy.
CREATE POLICY upload_parts_owner ON files.upload_parts FOR ALL
  USING (EXISTS (SELECT 1 FROM files.upload_sessions s WHERE s.id = session_id))
  WITH CHECK (EXISTS (SELECT 1 FROM files.upload_sessions s WHERE s.id = session_id));
