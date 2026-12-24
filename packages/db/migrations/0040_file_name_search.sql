-- Custom SQL migration file, put your code below! ---- Name search (CLOUD-54): substring matches use a trigram index.
-- pg_trgm is a trusted extension (PostgreSQL 13+), so the database owner can enable it.
CREATE EXTENSION IF NOT EXISTS pg_trgm;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS nodes_name_trgm_idx ON files.nodes USING gin (lower(name) gin_trgm_ops) WHERE trashed_at IS NULL;
