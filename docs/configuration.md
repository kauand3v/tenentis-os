# Configuration reference

All runtime configuration comes from environment variables. There are no
defaults for secrets. The only config file, `assurance.config.json`, is for the
assurance tools and holds no secrets. `pnpm env:init` writes a local `.env` (mode 600)
from `.env.example` with random URL-safe values; it refuses to overwrite an
existing file without `--force` and refuses to run with `NODE_ENV=production`.

Load it into a shell with `set -a; . ./.env; set +a`. Docker Compose reads
`.env` from the project directory by itself; variables exported in the shell
take precedence.

## Principle: one process, one role

| Process | Gets | Must not get |
|---|---|---|
| `pnpm db:bootstrap` | `TENENTIS_BOOTSTRAP_DATABASE_URL` (superuser) and the role passwords | anything else |
| `pnpm db:migrate` | `TENENTIS_MIGRATOR_DATABASE_URL` | all other URLs |
| API / `pnpm dev:serve` | `TENENTIS_APP_DATABASE_URL`, `TENENTIS_AUTHZ_DATABASE_URL`, and `TENENTIS_DEV_TOKENS` or `TENENTIS_AUTH=oidc` with `TENENTIS_OIDC_*` | migrator, admin, worker, eraser, superuser URLs |
| `pnpm worker` | worker, app and authz URLs, signing keys | every other URL |
| `pnpm tenant` | `TENENTIS_ADMIN_DATABASE_URL`; only for `erase` `TENENTIS_ERASER_DATABASE_URL` | superuser URL |
| `pnpm dev:seed`, provisioning | `TENENTIS_ADMIN_DATABASE_URL` | superuser URL |

