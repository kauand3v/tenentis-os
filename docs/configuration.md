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
| `pnpm db:bootstrap` | `TENENTIS_BOOTSTRAP_DATABASE_URL` (superuser) and the four role passwords | anything else |
| `pnpm db:migrate` | `TENENTIS_MIGRATOR_DATABASE_URL` | app, authz, admin, superuser URLs |
| API / `pnpm dev:serve` | `TENENTIS_APP_DATABASE_URL`, `TENENTIS_AUTHZ_DATABASE_URL`, and `TENENTIS_DEV_TOKENS` or `TENENTIS_AUTH=oidc` with `TENENTIS_OIDC_*` | migrator, admin, superuser URLs |
| `pnpm dev:seed`, provisioning | `TENENTIS_ADMIN_DATABASE_URL` | superuser URL |

At startup, `assertPoolRole` checks that each pool connects as its expected
role and that the role has no elevated attributes. A wrong URL stops the
process.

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
| `TENENTIS_AUTH` | `static` | `static` (development tokens) or `oidc` |
| `TENENTIS_OIDC_ISSUER` | required for `oidc` | exact issuer, https |
| `TENENTIS_OIDC_AUDIENCE` | required for `oidc` | `aud` value of this API |
| `TENENTIS_OIDC_JWKS_URI` | from discovery | signing keys URL |
| `TENENTIS_OIDC_ALGORITHMS` | `RS256,ES256` | accepted asymmetric algorithms |
| `TENENTIS_OIDC_TOKEN_TYPE` | any | required `typ` header, e.g. `at+jwt` |
| `TENENTIS_DEV_TOKENS` | required for `static` | comma-separated `token:issuer:subject`; tokens at least 24 characters |
| `PORT` | 3000 | listen port |
| `HOST` | 127.0.0.1 | listen address (the container uses 0.0.0.0) |
| `NODE_ENV` | unset | `production` makes the dev verifier and `env:init` refuse to run |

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
