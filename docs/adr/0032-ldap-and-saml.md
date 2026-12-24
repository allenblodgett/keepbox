# ADR-0032: LDAP and Active Directory built in; SAML through a broker

- **Status:** Accepted
- **Date:** 2026-11-20
- **Planner:** CLOUD-2, CLOUD-16 (evaluation and proof of concept)

## Context

Many organisations keep people in an LDAP directory or Active Directory. Others federate with SAML (AD FS, Shibboleth, older Okta or Entra set-ups). The direction for Keepbox (2026-11-19):

- accounts created at first sign-in;
- existing local accounts can be connected;
- directory groups map onto Keepbox groups.

CLOUD-16 asked for a specification, a working proof of concept, and the risks.

## Decision

### LDAP and Active Directory: built in

- **Sign-in with directory passwords.**
  - A read-only service account finds exactly one person by sign-in name (`uid`, `sAMAccountName`) or email. Values are escaped per RFC 4515.
  - Keepbox then binds as that person with the password typed. The directory checks it; **Keepbox never stores directory passwords**.
  - Empty passwords are refused before anything is sent: on many servers they'd be an "unauthenticated bind" that succeeds.
  - Active Directory's disabled flag (`userAccountControl`) is respected.
  - Keepbox's own two-step verification still applies, since Keepbox checked the password.
- **Encryption.** `ldaps://` or StartTLS are required, optionally with a private CA. Plain `ldap://` is accepted only when Keepbox itself runs on http (development).
- **Accounts.**
  - Created at first sign-in when allowed.
  - Someone with an existing account connects it themselves under Security → Connected accounts, using the directory password (proof of both). Linking by email is opt-in.
  - Identities are keyed by a stable ID: `entryUUID`, or `objectGUID` decoded to a UUID. Renames and moves don't break them.
- **Sync** (worker, every 5 minutes checks which directories are due):
  - names and emails follow the directory;
  - groups, **including groups inside groups**, at any depth up to 16, with loops harmless;
  - the admin group grants administrator rights; only rights and memberships the directory granted are removed.
  - People who leave or are disabled are **disabled** in Keepbox, not deleted, and re-enabled if they come back.
  - **Safety brake:** if more than half of the connected people (and more than two) vanish at once, which is typical of an outage, a wrong base DN or a broken filter, nothing is disabled and the sync reports an error on the admin page.
  - Groups are also refreshed at each sign-in.
- **Package.** `@keepbox/directory` (ldapts 9.2.0, MIT, one tiny dependency) is shared by the API (sign-in, test, sync now) and the worker (scheduled sync).

### SAML: through an identity broker, not in Keepbox

Keepbox has no SAML code. SAML providers connect through a broker that speaks OpenID Connect to Keepbox: Keycloak (tested), Authentik or Zitadel.

- **Proof of concept** (`dev/keycloak`): realm `corp-saml` stands in for a company's SAML identity provider.
  - Realm `cloud` trusts it with assertion-signature checks against its metadata, and maps email, given name and family name.
  - People then reach Keepbox over the existing OIDC sign-in (ADR-0031). A browser test signs in end to end.

## Risks and how they're handled

| Risk                                                             | Handling                                                                                                                                                                                                                                                                                   |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| LDAP filter injection                                            | Values escaped (RFC 4515), attributes validated, admin filters must be one parenthesised expression. A test shows `dan*` can't match Dana; removing the escaping makes it fail.                                                                                                            |
| Anonymous bind with an empty password                            | Refused before contacting the directory (tested).                                                                                                                                                                                                                                          |
| Passwords sent in the clear                                      | ldaps/StartTLS required outside development.                                                                                                                                                                                                                                               |
| Service-account credentials                                      | Sealed with the installation secret, never returned. A read-only account is recommended in the UI.                                                                                                                                                                                         |
| Mass deprovisioning after an outage or misconfiguration          | Safety brake (tested). Accounts are only disabled, never deleted, and come back with their entry.                                                                                                                                                                                          |
| Directory unreachable                                            | Sign-in falls back to other directories and to local passwords. Sync errors are recorded and shown.                                                                                                                                                                                        |
| Account takeover through matching emails                         | Linking by email is off by default. People prove both sides to connect.                                                                                                                                                                                                                    |
| Nested-group loops, very deep trees                              | Breadth-first walk with a visited set, capped at depth 16 (unit-tested with a loop).                                                                                                                                                                                                       |
| SAML XML-signature flaws (signature wrapping, comment injection) | No SAML in Keepbox. The broker validates signatures; keep it updated.                                                                                                                                                                                                                       |
| Active Directory specifics                                       | `objectGUID` decoding and the disabled flag are implemented and unit-tested. They are **not yet tested against a real AD**; validate with a test domain before relying on them. Nested groups use `member` walking, which works with AD (the AD-only "in chain" matching rule isn't used). |
| Large directories                                                | People and groups are read in pages of 500. Sync time grows with directory size; the interval is configurable (5 minutes to a week).                                                                                                                                                       |

## Consequences

- Installations with LDAP or AD need nothing extra. SAML installations run a broker, which many already have, and get its MFA, account linking and session features too.
- Directory people can't change their password in Keepbox; they change it in the directory.
- Back-channel logout and directory password policies (expiry warnings) aren't implemented.
