# Development directory (CLOUD-16)

An OpenLDAP directory for trying directory sign-in and sync locally, and for
the LDAP tests. **Test data only**: every password here is public.

- `ldap://localhost:1389`, base `dc=cloud,dc=test`
- Admin (for tests that change the directory): `cn=admin,dc=cloud,dc=test`,
  password `admin-test-password`
- Service account for Keepbox: `uid=reader,ou=people,dc=cloud,dc=test`,
  password `reader-test-password` (read-only by default ACLs)
- People (`ou=people`): `dana` (dana@ldap.test) and `eli` (eli@ldap.test),
  password `ldap-test-password`
- Groups (`ou=groups`, groupOfNames): `engineering` contains dana and the
  group `backend` (eli), so eli is in engineering through nesting;
  `cloud-admins` contains dana.

Start it with `docker compose -f docker-compose.dev.yml --profile ldap up -d openldap`,
then add it under Administration → Sign-in → Directories.
