-- The product was renamed from Nuvola to Keepbox. An installation still called
-- by the old default name takes the new one; a name an administrator chose stays.
UPDATE "admin"."instance" SET "name" = 'Keepbox' WHERE "name" = 'Nuvola';
