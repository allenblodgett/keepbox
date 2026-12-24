-- The installation's settings row (faces, OAuth registration, default storage pool)
-- used to be created only when something first asked for the installation's name,
-- so on a fresh install those settings were written to no row at all. Make sure it
-- exists; the API also creates it at start-up with INSTANCE_NAME.
INSERT INTO "admin"."instance" ("name") VALUES ('Nuvola') ON CONFLICT ("singleton") DO NOTHING;
