-- The application role must NOT be a superuser: superusers bypass row-level
-- security, which enforces per-user access boundaries (ADR-0013).
-- CREATEDB is only needed so the test suite can create throwaway databases.
CREATE ROLE cloud LOGIN PASSWORD 'cloud' CREATEDB;
CREATE DATABASE cloud OWNER cloud;
