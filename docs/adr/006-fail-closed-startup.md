# ADR 006: The server fails closed at startup

Status: accepted

## Context

Production was opt-in. An unset `NODE_ENV` counted as development,
`TENENTIS_AUTH` defaulted to `static`, the image set `NODE_ENV=development`,
`HOST` was unrestricted, and nothing looked at TLS in the database URLs. One
forgotten variable gave a public server with development tokens and a plain
database connection.

## Decision

- **Unset `NODE_ENV` means production.** Only `production`, `development` and
  `test` are accepted. One function decides (`src/config/runtime-mode.ts`).
- **A gate before any connection** (`src/config/startup-gate.ts`). It lists all
  problems together. Messages name variables and never contain values.
- **Only `sslmode=verify-full`, once.** `pg` 8 treats `require` and `verify-ca`
  the same way today, but warns that version 9 will weaken them. The gate also
  reads the settings the driver derived from the URL, so that another parameter
  cannot undo the mode.
- **PostgreSQL is asked too.** The URL covers the first hop. `pg_stat_ssl` shows
  whether the server's side is encrypted when a pooler is in between.
- **Development listens on loopback.** Another address needs an explicit
  variable that production refuses.
- **Encryption at rest is documented, not checked.** Neither the application nor
  PostgreSQL can see it.

## Consequences

- An existing local `.env` needs `NODE_ENV=development`.
- The gate trusts `NODE_ENV`: `development` on a deployed server turns it off.
- The provider and the database must be reachable at startup, so a restart
  during an outage fails and needs a supervisor that tries again.
- No new dependency. The tests use the `openssl` command to create certificates.

## Alternatives not adopted

| Alternative | Reason |
|---|---|
| A separate `TENENTIS_ENV` variable | two sources that can disagree |
| Setting TLS options in code over any URL | hides a wrong URL, and other tools use the same URL without the fix |
| A switch to skip the gate | it would become the new unsafe default |
