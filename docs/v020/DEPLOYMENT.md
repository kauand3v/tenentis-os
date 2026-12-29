# Reference deployment (experimental)

`deploy/reference/` starts the API, the job worker, PostgreSQL and a TLS proxy on one
host. **It was started only on a development machine**, by `smoke.sh`, with throwaway
certificates and a stand-in for the identity provider. Nothing is hosted anywhere.
Use it as a starting point and checklist, not as a finished product.

```
internet -- proxy (TLS) --[edge]-- api --[outbound]-- identity provider
                                    |
                                 [data]-- postgres --[data]-- worker
```

## What it does

| Concern | Setting |
|---|---|
| Image | Two stages, base pinned by digest, dependencies checked against the lockfile, install scripts off, no package manager left, code owned by root, runs as `node` |
| Containers | Read-only file system, no capabilities, `no-new-privileges`, limits on memory and processes |
| Network | Only the proxy publishes a port, on `127.0.0.1` until you change it. Worker and database have no way out |
| TLS | Clients to proxy, API and worker to PostgreSQL with certificate and host name checks. PostgreSQL refuses other connections. **Proxy to API is plain HTTP** inside the `edge` network of the host |
| Secrets | Files, not environment variables. Each service gets only its own |
| Startup | Migrations finish first; API and worker start when they are ready. A missing setting stops the start |
| Shutdown | Not ready, wait for the proxy, finish running requests, close. 40 s before Docker ends it |
| Restarts | `unless-stopped` |
| Logs | JSON lines, rotated at 5 x 10 MB per container. Database logs leave out parameter values |
| Metrics | Port 9090 on the internal networks. Not reachable through the proxy |

## First start

1. Build: `docker build -f deploy/reference/Dockerfile -t tenentis-os:local .`
2. Create `deploy/reference/secrets/` (git-ignored). `smoke.sh` shows the content of every
   file. Use certificates of your own authority for the database and a public one for
   the proxy. Compose mounts the files with their permissions and the containers run as
   other users, so the files must be readable; close the directory above them.
3. Set `TENENTIS_HOSTNAME`, `TENENTIS_OIDC_ISSUER`, `TENENTIS_OIDC_AUDIENCE` and `TENENTIS_HTTPS_BIND`.
4. `docker compose up -d --wait postgres`
5. `docker compose --profile ops run --rm --no-deps ops node src/cli/bootstrap.ts`
6. `docker compose up -d --wait`
7. `docker compose --profile ops run --rm ops node src/cli/check.ts`

Remove the superuser URL and the role passwords from the host after step 5.

## What the smoke test checked

```bash
./deploy/reference/smoke.sh
```

It passed on 2026-12-29 (Docker, 4 cores): requests through TLS, refusals, a job executed by
the worker, invitations, `db:check`, user, capabilities, read-only code, no secret in container
settings or logs, published ports, closed networks, refusal of database connections without
TLS, and orderly stop of API and worker.

## What is missing

- **Backups.** Nothing here makes one. See the [runbook](OPERATIONS_RUNBOOK.md#backup).
- **High availability.** One host, one database, one of everything.
- **Your identity provider.** Only a local stand-in was used.
- **Encryption at rest.** Not checked by anything here ([deployment guidance](../deployment.md)).
- **Secret management.** Plain files on the host. Use your platform's secret manager.
- **Collection of logs and metrics, and alerts.**
- **Image scanning and signing.** Pinned digests also pin old vulnerabilities: renew them.
- **Outbound limits.** The API can reach the whole internet through `outbound`.
