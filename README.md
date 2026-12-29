# Tenentis OS

**A tenant-isolation foundation for multi-tenant SaaS backends on PostgreSQL.**

Tenentis OS is a small TypeScript library and reference API that makes the
tenant boundary explicit and testable: verified identity, membership
authorization, transaction-local tenant context, PostgreSQL Row-Level Security
(RLS) with `FORCE`, least-privilege database roles, an append-only audit log,
and validated JSONB extension fields. Products build their own modules on top
of it.

[![tenant-security](https://github.com/kauand3v/tenentis-os/actions/workflows/tenant-security.yml/badge.svg)](https://github.com/kauand3v/tenentis-os/actions/workflows/tenant-security.yml)
![Node.js >= 22.18](https://img.shields.io/badge/Node.js-%3E%3D22.18-339933?logo=nodedotjs&logoColor=white)
![PostgreSQL 14-18 tested](https://img.shields.io/badge/PostgreSQL-14%E2%80%9318%20tested-4169E1?logo=postgresql&logoColor=white)
![PgBouncer transaction mode tested](https://img.shields.io/badge/PgBouncer-transaction%20mode%20tested-555555)
![Runtime dependencies: 2](https://img.shields.io/badge/runtime%20deps-2%20(pg%2C%20jose)-blue)
![Status: pre-production](https://img.shields.io/badge/status-pre--production-orange)
![License: proprietary](https://img.shields.io/badge/license-proprietary%20(all%20rights%20reserved)-lightgrey)

> **Status.** The tenant-isolation core is implemented and verified by an
> automated security gate on real PostgreSQL (14 through 18, direct and through
> PgBouncer). It is **not production-ready**: it has never been deployed, the OIDC
> token verifier has not been tested with a hosted identity provider, rate limits
> count per process, and there was no independent security review. The code is proprietary (see [License](#license)). See
> [Maturity](#maturity) for the exact line.

---

## Contents

- [What it does](#what-it-does)
- [Architecture](#architecture)
  - [Modules](#modules)
  - [Request lifecycle](#request-lifecycle)
  - [Authentication and authorization flow](#authentication-and-authorization-flow)
  - [Database architecture](#database-architecture)
  - [Isolation model and security boundaries](#isolation-model-and-security-boundaries)
  - [Connection pooling and PgBouncer](#connection-pooling-and-pgbouncer)
- [Technology stack](#technology-stack)
- [Repository structure](#repository-structure)
- [Getting started](#getting-started)
  - [Prerequisites](#prerequisites)
  - [Docker quickstart](#docker-quickstart)
  - [Local development without the API container](#local-development-without-the-api-container)
  - [Configuration and environment variables](#configuration-and-environment-variables)
- [HTTP API](#http-api)
- [Database setup and migrations](#database-setup-and-migrations)
- [Testing and CI](#testing-and-ci)
- [PgBouncer configuration](#pgbouncer-configuration)
- [Troubleshooting](#troubleshooting)
- [Deployment guidance](#deployment-guidance)
- [Maturity](#maturity)
- [Security](#security)
- [Roadmap](#roadmap)
- [Documentation map](#documentation-map)
- [Contributing](#contributing)
- [License](#license)

---

## What it does

Every capability below is implemented in `src/` or `db/` and covered by the
test suites named in [Testing and CI](#testing-and-ci).

| Capability | Where |
|---|---|
| Seven least-privilege PostgreSQL roles, one per kind of access, none superuser, none `BYPASSRLS`, none inheriting | `db/bootstrap/001_roles_and_database.sql`, `src/db/bootstrap.ts` |
| `ENABLE` + `FORCE ROW LEVEL SECURITY` on every table, one isolation policy per tenant table | `db/migrations/0001_tenancy_core.sql` (`apply_tenant_isolation`) |
| Tenant context set only transaction-locally (`set_config(..., true)`), leak detection on pooled connections, server-side statement and idle-in-transaction timeouts | `src/db/tenant-transaction.ts` |
| Tenant identity from a verified principal plus an active membership, never from headers | `src/identity/`, `src/http/boundary.ts` |
| Ordered membership roles (`viewer` < `member` < `admin` < `owner`) and per-operation permissions | `src/identity/roles.ts` |
| Composite foreign keys `(tenant_id, id)` so references cannot cross tenants | migrations 0001 to 0003 |
| Append-only audit log, written in the same transaction as the change, enforced by triggers | `src/audit/audit.ts`, migration 0001 |
| Tenant-defined extension fields (JSONB) with typed validation and safe containment filters | `src/extensions/`, migration 0002 |
| Module contract and one reference module (`contacts`) | `src/modules/` |
| Tenant lifecycle by operator command, invitations and member management over HTTP, erasure after a retention period | `src/tenancy/`, `pnpm tenant`, migration 0005 |
| Durable background jobs in PostgreSQL, run with the rights of their author | `src/jobs/`, `pnpm worker`, migration 0006 |
| Rate limits per address, person and tenant (per process), overload protection, graceful shutdown | `src/limits/`, `src/http/lifecycle.ts` |
| JSON logs without secrets, Prometheus metrics, readiness, OpenTelemetry hooks | `src/observability/` |
| Idempotency keys, cursor pagination, OpenAPI document, typed client | `src/http/`, `src/client/`, migration 0007 |
| Transport-neutral request boundary and a dependency-free `node:http` JSON API | `src/http/` |
| SQL only through a `sql` tagged template (bind parameters) with a statement guard inside tenant transactions | `src/db/sql.ts` |
| Migration runner: ordered files, per-file transaction, checksums, history validation, advisory lock, safe concurrent runs | `src/db/migrate.ts` |
| A one-command isolation demo that attacks a disposable database and prints evidence | `pnpm demo:isolation` |
| A repository linter for formatting and tenant-security rules | `pnpm lint` (`tools/lint.ts`) |

What it is **not**: a CRM, a billing system or a finished SaaS product. The
`contacts` module exists only to prove the module contract end to end.

---

## Architecture

Tenentis OS is a single TypeScript package: a modular monolith library that a
product embeds, not a set of services.

```mermaid
flowchart TB
  subgraph Product["Product process (e.g. the reference API)"]
    T["Transport<br/>node:http server or any framework adapter"]
    B["TenantBoundary<br/>src/http/boundary.ts"]
    V["PrincipalVerifier adapter<br/>OidcTokenVerifier, or<br/>StaticTokenVerifier (dev only)"]
    A["MembershipAuthorizer<br/>src/identity/authorizer.ts"]
    TX["withTenantTransaction<br/>src/db/tenant-transaction.ts"]
    M["Module operations<br/>receive a TenantScope only"]
    AU["recordAuditEvent<br/>same transaction"]
  end
  subgraph Ops["Operator tools (separate credentials)"]
    BS["pnpm db:bootstrap<br/>superuser, once"]
    MG["pnpm db:migrate<br/>tenentis_migrator"]
    PV["pnpm tenant<br/>tenentis_admin, tenentis_eraser"]
  end
  WK["pnpm worker<br/>background jobs"]
  DB[("PostgreSQL 14-18<br/>schema tenentis<br/>FORCE RLS, composite FKs,<br/>append-only audit")]

  T --> B --> V
  B --> A
  B --> TX --> M
  M --> AU
  A -- "pool: tenentis_authz (SELECT only)" --> DB
  TX -- "pool: tenentis_app (RLS bound)" --> DB
  BS --> DB
  MG --> DB
  PV --> DB
  WK -- "pools: tenentis_worker, authz, app" --> DB
```

### Modules

| Module | Files | Responsibility |
|---|---|---|
| SQL builder | `src/db/sql.ts` | `sql` tagged template: every interpolation becomes a bind parameter; rejects transaction control, session changes, DDL and `set_config` inside tenant transactions |
| Pools | `src/db/pools.ts` | One `pg` pool per role, URLs only from the environment, no client startup parameters (PgBouncer compatible), `assertPoolRole` startup check |
| Tenant transaction | `src/db/tenant-transaction.ts` | `BEGIN`, leak check, transaction-local context and timeouts, `COMMIT`/`ROLLBACK`, destroy connections on any doubt |
| Bootstrap | `src/db/bootstrap.ts`, `db/bootstrap/` | Privileged, idempotent creation of roles, grants, schema and per-role timeouts |
| Migrations | `src/db/migrate.ts`, `db/migrations/` | Ordered SQL files, checksums, history validation, advisory lock |
| Identity | `src/identity/principal.ts`, `authorizer.ts`, `roles.ts` | `TrustedPrincipal`, `PrincipalVerifier` contract, membership authorization, roles and permissions |
| OIDC verifier | `src/identity/adapters/oidc-token-verifier.ts` | Verifies JWT access tokens of one OpenID Connect provider (signature, algorithm, issuer, audience, expiry) |
| Dev verifier | `src/identity/adapters/static-token-verifier.ts` | Static bearer tokens for development and tests; refused in production |
| Startup gate | `src/config/` | Runtime mode (unset `NODE_ENV` means production); refuses to start in production without OIDC and verified database TLS |
| Tenancy | `src/tenancy/context.ts`, `provisioning.ts` | Unforgeable authorized context objects; tenant lifecycle, subjects and memberships (audited) |
| Audit | `src/audit/audit.ts` | Append-only tenant and platform events |
| Extensions | `src/extensions/` | Field definitions (`text`, `number`, `boolean`, `date`, `enum`), validation, containment filters |
| Module contract | `src/modules/contract.ts` | `defineModule`, `ModuleRegistry`, `requirePermission` |
| Reference module | `src/modules/contacts/` | Contacts and notes with custom fields and audit |
| HTTP | `src/http/boundary.ts`, `server.ts` | `TenantBoundary` (`authorize` then `execute`) and the reference JSON API |
| Member management | `src/tenancy/members.ts`, `invitation-acceptance.ts`, `erasure.ts` | Invitations, role changes, leaving, erasure |
| Jobs | `src/jobs/` | Signed envelope, durable queue, worker |
| Limits | `src/limits/` | Token buckets, client address behind declared proxies |
| Observability | `src/observability/` | Logger, metrics registry, tracing hooks |
| Client | `src/client/` | Typed `fetch` client |
| CLIs | `src/cli/` | `serve`, `worker`, `tenant`, `bootstrap`, `migrate`, `check`, `openapi`, `assurance`, `seed-dev`, `demo-isolation`, `env-init` |

### Request lifecycle

```mermaid
sequenceDiagram
  autonumber
  participant C as Client
  participant H as node:http server
  participant B as TenantBoundary
  participant V as PrincipalVerifier
  participant Z as MembershipAuthorizer (tenentis_authz)
  participant P as PostgreSQL
  participant X as withTenantTransaction (tenentis_app)

  C->>H: POST /v1/tenants/{tenantId}/contacts (Bearer token, JSON body)
  H->>H: match route, decode path (malformed encoding gives 400)
  H->>B: authorize(headers, requestedTenantId from the route)
  B->>V: verify(credentials)
  V-->>B: TrustedPrincipal (issuer, subject) or null (401)
  B->>Z: authorize(principal, requestedTenantId)
  Z->>P: SELECT subject, tenant, membership
  Z-->>B: AuthorizedTenantContext(tenant, subject, role) or 403
  B->>B: role >= permission.minimumRole, else 403
  H->>H: read and parse the body (only now, outside any transaction)
  H->>B: authorize again (the upload time was client-controlled)
  B-->>H: fresh AuthorizedTenantContext or 401/403
  H->>X: execute(ctx, handler)
  X->>P: BEGIN, leak check, set_config(tenant, subject, timeouts, local)
  X->>P: module SQL (RLS binds every row to the tenant), audit insert
  X->>P: COMMIT (context discarded) or ROLLBACK
  X-->>H: result
  H-->>C: 201 JSON
```

Two ordering choices matter: authentication and authorization run **before**
the body is read, so anonymous or foreign callers are rejected without their
input being parsed, and the body is read **outside** the database transaction,
so a slow client cannot hold a connection open. Because the client controls how
long the upload takes, requests with a body are **authorized again** after it
arrives, so a membership revoked or a role downgraded during a slow upload is
not acted on (tested).

### Authentication and authorization flow

1. **Authentication.** A `PrincipalVerifier` turns request credentials into a
   `TrustedPrincipal` (`issuer` + `subject`). Only verifiers can create one;
   the object is branded in-process and cannot be forged from plain data.
   `TENENTIS_AUTH` selects `OidcTokenVerifier` (access tokens from an OpenID
   Connect provider; the login itself happens in the client application) or the
   default `StaticTokenVerifier`, which is development-only and refused in
   production (also when `NODE_ENV` is unset). See [docs/authentication.md](docs/authentication.md).
2. **Tenant selection.** The tenant id comes from the route
   (`/v1/tenants/:tenantId/...`). Headers such as `X-Tenant-Id` are never read.
   The route value is only a selector.
3. **Membership authorization.** `MembershipAuthorizer` uses the SELECT-only
   `tenentis_authz` role and requires an active subject, an active tenant and an
   active membership. Every failure returns the same `403` body, so callers
   cannot probe which tenants exist.
4. **Permission check.** Each operation declares a permission with a minimum
   role (for example `contacts.delete` needs `admin`).
5. **Execution.** The handler gets a `TenantScope` inside a tenant transaction.
   Module code never sees a pool, a raw client or a tenant id parameter.

### Database architecture

All objects live in schema `tenentis`, owned by `tenentis_migrator`.

```mermaid
erDiagram
  tenants ||--o{ memberships : has
  subjects ||--o{ memberships : holds
  tenants ||--o{ audit_events : "scopes (nullable for platform events)"
  tenants ||--o{ field_definitions : defines
  tenants ||--o{ contacts : owns
  contacts ||--o{ contact_notes : "has (FK on tenant_id, contact_id)"
  tenants ||--o{ invitations : issues
  tenants ||--o{ jobs : queues
  tenants ||--o{ idempotency_keys : remembers

  tenants {
    uuid id PK
    text slug UK
    text status "provisioning | active | suspended | archived"
  }
  subjects {
    uuid id PK
    text issuer "unique with external_id"
    text external_id
    text status "active | disabled"
  }
  memberships {
    uuid tenant_id PK
    uuid subject_id PK
    text role "viewer | member | admin | owner"
    text status "invited | active | suspended | revoked"
  }
  audit_events {
    uuid id PK
    uuid tenant_id
    text event_type
    jsonb data
  }
  field_definitions {
    uuid tenant_id PK
    uuid id PK
    text entity_type
    text key
    text data_type
  }
  contacts {
    uuid tenant_id PK
    uuid id PK
    text display_name
    jsonb custom_fields
  }
  contact_notes {
    uuid tenant_id PK
    uuid id PK
    uuid contact_id
  }
```

| Migration | Contents |
|---|---|
| `0001_tenancy_core.sql` | Context accessors, `apply_tenant_isolation()`, tenants, subjects, memberships, audit events, lifecycle and append-only triggers, grants, role policies |
| `0002_extension_fields.sql` | `field_definitions` with RLS |
| `0003_example_contacts_module.sql` | `contacts` and `contact_notes`, composite keys |
| `0004_subject_self_read.sql` | the app role may read the state of its own subject, for the check inside each transaction |
| `0005_tenant_lifecycle.sql` | invitations, member management, tenant transitions, erasure |
| `0006_jobs.sql` | job queue |
| `0007_idempotency_keys.sql` | answers of repeated writes |
| `0008_query_indexes.sql` | indexes found by measurement |

Details: [docs/architecture/multi-tenancy.md](docs/architecture/multi-tenancy.md).

### Isolation model and security boundaries

| Role | Used by | Can | Cannot |
|---|---|---|---|
| superuser | `pnpm db:bootstrap`, test setup | create roles, grants, schema | is never given to an application process |
| `tenentis_migrator` | `pnpm db:migrate` | own and change the schema | read tenant rows (FORCE RLS), modify audit, create roles |
| `tenentis_app` | runtime request handling | DML on module tables through RLS, read its own tenant and memberships, append audit | bypass or disable RLS, `SET ROLE`, DDL, `GRANT`, `TRUNCATE`, change tenants or memberships |
| `tenentis_authz` | membership checks | SELECT tenants, subjects, memberships | write anything, read module data |
| `tenentis_admin` | `pnpm tenant` | create tenants, subjects, memberships, append platform audit | read or write module data, delete core rows |
| `tenentis_members` | member management | change memberships and invitations of one tenant | read module data, add a member without an invitation |
| `tenentis_worker` | `pnpm worker` | hand out jobs of all tenants | reach any other table, create or alter a job's content |
| `tenentis_eraser` | `pnpm tenant erase` | delete the rows of one archived tenant after its retention | touch any other tenant |

Tenant context lives in `tenentis.tenant_id` and `tenentis.subject_id`, set with
`set_config(name, value, true)` inside the transaction. Missing context makes
every policy match nothing (reads return no rows, writes are rejected).
Malformed context raises an error. Neither case falls back to "all tenants".

**In the threat model:** client-supplied tenant ids (headers, body, route),
missing or malformed context, a forgotten `WHERE tenant_id` in module code,
cross-tenant ids, foreign keys pointing across tenants, context leaking between
pooled connections, failed rollbacks, misconfigured connection strings, and the
app role trying to escalate.

**Outside it:** a fully compromised application process can run arbitrary SQL
as `tenentis_app` and pick any tenant id with its own `set_config`. RLS then
limits it to what that role can do in one tenant, but cannot stop it choosing
the tenant. This is inherent to setting-based RLS; membership authorization in
the application is the primary control. Superusers, migrator credentials and the
bootstrap process are trusted. Full threat model:
[docs/architecture/security.md](docs/architecture/security.md).

### Connection pooling and PgBouncer

```mermaid
flowchart LR
  API["API process<br/>pools: app, authz"] -->|"6432, transaction mode"| PGB["PgBouncer 1.26<br/>auth_query, SCRAM"]
  PGB --> PG[("PostgreSQL")]
  MIG["db:migrate / db:bootstrap"] -->|"direct 5432 (recommended)"| PG
```

The core works behind PgBouncer in **transaction** pooling mode, which was
verified (see [PgBouncer configuration](#pgbouncer-configuration)). The
properties that make this safe:

- Tenant context and timeouts are set with `set_config(..., true)` inside each
  transaction, so nothing survives into the next transaction on the same server
  connection.
- Pools send no startup parameters (PgBouncer rejects unknown ones). Timeouts
  are role defaults set by bootstrap and are also set per transaction.
- If a connection is found carrying leaked session-level context, the core
  scrubs it on the server, commits, destroys the client and fails the
  operation. The scrub matters because destroying a client does not close
  PgBouncer's server connection.
- `node-pg` uses unnamed prepared statements, which work with
  `max_prepared_statements` both disabled and enabled.

---

## Technology stack

| Area | Choice | Notes |
|---|---|---|
| Runtime | Node.js >= 22.18 | TypeScript runs directly through Node's type stripping; there is no build step |
| Language | TypeScript 5.9 | `pnpm typecheck` (`tsc`, strict) |
| Database | PostgreSQL 14, 15, 16, 17, 18 | All five versions pass the security gate; compose uses 16 |
| Driver | `pg` 8.23 | Runtime dependency |
| Token verification | `jose` 6.3 | Runtime dependency; JWT and JWKS, no transitive dependencies ([ADR 005](docs/adr/005-oidc-verifier.md)) |
| Pooler (optional) | PgBouncer 1.22 and 1.26 | Transaction mode verified |
| Tests | Vitest 5 | Projects `unit` and `tenant-security` |
| Package manager | pnpm 10.28 (via Corepack) | Lockfile committed |
| Containers | Docker Compose | Local development and CI only |
| HTTP | `node:http` | No web framework |

Decision record: [docs/adr/004-runtime-stack.md](docs/adr/004-runtime-stack.md).

---

## Repository structure

```text
.
├── src/
│   ├── client/           typed client for the HTTP API
│   ├── config/           startup gate, settings, secrets from files
│   ├── limits/           rate limits, client address
│   ├── observability/    log, metrics, tracing hooks
│   ├── assurance/        policy analyzer, attacks, pool, context, migration guard, report
│   ├── audit/            append-only audit events
│   ├── cli/              bootstrap, migrate, seed-dev, serve, demo-isolation, env-init
│   ├── db/               sql builder, pools, tenant transaction, bootstrap, migrations runner
│   ├── demo/             isolation evidence checks used by pnpm demo:isolation
│   ├── extensions/       JSONB extension field definitions and validation
│   ├── http/             TenantBoundary and the reference node:http API
│   ├── identity/         principal, authorizer, roles, OIDC and dev token verifiers
│   ├── jobs/             durable queue, worker, signed tenant context
│   ├── modules/          module contract and the contacts reference module
│   └── tenancy/          authorized context, provisioning, members, erasure
├── db/
│   ├── bootstrap/        privileged, idempotent role and schema setup
│   └── migrations/       ordered SQL migrations (never edit an applied one)
├── tests/
│   ├── unit/             pure logic (no database)
│   ├── integration/      security gate on real PostgreSQL
│   ├── assurance/        assurance tools against broken schemas
│   ├── fixtures/         source files for the source audit
│   └── support/          disposable database setup, fixtures
├── tools/lint.ts         format and security-rule linter
├── scripts/              API smoke test, backup and recovery drills
├── bench/                measurements on a disposable server
├── deploy/reference/     experimental single-host deployment with its smoke test
├── assurance.config.json what the assurance tools check
├── docker/               Dockerfile, PgBouncer entrypoint
├── docker-compose.yml    postgres, postgres-test, pgbouncer, setup, api, worker
├── .github/workflows/    tenant-security CI
├── docs/                 architecture, ADRs, guides (see Documentation map)
└── AGENTS.md             mandatory rules for anyone changing the code
```

The 206 empty placeholder files of the original scaffold (`ai-platform/`,
`frontend/`, `workers/`, `infrastructure/`, `shared/`, and others) were deleted;
every file in the tree now has content, except the intentionally empty
`docker/no-extra-ca.pem`. See
[docs/repository-inventory.md](docs/repository-inventory.md).

---

## Getting started

### Prerequisites

- Node.js 22.18 or newer, with Corepack (`corepack enable` gives pnpm 10.28)
- Docker with Compose v2 (for the bundled PostgreSQL, PgBouncer and API), or a
  disposable PostgreSQL 14+ server you control
- `curl` and `bash` for the smoke test

### Docker quickstart

This is the path the CI `docker-quickstart` job runs on a clean runner.

```bash
git clone https://github.com/kauand3v/tenentis-os && cd tenentis-os
corepack enable
pnpm install --frozen-lockfile
pnpm env:init                      # writes .env (mode 600) with random local-only credentials
set -a; . ./.env; set +a

# Dev and test PostgreSQL, PgBouncer, one-shot setup (bootstrap, migrate, seed), API through PgBouncer
export TENENTIS_API_DB_HOST=pgbouncer TENENTIS_API_DB_PORT=6432
docker compose --profile app --profile pgbouncer up -d --build --wait

./scripts/smoke-api.sh             # HTTP checks, including cross-tenant attempts and a background job
pnpm test                          # typecheck, lint, unit tests, security gate
pnpm demo:isolation                # PASS/FAIL evidence per isolation property
```

Leave out `--profile pgbouncer` and the two `TENENTIS_API_DB_*` variables to run
the API directly against PostgreSQL. Services and ports (all bound to
`127.0.0.1`):

| Service | Profile | Port | Purpose |
|---|---|---|---|
| `postgres` | default | 54329 | development database (named volume) |
| `postgres-test` | default | 54330 | throwaway server for the security gate and demo (tmpfs) |
| `pgbouncer` | `pgbouncer` | 64329 | transaction pooling in front of `postgres` |
| `pgbouncer-test` | `pgbouncer` | 64330 | transaction pooling in front of `postgres-test` |
| `setup` | `app` | none | runs bootstrap, migrate and seed once; the only container with the superuser URL |
| `worker` | `app` | none | runs background jobs |
| `api` | `app` | 3000 | reference API (development tokens unless `TENENTIS_AUTH=oidc`) |

Behind a TLS-intercepting proxy, the image build may need an extra CA bundle:
copy it to `docker/extra-ca.local.pem` (git-ignored) and set
`TENENTIS_EXTRA_CA_FILE=./docker/extra-ca.local.pem`. It is passed as a build
secret and is not stored in the image.

Stop everything with `docker compose --profile app --profile pgbouncer down`
(add `-v` to delete the development volume).

### Local development without the API container

```bash
pnpm env:init && set -a; . ./.env; set +a
docker compose up -d --wait        # postgres + postgres-test
pnpm db:bootstrap                  # privileged, once per database (idempotent)
pnpm db:migrate                    # as tenentis_migrator
pnpm dev:seed                      # tenants acme and globex, subjects alice and bob (idempotent)
pnpm dev:serve                     # http://127.0.0.1:3000
```

The security gate and the demo use `postgres-test`, so running them never
resets the development database's role passwords. More:
[docs/guides/development/setup.md](docs/guides/development/setup.md).

### Configuration and environment variables

Each process reads only the variables it needs. `pnpm env:init` generates all
of them for local use. Full reference:
[docs/configuration.md](docs/configuration.md).

| Variable | Used by | Purpose |
|---|---|---|
| `TENENTIS_PG_SUPERUSER_PASSWORD` | compose | superuser password of the local servers |
| `TENENTIS_PG_PORT`, `TENENTIS_PG_TEST_PORT`, `TENENTIS_PGBOUNCER_PORT`, `TENENTIS_API_PORT` | compose | host ports (54329, 54330, 64329, 3000) |
| `TENENTIS_BOOTSTRAP_DATABASE_URL` | `db:bootstrap` | privileged URL, bootstrap only |
| `TENENTIS_MIGRATOR_PASSWORD`, `TENENTIS_APP_PASSWORD`, `TENENTIS_AUTHZ_PASSWORD`, `TENENTIS_ADMIN_PASSWORD` | `db:bootstrap` | role passwords (16+ characters) |
| `TENENTIS_MIGRATOR_DATABASE_URL` | `db:migrate` | migrator connection |
| `TENENTIS_APP_DATABASE_URL`, `TENENTIS_AUTHZ_DATABASE_URL` | `dev:serve`, `worker`, `demo:isolation` | runtime connections |
| `TENENTIS_MEMBERS_DATABASE_URL`, `TENENTIS_JOB_SIGNING_KEYS` | `dev:serve` | optional: turn on member management and background jobs |
| `TENENTIS_ADMIN_DATABASE_URL` | `dev:seed`, `demo:isolation` | provisioning connection |
| `NODE_ENV` | all commands | `production` (also when unset), `development` or `test`; [what production requires](docs/configuration.md#runtime-mode-and-production-requirements) |
| `TENENTIS_AUTH` | `dev:serve` | `static` (default outside production) or `oidc` |
| `TENENTIS_DEV_TOKENS` | `dev:serve` | `token:issuer:subject` list for the dev verifier |
| `TENENTIS_OIDC_ISSUER`, `TENENTIS_OIDC_AUDIENCE` | `dev:serve` | required with `TENENTIS_AUTH=oidc`; optional settings in [docs/authentication.md](docs/authentication.md) |
| `PORT`, `HOST` | `dev:serve` | listen address (default `127.0.0.1:3000`) |
| `TENENTIS_TEST_DATABASE_ADMIN_URL` | `pnpm test:tenant` | privileged URL on a disposable server |
| `TENENTIS_TEST_POOLER_URL` | `pnpm test:tenant` | optional: run runtime roles through a pooler |
| `TENENTIS_TEST_ALLOW_REMOTE_DB` | `pnpm test:tenant` | `1` allows a non-local test server |
| `TENENTIS_DEMO_DATABASE_ADMIN_URL` | `pnpm demo:isolation` | privileged URL for the disposable demo database |
| `TENENTIS_API_DB_HOST`, `TENENTIS_API_DB_PORT` | compose `api` | route the API through `pgbouncer:6432` |
| `TENENTIS_EXTRA_CA_FILE` | compose build | optional CA bundle for the image build |

Never give an application process the superuser, migrator or admin URL.

---

## HTTP API

The reference API exists to exercise the boundary end to end. All responses are
JSON with `cache-control: no-store`. Request bodies must be
`application/json`, at most 64 KiB. Full reference with examples:
[docs/api.md](docs/api.md).

| Method | Path | Permission (minimum role) | Success |
|---|---|---|---|
| GET | `/healthz` | none | 200 |
| GET | `/v1/tenants/:tenantId/contacts[?field=&value=&limit=]` | `contacts.read` (viewer) | 200 |
| POST | `/v1/tenants/:tenantId/contacts` | `contacts.write` (member) | 201 |
| GET | `/v1/tenants/:tenantId/contacts/:id` | `contacts.read` (viewer) | 200 |
| PATCH | `/v1/tenants/:tenantId/contacts/:id` | `contacts.write` (member) | 200 |
| DELETE | `/v1/tenants/:tenantId/contacts/:id` | `contacts.delete` (admin) | 204 |
| POST | `/v1/tenants/:tenantId/contacts/:id/notes` | `contacts.write` (member) | 201 |
| GET | `/v1/tenants/:tenantId/fields/:entityType` | `core.fields.read` (viewer) | 200 |
| POST | `/v1/tenants/:tenantId/fields/:entityType` | `core.fields.manage` (admin) | 201 |
| GET | `/v1/tenants/:tenantId/audit-events` | `core.audit.read` (admin) | 200 |
| GET, PATCH, DELETE | `/v1/tenants/:tenantId/members[/:subjectId]` | `core.members.*` | 200, 204 |
| GET, POST, DELETE | `/v1/tenants/:tenantId/invitations[/:id]` | `core.members.manage` (admin) | 200, 201, 204 |
| GET, POST | `/v1/tenants/:tenantId/jobs`, `/jobs/:id/requeue` | `core.jobs.manage` (admin) | 200, 202 |

The complete list with bodies and answers is [docs/openapi.json](docs/openapi.json).

Errors have the shape `{"error": "<code>", "message": "..."}`:
`400 bad_request`, `401 unauthenticated`,
`403 forbidden` (uniform, also for a malformed tenant id), `404 not_found`, `405 method_not_allowed`,
`413 payload_too_large`, `415 unsupported_media_type`,
`409` for conflicts, `422 validation_failed` (with `issues`), `429 rate_limited`,
`500 internal_error` (no details), `503` when the service or its database is busy.

```bash
# After the Docker quickstart (.env loaded). dev:seed prints the tenant ids.
TOKEN_ALICE=$(echo "$TENENTIS_DEV_TOKENS" | cut -d, -f1 | cut -d: -f1)
ACME=<acme id>; GLOBEX=<globex id>

curl -s -X POST -H "authorization: Bearer $TOKEN_ALICE" -H 'content-type: application/json' \
  -d '{"displayName":"Ada Lovelace","email":"ada@example.test"}' \
  http://127.0.0.1:3000/v1/tenants/$ACME/contacts            # 201

curl -s -H "authorization: Bearer $TOKEN_ALICE" \
  http://127.0.0.1:3000/v1/tenants/$GLOBEX/contacts          # 403: alice has no globex membership

curl -s -H "authorization: Bearer $TOKEN_ALICE" -H "x-tenant-id: $GLOBEX" \
  http://127.0.0.1:3000/v1/tenants/$ACME/contacts            # 200, acme data only: the header is ignored
```

To use the boundary from another framework, call
`boundary.authorize(...)` then `boundary.execute(ctx, handler)`; see
[AGENTS.md](AGENTS.md) for the patterns.

---

## Database setup and migrations

```bash
pnpm db:bootstrap   # superuser; creates or re-asserts roles, grants, schema, role timeouts
pnpm db:migrate     # tenentis_migrator; applies pending db/migrations/*.sql (--status, --dry-run)
pnpm db:check       # operational checks, reads catalogs only
```

- Bootstrap is idempotent and re-asserts role attributes on every run. Role
  passwords are reset to the values in the environment.
- Each migration runs in its own transaction and is recorded with a SHA-256
  checksum. A failing migration leaves no table and no history row.
- Before applying anything the runner validates history and refuses to continue
  when an applied migration was **modified**, is **missing** from disk, or when a
  pending file is **numbered below** the latest applied one.
- A PostgreSQL advisory lock serializes concurrent runners: five concurrent
  runners apply each migration exactly once (tested).
- Migrations are forward-only. There is no automatic down-migration; to undo a
  change, write a new migration. Never edit an applied migration.
- Coming from 0.1: run the bootstrap first. See the [upgrade guide](docs/v020/MIGRATION_GUIDE.md).

Adding a tenant-scoped table: follow rule 7 in [AGENTS.md](AGENTS.md)
(`tenant_id` default, composite keys, `apply_tenant_isolation`). The security
gate fails if a table with `tenant_id` lacks FORCE RLS and an app policy.

---

## Testing and CI

```bash
pnpm typecheck      # tsc, strict
pnpm lint           # formatting and tenant-security rules (0 findings required)
pnpm test:unit      # pure logic, no database
pnpm test:tenant    # security gate: real PostgreSQL, fresh database per run
pnpm test:assurance # assurance tools against schemas broken on purpose
pnpm test           # all five, in that order
pnpm assurance gate # isolation gate with an evidence report
```

| Suite | Tests | What it proves |
|---|---|---|
| `unit` (15 files) | 234 | SQL builder and guard, boundary order, field validation, OIDC token verification, production configuration rules, rate limit arithmetic, metrics, shutdown, client and OpenAPI document |
| `tenant-security` (22 files) | 229 | cross-tenant access blocked in every direction, fail closed without context, pooled-connection leaks, role privileges, migrations and upgrade, HTTP boundary, member management, erasure, job queue under failure, abuse and overload, database outage, production startup over real TLS |
| `assurance` (5 files) | 66 | the assurance tools report schemas, roles, routes and migrations that were broken on purpose, and stay quiet on correct ones |

`pnpm assurance gate` analyzes policies, attacks two synthetic tenants, checks
connection reuse, every route, background jobs, migrations and source code, and
writes a report of exactly what was tested, with one line per control. It fails the pipeline when a check is
violated or incomplete. See [docs/assurance.md](docs/assurance.md) and the
[test matrix](docs/isolation-test-matrix.md).

`pnpm test:tenant` needs `TENENTIS_TEST_DATABASE_ADMIN_URL` pointing at a
**disposable** server; it creates and drops its own database and refuses
non-local hosts unless `TENENTIS_TEST_ALLOW_REMOTE_DB=1`. Set
`TENENTIS_TEST_POOLER_URL=postgres://127.0.0.1:64330` to run the runtime roles
through PgBouncer (files then run sequentially). Details:
[docs/testing.md](docs/testing.md).

The `tenant-security` workflow runs on every push and pull request:

| Job | Runs |
|---|---|
| `code`, `dependencies` | typecheck, lint, unit tests; `pnpm audit` |
| `gate` | PostgreSQL 16 service: security gate, `demo:isolation`, assurance tests, assurance gate with report |
| `postgres-versions` | security gate and assurance tests on PostgreSQL 14, 15, 17 and 18 |
| `pgbouncer` | security gate and assurance gate with runtime roles through PgBouncer 1.26 in transaction mode |
| `docker-quickstart` | the Docker quickstart above on a clean runner, the smoke test with a background job, the demo, `db:check`, the backup drill |
| `recovery`, `reference-deployment` | failover and point-in-time recovery; smoke test of `deploy/reference/` |

`pnpm lint` checks CRLF, final newlines, trailing whitespace and tabs, and
flags tenant ids read from headers, session-level `SET` of tenant context, SQL
built by interpolation or concatenation, `BYPASSRLS`, `GRANT ... TO PUBLIC`,
`SECURITY DEFINER`, disabled RLS, tables without RLS, and focused tests. A line
can be accepted with an inline `lint-allow: <reason>`. It is not a full
formatter like Prettier.

---

## PgBouncer configuration

Settings used by `docker/pgbouncer/entrypoint.sh` and verified with the gate:

```ini
pool_mode = transaction
auth_type = scram-sha-256
auth_user = postgres
auth_query = SELECT usename, passwd FROM pg_shadow WHERE usename = $1
server_reset_query =
ignore_startup_parameters =
default_pool_size = 10
```

Requirements for any pooler in front of Tenentis:

- Transaction or session mode. Statement mode is not supported (tenant work is
  multi-statement transactions).
- No startup parameters needed: the pools send none.
- The pooler must authenticate the `tenentis_*` roles; `auth_query` avoids
  copying their passwords into a userlist.
- Run `db:bootstrap` with a direct connection (it creates roles and changes
  role settings). `db:migrate` also works through PgBouncer in transaction mode:
  it takes a transaction-scoped advisory lock, and four concurrent runners
  through PgBouncer applied each migration exactly once. A direct connection is
  still the simpler choice for operator tools.

What was verified, with versions, ports and commands:
[docs/pgbouncer.md](docs/pgbouncer.md).

---

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `required variable ... is missing a value` from compose | no `.env` | `pnpm env:init`, then `set -a; . ./.env; set +a` |
| `TENENTIS_TEST_DATABASE_ADMIN_URL is required` | gate run without a server | start `postgres-test` and load `.env` |
| `pool "app" must connect as tenentis_app` | wrong URL in a role variable | each `TENENTIS_*_DATABASE_URL` must use its own role |
| `password authentication failed for user "tenentis_app"` | role passwords reset by another bootstrap | re-run `pnpm db:bootstrap` with your `.env` |
| `migration ... was modified after being applied` | an applied file changed | restore it and add a new migration |
| `unsupported startup parameter` from PgBouncer | an older client passing startup options | use this version of `src/db/pools.ts` |
| image build fails with `self-signed certificate in certificate chain` | TLS-intercepting proxy | see the CA note in [Docker quickstart](#docker-quickstart) |
| `refusing to create a disposable database on non-local host` | demo or gate pointed at a remote server | intentional; use a local throwaway server |

More: [docs/troubleshooting.md](docs/troubleshooting.md).

---

## Deployment guidance

Nothing has been deployed. [`deploy/reference/`](docs/v020/DEPLOYMENT.md) is an
experimental single-host setup (TLS, hardened image, secrets from files, closed
networks) that was started and checked on a development machine only. The compose
file in the root is for local development and CI. The minimum before handling real
data is:

1. `TENENTIS_AUTH=oidc` configured for your identity provider and tested with
   it ([docs/authentication.md](docs/authentication.md)).
2. Separate credentials per role from a secret manager; the app process gets
   only the app, authz and members URLs.
3. TLS to PostgreSQL (`sslmode=verify-full`, enforced at startup), encryption at
   rest with [recorded evidence](docs/deployment.md#encryption-what-the-server-checks-and-what-you-must-prove), backups and tested restore, monitoring and alerting.
4. `pnpm test:tenant` run against the target PostgreSQL version and pooler.

Checklist and open questions: [docs/deployment.md](docs/deployment.md).

---

## Maturity

| Area | State | Evidence |
|---|---|---|
| Roles, bootstrap, RLS policies, composite FKs | Verified | security gate on PostgreSQL 14 to 18 |
| Transaction-local context, leak detection, timeouts | Verified | gate direct and through PgBouncer 1.22 and 1.26 |
| Membership authorization and permissions | Verified | `authorization`, `http-boundary` tests |
| Audit log | Verified | append-only triggers tested |
| Migration runner and history validation | Verified | `migrations` tests, concurrent runners |
| Reference HTTP API | Verified for development | `http-boundary` tests, smoke test |
| Docker quickstart | Verified | clean clone locally and CI job |
| Tenant lifecycle, members, erasure | Verified | `member-management`, `tenant-lifecycle` tests; no data export |
| Rate limits, overload protection | Verified, per process | `rate-limit`, `traffic-protection` tests |
| Idempotency keys, pagination, OpenAPI, client | Verified | `api-contract`, `client-openapi` tests |
| Extension fields | Partial | validation and filters exist; no schema versioning or migration of existing values |
| Module system | Partial | contract and one reference module; no runtime registration of migrations |
| OIDC access token verification | Partial | `oidc` tests against a local issuer; not tested with a hosted provider |
| Production startup gate | Verified | `startup-gate` and `production-startup` tests |
| Login pages, sessions, automatic user creation | Not implemented | the client application runs the login |
| Isolation assurance tools and CI gate | Verified in CI | `test:assurance`, `pnpm assurance gate` |
| Background jobs | Verified | `job-worker`, `tenant-job` tests, gate |
| Observability | Partial | logs, metrics, readiness, tracing hooks tested; nothing collects them |
| Backup and restore | Partial | restore, failover and point-in-time recovery rehearsed locally ([docs/backup-and-recovery.md](docs/backup-and-recovery.md)) |
| Deployment | Experimental | reference checked by its smoke test on one machine; never hosted |
| Limits shared by processes, quotas, data export, high availability | Not implemented | [status of every capability](docs/v020/IMPLEMENTATION_STATUS.md) |
| Brokers, AI features, frontends | Not implemented | out of scope until a consumer needs them |
| License | Proprietary, All Rights Reserved | `LICENSE`; pilot terms need legal review |

**Known limitations:** a compromised app process can select any tenant (see the
threat model); the statement guard is a text check, not a sandbox; the dev
token verifier is not suitable for any real users; the benchmark compares versions on one machine and says
nothing about capacity.

---

## Security

- Read [AGENTS.md](AGENTS.md) before changing code: its rules (tenant identity
  never from the client, transaction-local context, parameterized SQL, fail
  closed, role boundaries) are enforced by tests and the linter.
- Never commit `.env`; `.env.example` contains placeholders only.
- Never use real customer data or production credentials in development or
  tests.
- Report a vulnerability privately to the maintainer through GitHub rather than
  in a public issue.

---

## Roadmap

Ordered by what blocks real use, not by size:

1. OIDC validated with the chosen hosted provider.
2. A real deployment, with backups, collected metrics, alerts and evidence of
   encryption at rest.
3. An independent security review.
4. Tenant data export.
5. Extension field schema versioning; limits shared between processes.
6. A customer agreement for the first B2B pilot, reviewed by counsel (see
   [docs/licensing.md](docs/licensing.md)); revisit licensing after 2 to 3 paid pilots.

Priorities in detail: [docs/assurance-roadmap.md](docs/assurance-roadmap.md).

Brokers, AI features and frontends stay out of scope until a consumer
needs them and they can be built with the same isolation tests.

---

## Documentation map

| Document | Contents |
|---|---|
| [AGENTS.md](AGENTS.md) | mandatory security rules, secure patterns and anti-patterns |
| [docs/quickstart.md](docs/quickstart.md) | isolation demo and quickstart paths |
| [docs/architecture/overview.md](docs/architecture/overview.md) | components and request lifecycle |
| [docs/architecture/security.md](docs/architecture/security.md) | privilege model and threat model |
| [docs/architecture/threat-model.md](docs/architecture/threat-model.md) | threats, controls, the check behind each, open risks |
| [docs/assurance.md](docs/assurance.md) | assurance commands, report, configuration, limits |
| [docs/isolation-test-matrix.md](docs/isolation-test-matrix.md) | what is tested, where, and what is not |
| [docs/assurance-roadmap.md](docs/assurance-roadmap.md) | implementation priorities |
| [docs/production-readiness.md](docs/production-readiness.md) | what is complete, partial and missing for production |
| [docs/backup-and-recovery.md](docs/backup-and-recovery.md) | backup, restore drill, recovery order |
| [docs/architecture/multi-tenancy.md](docs/architecture/multi-tenancy.md) | schema and table pattern |
| [docs/architecture/modules.md](docs/architecture/modules.md) | writing a module |
| [docs/api.md](docs/api.md) | HTTP API reference |
| [docs/authentication.md](docs/authentication.md) | OIDC setup, user provisioning, token checks and limits |
| [docs/configuration.md](docs/configuration.md) | every environment variable |
| [docs/testing.md](docs/testing.md) | test suites, pooled mode, version matrix |
| [docs/pgbouncer.md](docs/pgbouncer.md) | pooler requirements and verification |
| [docs/troubleshooting.md](docs/troubleshooting.md) | common failures |
| [docs/deployment.md](docs/deployment.md) | what a deployment still needs |
| [CHANGELOG.md](CHANGELOG.md) | what changed |
| [docs/v020/](docs/v020/) | the work on 0.2: [architecture](docs/v020/ARCHITECTURE.md), [status](docs/v020/IMPLEMENTATION_STATUS.md), [upgrade](docs/v020/MIGRATION_GUIDE.md), [security controls](docs/v020/SECURITY_CONTROLS.md), [threats](docs/v020/THREAT_MODEL.md), [lifecycle](docs/v020/TENANT_LIFECYCLE.md), [jobs](docs/v020/BACKGROUND_JOBS.md), [limits](docs/v020/RATE_LIMITING.md), [observability](docs/v020/OBSERVABILITY.md), [performance](docs/v020/PERFORMANCE.md), [deployment](docs/v020/DEPLOYMENT.md), [runbook](docs/v020/OPERATIONS_RUNBOOK.md), [release readiness](docs/v020/RELEASE_READINESS.md) |
| [docs/licensing.md](docs/licensing.md) | proprietary license decision, pilot agreement requirements, when to revisit |
| [docs/adr/](docs/adr/) | decision records |
| [docs/repository-inventory.md](docs/repository-inventory.md) | history of the scaffold and its cleanup |
| [docs/commercial/](docs/commercial/) | market research and first-offer hypotheses (not product documentation) |

---

## Contributing

**External contributions are not accepted at this time.** Tenentis OS is
proprietary, and pull requests from outside will not be reviewed or merged until
a contribution and intellectual-property policy is published. Issues for bugs
and questions are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md).

The maintainer and authorized collaborators follow [AGENTS.md](AGENTS.md):
small single-purpose changes with tests, Conventional Commits, and `pnpm test`
green. Any change to SQL, roles, policies, the tenant transaction,
authorization, the HTTP boundary or a module table needs a test for the new
behavior.

## License

**Proprietary. Copyright (c) 2026 Kauan Oliveira. All rights reserved.** The
repository may be publicly visible, but no right to use, copy, modify,
distribute or host the code is granted without a written agreement with the
copyright holder. See [LICENSE](LICENSE). Third-party dependencies keep their
own licenses.

Commercial use, starting with B2B pilots, happens under a customer agreement
that defines ownership of delivered code and the customer's rights to Tenentis
components. Those terms are pending legal review. The licensing model will be
revisited after 2 to 3 paid pilots; see [docs/licensing.md](docs/licensing.md).

## Author

Kauan Oliveira ([@kauand3v](https://github.com/kauand3v))
