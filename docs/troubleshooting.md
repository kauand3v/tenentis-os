# Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `required variable TENENTIS_... is missing a value` from `docker compose` | No `.env`. Compose validates every service, even ones in inactive profiles | `pnpm env:init`, then `set -a; . ./.env; set +a` |
| `.env already exists` from `pnpm env:init` | It never overwrites | keep it, or `pnpm env:init --force` (new passwords: re-run `pnpm db:bootstrap`, or `docker compose down -v` for a fresh dev database) |
| `TENENTIS_TEST_DATABASE_ADMIN_URL is required` | Gate run without a server | `docker compose up -d --wait postgres-test` and load `.env` |
| `refusing to run security tests against non-local host` / `refusing to create a disposable database on non-local host` | Gate or demo pointed at a remote server | intentional; use a local throwaway server, or `TENENTIS_TEST_ALLOW_REMOTE_DB=1` for the gate if the remote server really is disposable |
| `pool "app" must connect as tenentis_app, got ...` | A role URL uses the wrong user | each `TENENTIS_*_DATABASE_URL` must use its own role |
| `password authentication failed for user "tenentis_app"` | Role passwords were reset by a bootstrap with other values (roles are cluster-wide) | re-run `pnpm db:bootstrap` with your `.env`; run the gate against `postgres-test`, not the dev server |
| `migration NNNN_x.sql was modified after being applied` | An applied migration file changed | restore the file; put the change in a new migration |
| `... is missing from the migrations directory` | An applied migration was deleted or renamed | restore it |
| `... is numbered below the latest applied version` | A new file was numbered before an applied one | renumber it after the latest applied migration |
| `unsupported startup parameter` from PgBouncer | A client passes startup options | Tenentis pools send none; check custom pool options |
| `PostgreSQL 14 or newer is required` | Old server | use PostgreSQL 14 to 18 |
| `self-signed certificate in certificate chain` during `docker compose build` | TLS-intercepting proxy | `cp <your CA bundle> docker/extra-ca.local.pem` and `export TENENTIS_EXTRA_CA_FILE=./docker/extra-ca.local.pem` |
| `additional privileges requested: pass "--allow=fs.read=..."` | Build secret file outside the project directory | keep `TENENTIS_EXTRA_CA_FILE` inside the project (see previous row) |
| `StaticTokenVerifier must not be used in production` | `NODE_ENV=production` with the dev server | intended; set `TENENTIS_AUTH=oidc` (see `authentication.md`) |
| `TENENTIS_OIDC_... is set but TENENTIS_AUTH is not "oidc"` | OIDC settings without selecting the mode | set `TENENTIS_AUTH=oidc` or unset the variable |
| `OIDC discovery failed` or `names a different issuer` at startup | provider unreachable, or `TENENTIS_OIDC_ISSUER` differs from the published `issuer` (often a trailing slash) | copy `issuer` from the provider's discovery document exactly |
| API returns 401 for a token from your provider | wrong `aud`, `iss`, `alg` or `typ`, expired, or an opaque or ID token | decode the token locally and compare it with `authentication.md` |
| API returns 403 for a tenant you expect to access | No active membership, inactive tenant or subject, or the role lacks the permission | check memberships; the response is deliberately uniform, the reason is only in server logs |
| `port is already allocated` | Another service on 54329, 54330, 64329, 64330 or 3000 | change the `TENENTIS_*_PORT` variables (64330 is fixed in compose) |

## Useful commands

```bash
docker compose --profile app --profile pgbouncer ps
docker compose --profile app --profile pgbouncer logs api setup pgbouncer
psql "$TENENTIS_MIGRATOR_DATABASE_URL" -c 'TABLE tenentis.schema_migrations'
docker compose --profile app --profile pgbouncer down -v      # delete everything, including the dev volume
```
