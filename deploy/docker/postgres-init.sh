#!/bin/sh
# Runs once, when the postgres volume is first created.
# The application role must not be a superuser: superusers bypass row-level security (ADR-0013).
# pgvector isn't a trusted extension, so it's created here, as the superuser.
set -eu
psql -v ON_ERROR_STOP=1 -v pw="$KEEPBOX_DB_PASSWORD" --username "$POSTGRES_USER" <<'EOF'
CREATE ROLE keepbox LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD :'pw';
CREATE DATABASE keepbox OWNER keepbox;
\connect keepbox
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
EOF
