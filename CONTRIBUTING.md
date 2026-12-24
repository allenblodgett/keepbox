# Contributing to Keepbox

Thanks for helping build Keepbox. The project is licensed under
[AGPL-3.0-or-later](LICENSE), and contributions are accepted under the same
license.

## Developer Certificate of Origin

We use the [Developer Certificate of Origin 1.1](https://developercertificate.org/)
instead of a CLA. By signing off a commit, you certify that you wrote the
change, or otherwise have the right to submit it under the project's license.

Sign off every commit with `-s`:

```sh
git commit -s -m "Describe the change"
```

This adds a trailer such as `Signed-off-by: Your Name <you@example.com>`.

## Before opening a pull request

- Run `pnpm check` (lint, typecheck, tests and formatting), and make sure it passes.
- If you change a recorded architectural decision, add a superseding ADR in
  `docs/adr/` ([ADR-0001](docs/adr/0001-record-architecture-decisions.md)).
- If you change the database schema, run `pnpm db:generate` and commit the
  generated migration.
- Any new dependency must be license-compatible with AGPL-3.0
  ([ADR-0012](docs/adr/0012-open-source-license.md)).

See the [README](README.md) for setup.
