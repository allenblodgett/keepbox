# Development identity provider (CLOUD-15)

A Keycloak realm for trying single sign-on locally and for the SSO tests.
**Test data only**: the client secret and the users' password
(`sso-test-password`) are public fixtures and must never be used anywhere
real.

- Realm `cloud`, client `cloud` (secret `dev-only-cloud-client-secret`),
  issuer `http://localhost:8080/realms/cloud`.
- Users: `sam@sso.test` (Design), `ada@sso.test` (cloud-admins,
  Engineering), `kim@sso.test` (Design, used for account linking),
  `una@sso.test` (email not verified), `lee@elsewhere.test` (other domain).
- A `groups` claim lists group names.
- **SAML brokering (CLOUD-16):** the realm `corp-saml` plays a company's SAML
  identity provider (user `sara@saml.test`, same password). The `cloud`
  realm trusts it as the provider “Corp SAML” (signatures checked against
  its metadata) and passes people on to Keepbox over OpenID Connect, so Keepbox
  itself never handles SAML. On Keycloak's sign-in page, choose “Corp SAML”.

Start it with `docker compose -f docker-compose.dev.yml --profile sso up -d keycloak`,
then add the provider under Administration → Sign-in.