The API needs a runtime mode before anything else: see
[Runtime mode](#runtime-mode-and-production-requirements).

At startup, `assertPoolRole` checks that each pool connects as its expected
role and that the role has no elevated attributes. A wrong URL stops the
process.

## Runtime mode and production requirements

`NODE_ENV` must be exactly `production`, `development` or `test`. **Unset or
empty means production**, and any other value is refused. `src/config/runtime-mode.ts`
is the only place that reads it. `.env.example` sets `development`.

In production `src/cli/serve.ts` exits with code 1, before it opens a database
connection or a port, unless all of this holds. It lists every problem at once
and names variables, never values.

| Requirement | Setting |
|---|---|
| Provider authentication only | `TENENTIS_AUTH=oidc`; `TENENTIS_DEV_TOKENS` and `TENENTIS_DEV_ALLOW_NON_LOOPBACK` not set |
| A hosted issuer | `TENENTIS_OIDC_ISSUER`: https, not this machine, no credentials, query or fragment. `TENENTIS_OIDC_JWKS_URI`, if set: https, not this machine, no credentials |
| An audience | `TENENTIS_OIDC_AUDIENCE` |
| Verified database TLS | `sslmode=verify-full`, exactly once, in the app and authz URLs. Every other mode is refused, also `require` and `verify-ca` |
| No global bypass | `NODE_TLS_REJECT_UNAUTHORIZED` not set |

A private certificate authority goes in the URL (`&sslrootcert=/path/ca.pem`) or
in `NODE_EXTRA_CA_CERTS`. Then, still before it listens, the server fetches the
provider's discovery document (unless the keys URL is set), checks both database
roles, and asks PostgreSQL whether each session is encrypted. That last check
catches a pooler that forwards in plain text over a network. A pooler on the
database machine itself (Unix socket or loopback) is accepted.

`db:migrate` and `db:bootstrap` apply the database rows of the table to their own URL.
Outside production the server needs none of this, but it listens on this machine
only, unless `TENENTIS_DEV_ALLOW_NON_LOOPBACK=1`.

An application that embeds the library instead of running `serve.ts` must call
`assertSecureServerConfig()` and `assertEncryptedSession()` itself.

## Variables

### Docker Compose

| Variable | Default | Purpose |
|---|---|---|
| `TENENTIS_PG_SUPERUSER_PASSWORD` | required | superuser password of `postgres` and `postgres-test`; also PgBouncer's `auth_user` password |
| `TENENTIS_PG_PORT` | 54329 | host port of the development server |
| `TENENTIS_PG_TEST_PORT` | 54330 | host port of the throwaway test server |
| `TENENTIS_PGBOUNCER_PORT` | 64329 | host port of PgBouncer in front of the development server (`pgbouncer-test` is fixed at 64330) |
| `TENENTIS_API_PORT` | 3000 | host port of the reference API |
| `TENENTIS_API_DB_HOST`, `TENENTIS_API_DB_PORT` | `postgres`, 5432 | where the `api` container connects; set `pgbouncer` and 6432 to use PgBouncer |
| `TENENTIS_EXTRA_CA_FILE` | `./docker/no-extra-ca.pem` (empty) | CA bundle for the image build behind a TLS-intercepting proxy; must be inside the project directory, e.g. `./docker/extra-ca.local.pem` (git-ignored) |

### Database roles and connections

| Variable | Used by | Notes |
|---|---|---|
| `TENENTIS_BOOTSTRAP_DATABASE_URL` | `db:bootstrap` | privileged URL to the target database, which must already exist (compose creates `tenentis_dev`) |
| `TENENTIS_MIGRATOR_PASSWORD`, `TENENTIS_APP_PASSWORD`, `TENENTIS_AUTHZ_PASSWORD`, `TENENTIS_ADMIN_PASSWORD` | `db:bootstrap` | at least 16 characters; bootstrap sets the roles' passwords to these values on every run |
| `TENENTIS_MIGRATOR_DATABASE_URL` | `db:migrate` | `tenentis_migrator` |
| `TENENTIS_APP_DATABASE_URL` | API, demo | `tenentis_app` |
| `TENENTIS_AUTHZ_DATABASE_URL` | API, demo | `tenentis_authz` |
| `TENENTIS_ADMIN_DATABASE_URL` | `dev:seed`, demo | `tenentis_admin` |

Keep passwords URL-safe (letters, digits, `-`, `_`) because they are embedded
in `postgres://` URLs.

### API server

| Variable | Default | Purpose |
|---|---|---|
| `NODE_ENV` | unset = `production` | `production`, `development` or `test`; see above |
| `TENENTIS_AUTH` | `static` outside production | `static` (development tokens) or `oidc`; production requires `oidc` |
| `TENENTIS_OIDC_ISSUER` | required for `oidc` | exact issuer, https |
| `TENENTIS_OIDC_AUDIENCE` | required for `oidc` | `aud` value of this API |
| `TENENTIS_OIDC_JWKS_URI` | from discovery | signing keys URL |
| `TENENTIS_OIDC_ALGORITHMS` | `RS256,ES256` | accepted asymmetric algorithms |
| `TENENTIS_OIDC_TOKEN_TYPE` | any | required `typ` header, e.g. `at+jwt` |
| `TENENTIS_DEV_TOKENS` | required for `static` | comma-separated `token:issuer:subject`; tokens at least 24 characters |
| `PORT` | 3000 | listen port |
| `HOST` | 127.0.0.1 | listen address (the container uses 0.0.0.0) |
| `TENENTIS_DEV_ALLOW_NON_LOOPBACK` | unset | `1` lets a development server listen on other addresses. Only where something else limits access; Compose sets it because it publishes the port on 127.0.0.1 |

| `TENENTIS_MEMBERS_DATABASE_URL` | unset | `tenentis_members`; turns on member management and invitations |
| `TENENTIS_JOB_SIGNING_KEYS` | unset | turns on background jobs; one or more keys of at least 32 characters, newest first |
| `TENENTIS_OPS_PORT`, `TENENTIS_OPS_HOST` | unset, 127.0.0.1 | separate port with `/metrics`, `/livez`, `/readyz`. Never expose it publicly |
| `TENENTIS_LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` |
| `TENENTIS_MAX_CONNECTIONS`, `TENENTIS_MAX_IN_FLIGHT` | 1000, 200 | open sockets; requests handled at once, above it `503` |
| `TENENTIS_REQUEST_TIMEOUT_SECONDS` | 30 | time to receive a request |
| `TENENTIS_SHUTDOWN_DELAY_SECONDS`, `TENENTIS_SHUTDOWN_DEADLINE_SECONDS` | 0, 25 | not ready before closing; limit for running requests |
| `TENENTIS_TRUSTED_PROXY_HOPS` | 0 | proxies of yours in front ([rate limiting](v020/RATE_LIMITING.md)) |
| `TENENTIS_RATE_LIMIT_ADDRESS`, `_SIGN_IN`, `_SUBJECT`, `_TENANT`, `_SENSITIVE` | see the linked page | `600/60s burst 100` or `off` |
| `TENENTIS_APP_POOL_SIZE`, `TENENTIS_AUTHZ_POOL_SIZE`, `TENENTIS_MEMBERS_POOL_SIZE` | 10, 5, 2 | connections per process |

### Job worker and operator commands

| Variable | Used by | Purpose |
|---|---|---|
| `TENENTIS_WORKER_DATABASE_URL` | `pnpm worker` | `tenentis_worker`; also needs the app and authz URLs and the signing keys |
| `TENENTIS_WORKER_CONCURRENCY`, `TENENTIS_WORKER_LEASE_SECONDS` | `pnpm worker` | 4 and 300 |
| `TENENTIS_ERASER_DATABASE_URL` | `pnpm tenant erase` | `tenentis_eraser` |
| `TENENTIS_OPERATOR` | `pnpm tenant` | name in the audit trail when `--actor` is not given |
| `TENENTIS_MEMBERS_PASSWORD`, `TENENTIS_WORKER_PASSWORD`, `TENENTIS_ERASER_PASSWORD` | `db:bootstrap` | optional; without one that role cannot log in |
| `TENENTIS_BENCH_DATABASE_ADMIN_URL`, `TENENTIS_BENCH_POOLER_URL` | `pnpm bench` | throwaway server on this machine |

### Secrets from files

For every `TENENTIS_..._DATABASE_URL`, `TENENTIS_..._PASSWORD` and
`TENENTIS_JOB_SIGNING_KEYS`, the variable with `_FILE` at the end names a file that
holds the value. Prefer it in containers, where `docker inspect` shows environment
variables. Setting both is an error.

### Tests and demo

| Variable | Purpose |
|---|---|
| `TENENTIS_TEST_DATABASE_ADMIN_URL` | privileged URL on a disposable server; the gate creates and drops its own database |
| `TENENTIS_TEST_POOLER_URL` | optional `postgres://host:port` of a pooler in front of the same server; runtime roles connect through it |
| `TENENTIS_TEST_ALLOW_REMOTE_DB` | `1` allows a non-local test server |
| `TENENTIS_DEMO_DATABASE_ADMIN_URL` | privileged URL for `pnpm demo:isolation` disposable mode |

### Isolation assurance

| Variable | Purpose |
|---|---|
| `TENENTIS_ASSURANCE_ADMIN_URL` | superuser URL of a local throwaway server, for `pnpm assurance gate` |
| `TENENTIS_ASSURANCE_POOLER_URL` | optional pooler in front of that server; adds the pooled scenarios |
| `TENENTIS_ASSURANCE_DATABASE_URL` | existing database for `analyze` and `snapshot`; reads catalogs only |
| `TENENTIS_ASSURANCE_RUNTIME_URL`, `TENENTIS_ASSURANCE_OWNER_URL` | local database with synthetic data, for `attack` |

What is checked is declared in `assurance.config.json` ([assurance.md](assurance.md)).

## Server-side settings applied by bootstrap

Bootstrap sets `statement_timeout = 30s` and
`idle_in_transaction_session_timeout = 30s` as per-database role defaults for
`tenentis_app`, `tenentis_authz` and `tenentis_admin` (not the migrator), and
every tenant transaction also sets both values transaction-locally. They are
not passed as client startup parameters, which PgBouncer would reject.
