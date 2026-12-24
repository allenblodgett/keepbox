# ADR-0020: Workspace, people and email administration

- **Status:** Accepted
- **Date:** 2026-11-19
- **Planner:** CLOUD-42

## Context

The authorization engine (ADR-0015) already had team spaces, groups, roles and inheritance, but none of it could be managed from the web UI, and user administration was a single "create user" endpoint. Milestone 2 (private libraries, team spaces, sharing) needs administrators and space owners to manage all of this themselves. Invitations and password resets also need outgoing email.

## Decision

### Who manages what

| Thing                   | Who                                           | Where                                                       |
| ----------------------- | --------------------------------------------- | ----------------------------------------------------------- |
| Create a team space     | Anyone signed in                              | Sidebar **+** next to "Team spaces"                         |
| Rename, members, delete | The space's owners, and any administrator     | Space settings (gear in the space header)                   |
| Leave a space           | Any member (never the last owner)             | Space settings                                              |
| Quota and storage pool  | Administrators                                | Space settings → Limits; Admin → People for personal spaces |
| Groups                  | Administrators; group managers for membership | Admin → Groups                                              |
| People                  | Administrators                                | Admin → People                                              |
| Email delivery          | Administrators                                | Admin → Email                                               |
| Activity log            | Administrators (read-only)                    | Admin → Activity                                            |

Administrators manage any team space without being a member. Managing a space does not give an administrator access to its files: that still needs space membership or a grant, and adding themselves is an audited action like any other.

The rules live in the engine (`renameSpace`, `deleteTeamSpace`, `listSpaceMembers`, `updateGroup`, `deleteGroup`, `listGroupMembers`) and in the API, never just in the UI.

### People

- **Ways to add someone:**
  - **Invitation email:** the person gets a single-use link, valid 3 days, to choose their own password. This needs email to be set up.
  - **Temporary password:** `xxxx-xxxx-xxxx-xxxx`, about 79 bits of randomness. It is shown to the admin once, and the person must change it at first sign-in.
  - **A password the admin sets.**
- **Must-change-password** is enforced by the API. Until the person sets a new password, every route answers 403 except the session check, the password change and sign-out (`allowPendingPasswordChange`). The web app sends them to `/change-password`.
- **Disable** ends all sessions immediately and blocks sign-in. Nothing is deleted.
- **Reset password** issues a new temporary password and signs the person out everywhere.
- **Reset two-step verification** removes their authenticator and recovery codes, for a lost phone.
- **Delete** removes the account and personal space.
  - The admin must type the person's email to confirm.
  - Their space memberships and shares go too, and **their public links are turned off**.
  - Files they added to team spaces stay there.
  - It is refused while they are the only owner of a team space.
- **The last active administrator** can never be demoted, disabled or deleted. Admins can't disable or delete themselves.
- **Last sign-in** is recorded from now on.

Later, the identity layer (CLOUD-15 and CLOUD-16) adds just-in-time provisioning and linking accounts to LDAP or SSO identities, alongside these manual paths.

### Groups

- Groups have a name and a description.
- **Deleting a group** removes the access it gave: space memberships and shares. It is refused while the group is the only owner of a space.
- **Managers** can change membership without being administrators.

### Team spaces

- **Deleting a space** cascades to its files, folders, links and shares. The admin must type the space's name to confirm.
- Stored content is reclaimed by garbage collection (ADR-0016).

### Email

`admin.mailer` holds one row, with forced RLS, readable only in the system context.

- **Providers:**
  - **SMTP**, through nodemailer, with TLS, STARTTLS or none.
  - **Postmark, Resend, SendGrid and Mailgun** (US and EU), each over its HTTPS API.
  - **Microsoft 365 through Microsoft Graph** (added 2026-11-20), because Microsoft is retiring password (basic) authentication for Exchange Online SMTP.
    - The administrator registers an Entra ID app with the `Mail.Send` application permission and admin consent, and limits it to the sender mailbox with an application access policy or RBAC for Applications.
    - Keepbox stores the tenant and client IDs, and the client secret sealed like the other providers' keys.
    - It gets a token with the client credentials, reusing it until shortly before it expires, and sends with `POST /users/{sender}/sendMail` without saving to Sent Items.
    - Microsoft's refusals become plain advice: check the secret, grant `Mail.Send`, allow the mailbox.
- **Secrets:** the SMTP password or API key is sealed with the APP_SECRET-derived key (purpose `mail`, ADR-0019). It is write-only: leaving the field blank keeps the saved one.
- **Send test** works with the form's unsaved settings or the saved ones. Results with the saved settings are recorded and shown.
- **Uses:** invitations and password resets. Without email, reset requests are only logged, and the reset link itself only in development.
- **Local development** uses Mailpit (`brew install mailpit`): SMTP on 127.0.0.1:1025, and an inbox at http://localhost:8025.

### Activity

`GET /admin/audit` returns the audit log:

- **Filters:** category (sharing, people, groups, spaces, storage, email), actor, resource, and `before` for paging.
- **Names:** live names for actors, resources and the person a change was about. For things since deleted, the name recorded at the time.

The log stays append-only (ADR-0018). Every administrative change in this ADR writes an entry in the same transaction as the change.

## Consequences

- **Space self-service:** anyone can create team spaces. A per-installation "who may create spaces" policy can be added later if needed.
- **Admin oversight:** administrators can see every team space's name and members, but not its files unless they join.
- **Shared email channel:** password reset and invitation emails depend on the configured provider. Delivery failures for invitations surface to the admin; reset failures are only logged, so they never reveal whether an account exists.
