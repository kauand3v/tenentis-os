<div align="center">

<picture>
  <source media="(max-width: 640px)" srcset="docs/assets/hero-mobile.svg">
  <img src="docs/assets/hero.svg" width="100%" alt="TenentisOS. Security boundaries, enforced by design. A floor plan shows six sealed units, one per tenant. A request passes two checks in the corridor and reaches one unit only.">
</picture>

<h1>TenentisOS</h1>

**Enterprise Multi-Tenant Security & Isolation Platform**

A security foundation for multi-tenant applications on PostgreSQL. It ties every request
to a verified identity, an active membership and one tenant, and the database checks it again.

[![tenant-security](https://github.com/kauand3v/tenentis-os/actions/workflows/tenant-security.yml/badge.svg?branch=main)](https://github.com/kauand3v/tenentis-os/actions/workflows/tenant-security.yml?query=branch%3Amain)
[![Version](https://img.shields.io/github/package-json/v/kauand3v/tenentis-os?style=flat-square&label=version&labelColor=121715&color=1F9D6B)](package.json)
[![PostgreSQL 14 to 18 tested](https://img.shields.io/badge/PostgreSQL-14%20to%2018%20tested-1F9D6B?style=flat-square&labelColor=121715&logo=postgresql&logoColor=white)](docs/testing.md#postgresql-versions)
[![Status: pre-production](https://img.shields.io/badge/status-pre--production-8F9B96?style=flat-square&labelColor=121715)](docs/production-readiness.md)

[See it work](#visual-demonstration) &nbsp;|&nbsp;
[Architecture](#system-architecture) &nbsp;|&nbsp;
[Quick start](#quick-start) &nbsp;|&nbsp;
[Limitations](#security-limitations) &nbsp;|&nbsp;
[Roadmap](#roadmap) &nbsp;|&nbsp;
[Documentation](#project-links)

</div>

> [!IMPORTANT]
> TenentisOS 0.1.0 is **not production-ready**. The isolation core is implemented and tested on real
> PostgreSQL. It has never been deployed, has not been tested with a hosted identity provider, and
> has had no independent security review. See [Security limitations](#security-limitations).

## Project identity

A building with many tenants depends on its party walls. Each tenant has one door, the corridor is
controlled, and a mistake in one unit does not open the next. TenentisOS applies that plan to
software: the tenants share one database, and the walls between them are explicit, enforced and tested.

| Question | Answer |
|---|---|
| **What it is** | A TypeScript library, a reference HTTP API, and tools that attack and audit tenant isolation |
| **Who it is for** | Teams that build SaaS or internal platforms where customers share a PostgreSQL database |
| **What it is not** | A CRM, a billing system, a hosted service or a certification |
| **Version** | 0.1.0, described here as it is on `main` |
| **Maintainer** | Kauan Oliveira ([@kauand3v](https://github.com/kauand3v)) |

The `v1.0.0` tag marks the original empty scaffold of this repository. It is not a newer version.

## Product overview

**The purpose of TenentisOS is to prevent one tenant from accessing another tenant's data, even when
application logic, database access or an authorization check is wrong.**

It does this with independent layers. The application decides who may enter a tenant. PostgreSQL then
limits what each transaction can reach, whatever the query says. A third layer, the assurance tools,
attacks the first two in CI and reports exactly what held.

That is a design goal backed by tests, not a guarantee for every deployment. The
[limitations](#security-limitations) state where it ends.

## Why tenant isolation matters

In a shared database, the distance between two customers is often a single `WHERE tenant_id = ...`.
One forgotten filter, one trusted header or one reused connection can show a customer someone else's records.
Ordinary tests rarely notice, because the feature still works for the tenant that tests it.

| Common mistake | What TenentisOS does about it |
|---|---|
| A query forgets the tenant filter | Row-Level Security returns only the current tenant's rows |
| The client sends another tenant's id | The id is only a selector. An active membership decides |
| A pooled connection keeps the previous tenant | Context ends with the transaction, and every connection is checked before use |
| A foreign key points into another tenant | Keys include the tenant, so the reference is rejected |
| A migration weakens a policy | The migration guard compares the database before and after |

## Core security principles

1. **Identity is verified, never declared.** Tenant headers such as `X-Tenant-Id` are not read.
2. **Membership grants access.** A valid token alone opens nothing.
3. **The database enforces the boundary again.** Application code is assumed to contain mistakes.
4. **No context means no data.** Missing context matches no rows. Malformed context raises an error.
5. **Each credential does one job.** Runtime, authorization, provisioning and migration use separate roles.
6. **Claims need evidence.** A check that had nothing to test counts as incomplete, never as passed.

## Verified badges

Each badge points to something you can check. There are none for compliance, certification or production use.

| Badge | What it is based on |
|---|---|
| [![tenant-security](https://github.com/kauand3v/tenentis-os/actions/workflows/tenant-security.yml/badge.svg?branch=main)](https://github.com/kauand3v/tenentis-os/actions/workflows/tenant-security.yml?query=branch%3Amain) | Live result of the [workflow](.github/workflows/tenant-security.yml) on `main` |
| [![Version](https://img.shields.io/github/package-json/v/kauand3v/tenentis-os?style=flat-square&label=version&labelColor=121715&color=1F9D6B)](package.json) | Read live from [`package.json`](package.json) |
| [![PostgreSQL 14 to 18 tested](https://img.shields.io/badge/PostgreSQL-14%20to%2018%20tested-1F9D6B?style=flat-square&labelColor=121715&logo=postgresql&logoColor=white)](docs/testing.md#postgresql-versions) | CI jobs `gate` (16) and `postgres-versions` (14, 15, 17, 18) |
| [![PgBouncer transaction mode tested](https://img.shields.io/badge/PgBouncer-transaction%20mode%20tested-1F9D6B?style=flat-square&labelColor=121715)](docs/pgbouncer.md) | CI job `pgbouncer`, with PgBouncer 1.26 |
| [![373 tests](https://img.shields.io/badge/tests-373%20in%20three%20suites-1F9D6B?style=flat-square&labelColor=121715&logo=vitest&logoColor=white)](docs/testing.md) | 194 unit, 128 tenant security, 51 assurance |
| [![Docker Compose for development](https://img.shields.io/badge/Docker%20Compose-development%20only-1F9D6B?style=flat-square&labelColor=121715&logo=docker&logoColor=white)](docker-compose.yml) | CI job `docker-quickstart` runs it on a clean machine |
| [![Node.js 22.18 or newer](https://img.shields.io/badge/Node.js-22.18%20or%20newer-1F9D6B?style=flat-square&labelColor=121715&logo=nodedotjs&logoColor=white)](package.json) | `engines` in `package.json`. CI uses Node.js 22 |
| [![TypeScript 5.9](https://img.shields.io/badge/TypeScript-5.9%20strict-1F9D6B?style=flat-square&labelColor=121715&logo=typescript&logoColor=white)](tsconfig.json) | `devDependencies` and `tsconfig.json` |
| [![Status: pre-production](https://img.shields.io/badge/status-pre--production-8F9B96?style=flat-square&labelColor=121715)](docs/production-readiness.md) | [Production readiness review](docs/production-readiness.md) |
| [![License: proprietary](https://img.shields.io/badge/license-proprietary-8F9B96?style=flat-square&labelColor=121715)](LICENSE) | [`LICENSE`](LICENSE) |
| [![Security reports: not in public issues](https://img.shields.io/badge/security%20reports-not%20in%20public%20issues-8F9B96?style=flat-square&labelColor=121715)](#security-reporting) | [`CONTRIBUTING.md`](CONTRIBUTING.md) |

## Visual demonstration

### Where a request is stopped

<p><img src="docs/assets/tenant-boundary.svg" width="100%" alt="Three walls: identity, membership and row policy. Alice opens tenant A and gets 200 with only A rows. A query that forgets the tenant filter still returns only A rows and zero rows of B. Alice opens tenant B and is refused with 403 at membership. A request without a token is refused with 401 at identity."></p>

*Illustration with a fictional user. The integration tests check each of these outcomes.*

### The isolation demo

<p>
<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/isolation-demo-still.webp">
  <img src="docs/assets/isolation-demo.webp" width="100%" alt="Terminal output of pnpm demo:isolation. Thirteen isolation properties pass, and the last line reads 13/13 properties held.">
</picture>
</p>

*Real results from 0.1.0 at commit `e89e40a` on PostgreSQL 16, with synthetic tenants. The recording is
rebuilt from the saved output: the timing is edited, and the evidence under each line is left out.*

Run it yourself with [three commands](#quick-start). Each line then shows what was observed, for example:

```text
[PASS] Tenant A cannot insert rows into Tenant B
       body tenant_id ignored (row landed in A, B rows: ["B-contact-1"]); raw SQL insert as
       tenentis_app -> 42501 new row violates row-level security policy for table "contacts"
```

## Key capabilities

| Capability | What you get | State |
|---|---|---|
| **Tenant isolation** | Row-Level Security with `FORCE`, tenant-bound keys, context limited to one transaction | Implemented |
| **Authorization** | Active membership in an active tenant, four ordered roles, a permission per operation | Implemented |
| **OIDC authentication** | Verification of JWT access tokens from one OpenID Connect provider | Partial: tested with local issuers only |
| **Production startup gate** | Refuses to start without OIDC and verified database TLS | Implemented |
| **Audit trail** | Append-only events, written in the same transaction as the change | Implemented |
| **Isolation assurance** | Policy analyzer, attack simulator, migration guard and evidence report | Implemented |
| **Signed background jobs** | Tenant context carried across a queue and checked again when the job runs | Partial: no queue, worker or replay protection |
| **Extension fields** | Typed custom fields per tenant with validated filters | Partial: no versioning of field definitions |
| **Module contract** | A pattern for building product modules, with one reference module, `contacts` | Partial: modules do not register migrations |

## System architecture

TenentisOS runs inside your application process. It is one package with two runtime dependencies,
`pg` and `jose`, and no web framework.

```mermaid
%%{init: {"theme": "base", "themeVariables": {"primaryColor": "#0A4A33", "primaryTextColor": "#F0F4F2", "primaryBorderColor": "#3CC890", "lineColor": "#7F8E87", "textColor": "#F0F4F2", "clusterBkg": "#0B0E0D", "clusterBorder": "#5F6D67", "titleColor": "#F0F4F2", "edgeLabelBackground": "#2B3431", "actorBkg": "#0A4A33", "actorBorder": "#3CC890", "actorTextColor": "#F0F4F2", "actorLineColor": "#5F6D67", "signalColor": "#BCC6C1", "signalTextColor": "#F0F4F2", "sequenceNumberColor": "#0B0E0D", "labelBoxBkgColor": "#2B3431", "labelBoxBorderColor": "#8F9B96", "labelTextColor": "#F0F4F2", "loopTextColor": "#F0F4F2"}}}%%
flowchart TB
  client["Client application"]
  idp["OIDC provider<br/>NOT VALIDATED with a hosted one"]

  subgraph process["Application process"]
    direction TB
    http["HTTP API<br/>node:http reference server"]
    boundary["Tenant boundary<br/>fixed order of checks"]
    verifier["Identity<br/>OIDC token verifier<br/>PARTIAL"]
    authorizer["Authorization<br/>membership, role, permission"]
    tx["Tenant transaction<br/>context, leak check, timeouts"]
    module["Module code<br/>receives a TenantScope only"]
    audit["Audit event<br/>same transaction"]
    limits["Rate limits, metrics, tracing<br/>PLANNED"]
  end

  pool["PgBouncer, optional<br/>transaction mode"]
  db[("PostgreSQL<br/>14 to 18<br/>FORCE RLS, composite keys,<br/>append-only audit")]

  client --> http --> boundary
  boundary --> verifier
  verifier -. "signing keys" .-> idp
  boundary --> authorizer
  boundary --> tx --> module --> audit
  limits -.- http
  authorizer -- "tenentis_authz" --> pool
  tx -- "tenentis_app" --> pool
  pool --> db

  linkStyle default stroke:#7F8E87,color:#F0F4F2
  classDef done fill:#0A4A33,stroke:#3CC890,color:#F0F4F2
  classDef partial fill:#2B3431,stroke:#3CC890,color:#F0F4F2,stroke-dasharray:6 4
  classDef planned fill:#121715,stroke:#8F9B96,color:#BCC6C1,stroke-dasharray:2 4
  classDef outside fill:#121715,stroke:#BCC6C1,color:#F0F4F2
  class http,boundary,authorizer,tx,module,audit,pool,db done
  class verifier partial
  class limits,idp planned
  class client outside
  style process fill:#0B0E0D,stroke:#5F6D67,color:#F0F4F2
```

| Style | Meaning |
|---|---|
| Solid green | Implemented and tested |
| Dashed green, `PARTIAL` | Works, with a stated gap |
| Dotted grey, `PLANNED` | Not on `main` |
| Dotted grey, `NOT VALIDATED` | Supported by design, never tested |

More: [architecture overview](docs/architecture/overview.md) and [module guide](docs/architecture/modules.md).

## Tenant isolation model

The tenant id in the route is a request, not proof. It becomes a tenant context only after identity,
membership and permission have been checked. Application code cannot build that context from a plain id.

```mermaid
%%{init: {"theme": "base", "themeVariables": {"primaryColor": "#0A4A33", "primaryTextColor": "#F0F4F2", "primaryBorderColor": "#3CC890", "lineColor": "#7F8E87", "textColor": "#F0F4F2", "clusterBkg": "#0B0E0D", "clusterBorder": "#5F6D67", "titleColor": "#F0F4F2", "edgeLabelBackground": "#2B3431", "actorBkg": "#0A4A33", "actorBorder": "#3CC890", "actorTextColor": "#F0F4F2", "actorLineColor": "#5F6D67", "signalColor": "#BCC6C1", "signalTextColor": "#F0F4F2", "sequenceNumberColor": "#0B0E0D", "labelBoxBkgColor": "#2B3431", "labelBoxBorderColor": "#8F9B96", "labelTextColor": "#F0F4F2", "loopTextColor": "#F0F4F2"}}}%%
flowchart TB
  req["Request for<br/>tenant B"] --> q1{"Valid<br/>token?"}
  q1 -- no --> r401["401"]
  q1 -- yes --> q2{"Active member<br/>of active tenant B?"}
  q2 -- no --> r403["403<br/>same answer for<br/>unknown tenants"]
  q2 -- yes --> q3{"Role allows<br/>the operation?"}
  q3 -- no --> r403
  q3 -- yes --> tx["Transaction<br/>bound to B"]
  tx --> rls{"Row belongs<br/>to B?"}
  rls -- yes --> ok["Row is visible"]
  rls -- "no, on read" --> none["No row, 404 by id"]
  rls -- "no, on write" --> err["Write rejected"]

  linkStyle default stroke:#7F8E87,color:#F0F4F2
  classDef pass fill:#0A4A33,stroke:#3CC890,color:#F0F4F2
  classDef stop fill:#121715,stroke:#F0F4F2,color:#F0F4F2
  classDef step fill:#2B3431,stroke:#8F9B96,color:#F0F4F2
  class tx,ok pass
  class r401,r403,none,err stop
  class req,q1,q2,q3,rls step
```

*Everything in this diagram is implemented and covered by tests.*

Every module table gets the same policy from one function, `apply_tenant_isolation`:

```sql
CREATE POLICY tenant_isolation ON <table> FOR ALL TO tenentis_app
  USING      (tenant_id = tenentis.current_tenant_id())
  WITH CHECK (tenant_id = tenentis.current_tenant_id());
```

### Pooled connections

<p><img src="docs/assets/pooled-connection.svg" width="100%" alt="One pooled connection serves three transactions, for tenants A, B and A. The tenant context exists only between BEGIN and COMMIT. Between transactions it is empty, so a query there matches no rows."></p>

Before each transaction sets its context, it checks the connection for leftovers. If it finds any, it clears
them on the server, discards the connection and fails the request. This also works behind PgBouncer, where
closing the client does not close the server connection.

## Authentication and authorization

```mermaid
%%{init: {"theme": "base", "themeVariables": {"primaryColor": "#0A4A33", "primaryTextColor": "#F0F4F2", "primaryBorderColor": "#3CC890", "lineColor": "#7F8E87", "textColor": "#F0F4F2", "clusterBkg": "#0B0E0D", "clusterBorder": "#5F6D67", "titleColor": "#F0F4F2", "edgeLabelBackground": "#2B3431", "actorBkg": "#0A4A33", "actorBorder": "#3CC890", "actorTextColor": "#F0F4F2", "actorLineColor": "#5F6D67", "signalColor": "#BCC6C1", "signalTextColor": "#F0F4F2", "sequenceNumberColor": "#0B0E0D", "labelBoxBkgColor": "#2B3431", "labelBoxBorderColor": "#8F9B96", "labelTextColor": "#F0F4F2", "loopTextColor": "#F0F4F2"}}}%%
sequenceDiagram
  autonumber
  participant C as Client application
  participant P as OIDC provider
  participant T as TenentisOS API
  participant D as PostgreSQL

  rect rgb(11, 14, 13)
  C->>P: Login (authorization code + PKCE)
  P-->>C: JWT access token
  C->>T: Request with Bearer token
  T->>P: Fetch signing keys (cached 10 minutes)
  P-->>T: Public keys
  T->>T: Check signature, algorithm, issuer, audience, expiry
  T->>D: Look up subject, tenant and membership (tenentis_authz)
  D-->>T: Role, or no access
  T->>T: Check the permission for this operation
  opt Request has a body
    T->>T: Read the JSON body, at most 64 KiB
    T->>T: Repeat steps 6 to 9
  end
  T->>D: Run the operation in a tenant transaction (tenentis_app)
  T-->>C: Response
  end
```

| Part of the flow | State |
|---|---|
| Token verification, membership and permission checks | Implemented, tested with local issuers |
| Login, sessions, token refresh and logout | Not provided. They belong to your client application |
| Auth0, Entra ID, Keycloak, Okta or another hosted provider | **Not validated** |

**Roles are ordered:** `viewer`, `member`, `admin`, `owner`. Each operation declares the lowest role that may
use it. Roles, scopes and tenant claims inside the token are ignored.

**Revocation applies to the next request.** Membership, tenant and subject status are read from the
database every time, and again after a body has arrived, so a slow upload cannot outlive a revoked membership.
A transaction that is already running is not interrupted, and the token itself stays valid until it expires.

Setup and token rules: [authentication guide](docs/authentication.md).

## PostgreSQL and database security

```mermaid
%%{init: {"theme": "base", "themeVariables": {"primaryColor": "#0A4A33", "primaryTextColor": "#F0F4F2", "primaryBorderColor": "#3CC890", "lineColor": "#7F8E87", "textColor": "#F0F4F2", "clusterBkg": "#0B0E0D", "clusterBorder": "#5F6D67", "titleColor": "#F0F4F2", "edgeLabelBackground": "#2B3431", "actorBkg": "#0A4A33", "actorBorder": "#3CC890", "actorTextColor": "#F0F4F2", "actorLineColor": "#5F6D67", "signalColor": "#BCC6C1", "signalTextColor": "#F0F4F2", "sequenceNumberColor": "#0B0E0D", "labelBoxBkgColor": "#2B3431", "labelBoxBorderColor": "#8F9B96", "labelTextColor": "#F0F4F2", "loopTextColor": "#F0F4F2"}}}%%
flowchart LR
  subgraph runtime["Application process"]
    app["Tenant work<br/>up to 10 connections"]
    authz["Membership check<br/>up to 5 connections"]
  end
  subgraph ops["Operator commands"]
    admin["Provisioning"]
    mig["pnpm db:migrate"]
    boot["pnpm db:bootstrap"]
  end
  pgb["PgBouncer, optional<br/>transaction mode"]
  subgraph pg["PostgreSQL, schema tenentis"]
    mod[("Module tables<br/>one tenant per transaction")]
    core[("Tenants, subjects,<br/>memberships")]
    log[("Audit events<br/>append-only")]
    ddl["Schema and policies"]
  end

  app -- "tenentis_app" --> pgb
  authz -- "tenentis_authz" --> pgb
  pgb --> mod
  pgb --> log
  pgb -- "read only" --> core
  admin -- "tenentis_admin" --> core
  admin -- "append" --> log
  mig -- "tenentis_migrator" --> ddl
  boot -- "superuser" --> ddl

  linkStyle default stroke:#7F8E87,color:#F0F4F2
  classDef node fill:#0A4A33,stroke:#3CC890,color:#F0F4F2
  classDef op fill:#2B3431,stroke:#BCC6C1,color:#F0F4F2
  class app,authz,pgb,mod,core,log,ddl node
  class admin,mig,boot op
  style runtime fill:#0B0E0D,stroke:#5F6D67,color:#F0F4F2
  style ops fill:#0B0E0D,stroke:#5F6D67,color:#F0F4F2
  style pg fill:#0B0E0D,stroke:#5F6D67,color:#F0F4F2
```

*Everything in this diagram is implemented. PgBouncer is tested in transaction mode with versions 1.22 and 1.26.*

| Role | Can | Cannot |
|---|---|---|
| `tenentis_app` | Work on module tables through RLS, append audit events | Bypass RLS, change the schema, change tenants or memberships |
| `tenentis_authz` | Read tenants, subjects and memberships | Write anything, read module data |
| `tenentis_admin` | Create and update tenants, subjects and memberships | Read or write module data |
| `tenentis_migrator` | Own and change the schema | Read tenant rows, change audit events |

None of the four is a superuser or has `BYPASSRLS`. The superuser is used once, for bootstrap, and never by the application.

**Migrations** run in order under a lock, each in its own transaction and recorded with a checksum. The runner stops if an
applied file was changed or is missing. Migrations only go forward.

More: [data model](docs/architecture/multi-tenancy.md), [privilege model](docs/architecture/security.md) and
[PgBouncer requirements](docs/pgbouncer.md).

## Security controls

| Area | Control on `main` | State |
|---|---|---|
| SQL | A tagged template turns every value into a bind parameter. A guard rejects session changes and DDL in tenant work | Implemented. The guard is a text check, not a sandbox |
| Requests | JSON only, at most 64 KiB. The caller is authorized before the body is read | Implemented |
| Errors | One `403` answer for foreign, unknown and malformed tenant ids. No internal details | Implemented |
| Connections | Limited pools, 5 s wait for a connection, 30 s statement timeout | Implemented, but tenants share the pools |
| Database outage | `503` when no tenant work began. No automatic retries. A result means PostgreSQL committed | Implemented |
| Audit | Triggers reject update, delete and truncate | Implemented. No retention or export |
| Request log | One JSON line per request, without tokens, headers or bodies | Implemented. No metrics or alerts |
| Startup | OIDC, https issuer and `sslmode=verify-full` required in production | Implemented |
| Rate limiting | None on `main`. Limit requests at your proxy | **Planned** |
| Encryption at rest | Cannot be checked by the application. The operator must prove it | **Not validated** |
| File uploads | No file upload or storage exists | Not present |

The [threat model](docs/architecture/threat-model.md) lists each threat, its control, the test that would notice
its removal, and the risks that remain open.

## Installation

You need Node.js 22.18 or newer with Corepack, Docker with Compose v2, and `bash` with `curl` for the smoke test.

> [!NOTE]
> The repository is public for evaluation, and the software is proprietary. Any use beyond viewing needs a written
> agreement with the copyright holder. Read the [license](#license) first.

```bash
git clone https://github.com/kauand3v/tenentis-os && cd tenentis-os
corepack enable
pnpm install --frozen-lockfile
```

TypeScript runs directly on Node.js, so there is no build step.

## Quick start

See the isolation checks run against a disposable database:

```bash
pnpm env:init && set -a && . ./.env && set +a    # random credentials, for this machine only
docker compose up -d --wait                      # PostgreSQL for development and for tests
pnpm demo:isolation                              # 13 properties, with evidence for each
```

The demo creates two synthetic tenants, attacks the boundary over HTTP and with raw SQL, prints the
evidence and drops the database. It exits with an error if any property fails.

To try the API with your own requests, continue with [Docker deployment](#docker-deployment). Other paths are in the
[quickstart guide](docs/quickstart.md).

## Configuration

All settings are environment variables. `pnpm env:init` writes a local `.env` that Git ignores.

**`NODE_ENV` decides how strict the server is. Unset means production.** For local work, `.env` sets
`NODE_ENV=development`. Never set that on a deployed server, because it turns the production checks off.

| Variable | Purpose |
|---|---|
| `NODE_ENV` | `production` (also when unset), `development` or `test` |
| `TENENTIS_AUTH` | `oidc`, or `static` for development tokens. Production accepts only `oidc` |
| `TENENTIS_OIDC_ISSUER` | Exact issuer URL of your provider |
| `TENENTIS_OIDC_AUDIENCE` | The `aud` value that identifies this API |
| `TENENTIS_APP_DATABASE_URL` | Connection for tenant work, as `tenentis_app` |
| `TENENTIS_AUTHZ_DATABASE_URL` | Connection for membership checks, as `tenentis_authz` |
| `HOST`, `PORT` | Listen address. The default is `127.0.0.1:3000` |

Without a safe configuration, the server explains what is missing and does not open a port:

```text
tenentis server refused to start: insecure or incomplete configuration:
  - TENENTIS_AUTH must be "oidc" in production
  - TENENTIS_OIDC_ISSUER is required in production
  - TENENTIS_OIDC_AUDIENCE is required in production
  - TENENTIS_APP_DATABASE_URL is required in production
  - TENENTIS_AUTHZ_DATABASE_URL is required in production
```

In production, both database URLs also need `sslmode=verify-full`. Never give the API process the migrator,
admin or superuser URL. Every variable is described in the [configuration reference](docs/configuration.md).

## Docker deployment

> [!WARNING]
> The Compose file is for development and CI. It uses development tokens and binds its ports to
> `127.0.0.1`. The repository has no production deployment, and none has been tested.

After the [quick start](#quick-start), in the same shell, start the API behind PgBouncer:

```bash
export TENENTIS_API_DB_HOST=pgbouncer TENENTIS_API_DB_PORT=6432
docker compose --profile app --profile pgbouncer up -d --build --wait
./scripts/smoke-api.sh
```

If the image build stops with `SELF_SIGNED_CERT_IN_CHAIN`, your network inspects TLS. See
[troubleshooting](docs/troubleshooting.md).

The smoke test makes 11 checks. They include attempts to cross tenants, and a check that the image refuses to start without
configuration.

| Service | Local port | Purpose |
|---|---|---|
| `api` | 3000 | Reference API |
| `postgres` | 54329 | Development database |
| `postgres-test` | 54330 | Disposable server for tests and the demo |
| `pgbouncer` | 64329 | Pooler in front of `postgres` |
| `pgbouncer-test` | 64330 | Pooler in front of `postgres-test` |

A short-lived `setup` container creates the roles, runs the migrations and adds two sample tenants. Stop
everything with `docker compose --profile app --profile pgbouncer down`.

Endpoints: [API reference](docs/api.md). What a real deployment still needs: [deployment guidance](docs/deployment.md).

## Development environment

To run the API on your machine instead of in a container:

```bash
pnpm db:bootstrap    # create roles and schema, safe to repeat
pnpm db:migrate      # apply migrations
pnpm dev:seed        # sample tenants acme and globex, prints their ids
pnpm dev:serve       # http://127.0.0.1:3000
```

If the `api` container is running, stop it first or set another `PORT`.

```text
src/
  http/         request boundary and reference API
  identity/     token verifiers, membership, roles
  tenancy/      authorized context, provisioning
  db/           SQL builder, pools, tenant transaction, migrations
  assurance/    policy analyzer, attacks, migration guard, report
  audit/  jobs/  extensions/  modules/  config/  cli/  demo/
db/             role bootstrap and SQL migrations
tests/          unit, integration and assurance suites
docs/           guides, architecture and decision records
```

Read [`AGENTS.md`](AGENTS.md) before changing code. It holds the security rules that tests and the linter
enforce. More: [development setup](docs/guides/development/setup.md) and [troubleshooting](docs/troubleshooting.md).

## Testing and validation

```bash
pnpm test              # types, lint and all three suites
pnpm assurance gate    # attack two synthetic tenants and report what held
```

| Suite | Tests | What it covers |
|---|---|---|
| `pnpm test:unit` | 194 | Token rules, SQL guard, startup rules, order of checks |
| `pnpm test:tenant` | 128 | Cross-tenant attacks, roles, pooling, outages and TLS startup, on real PostgreSQL |
| `pnpm test:assurance` | 51 | Schemas broken on purpose, to prove that the tools notice |

The [`tenant-security`](.github/workflows/tenant-security.yml) workflow runs on every push and pull request:

| Job | Environment |
|---|---|
| `gate` | PostgreSQL 16: all suites, the demo and the assurance gate |
| `postgres-versions` | PostgreSQL 14, 15, 17 and 18: security and assurance suites |
| `pgbouncer` | Runtime roles through PgBouncer 1.26 in transaction mode |
| `docker-quickstart` | Containers, smoke test, security suite and demo on a clean machine |

The [last run on `main`](https://github.com/kauand3v/tenentis-os/actions/runs/52640390044), for commit `e89e40a`, passed. The
tests show that the listed scenarios held. They do not prove that no other path exists.

Details: [test matrix](docs/isolation-test-matrix.md) and [assurance tools](docs/assurance.md).

## Security limitations

**What the design cannot contain**

- An attacker who runs code or free SQL inside the API process can choose any tenant whose id they know. RLS
  limits what they can do there, but not which tenant they pick.
- Superusers, the migrator and admin credentials, and the identity provider are trusted.
- Timing and query statistics between tenants have not been examined.

**What is missing on `main`**

- Rate limits and quotas. One busy tenant can slow down the others.
- Metrics, tracing and alerts.
- A deployment reference, high availability and tested point-in-time recovery.
- Replay protection for background jobs. Handlers must be safe to run twice.
- An incident runbook.

**What has not been validated**

- Sign-in with any hosted identity provider.
- Encryption at rest, a managed database, or operation under real load.
- The whole system, by an independent security reviewer.

Before real customer data, read [production readiness](docs/production-readiness.md).

## Roadmap

No dates are promised. The states below describe the repository on 30 December 2026.

| Item | State |
|---|---|
| Isolation core, OIDC verifier, startup gate, assurance tools | On `main`, version 0.1.0 |
| Rate and connection limits, metrics, health checks, durable jobs, tenant lifecycle, idempotency keys | In development for 0.2.0, **not released** |
| Independent review of the 0.2.0 work | **Required before release, not done** |
| Test with a hosted identity provider | Planned |
| Rate limits shared by several servers, tenant data export | Not implemented, not scheduled |
| Tested production deployment | Planned. The 0.2.0 branch has an experimental reference |

### About the 0.2.0 branch

[`feat/v0.2.0-foundation`](https://github.com/kauand3v/tenentis-os/tree/feat/v0.2.0-foundation) is open for reading. Its CI
passes, and its package version is still 0.1.0. Two points matter to anyone evaluating it:

- **Rate limits count per server process.** With several servers, each one counts separately, so the
  effective limit grows with the number of servers.
- **Five high-severity findings are accepted, not resolved by review.** The migration guard reported them on migration
  `0005`. The author accepted them with written reasons. Nobody else has reviewed them yet.

See its [release readiness report](https://github.com/kauand3v/tenentis-os/blob/feat/v0.2.0-foundation/docs/v020/RELEASE_READINESS.md).

## Security reporting

Do not describe a vulnerability in a public issue. GitHub's private reporting form is **not enabled** on this
repository yet. Until it is, open an [issue](https://github.com/kauand3v/tenentis-os/issues) that only asks the
maintainer, [@kauand3v](https://github.com/kauand3v), for a private contact, without any technical detail.

In the private report, include the commit, the steps to reproduce and the impact you expect. Use synthetic data only, and leave out
credentials, tokens and customer data. There is no bug bounty and no guaranteed response time.

## Contributing

**External code contributions are not accepted at this time**, because no contribution and intellectual property policy
has been published. [Issues](https://github.com/kauand3v/tenentis-os/issues) with bug reports and questions are
welcome. See [`CONTRIBUTING.md`](CONTRIBUTING.md).

## License

**Proprietary. Copyright (c) 2026 Kauan Oliveira. All rights reserved.**

Public visibility is for evaluation only. It gives no right to use, copy, modify, distribute or host the code
without a written agreement. See [`LICENSE`](LICENSE) and [licensing](docs/licensing.md). Third-party
packages keep their own licenses.

For licensing or a pilot, contact [@kauand3v](https://github.com/kauand3v).

## Project links

| If you want to | Read |
|---|---|
| Evaluate the security design | [Privilege model](docs/architecture/security.md), [threat model](docs/architecture/threat-model.md), [test matrix](docs/isolation-test-matrix.md) |
| Judge how ready it is | [Production readiness](docs/production-readiness.md), [assurance priorities](docs/assurance-roadmap.md) |
| Run it | [Quickstart](docs/quickstart.md), [configuration](docs/configuration.md), [troubleshooting](docs/troubleshooting.md) |
| Connect an identity provider | [Authentication](docs/authentication.md) |
| Build on it | [`AGENTS.md`](AGENTS.md), [modules](docs/architecture/modules.md), [API reference](docs/api.md) |
| Operate it | [Deployment guidance](docs/deployment.md), [backup and recovery](docs/backup-and-recovery.md), [PgBouncer](docs/pgbouncer.md) |
| Understand past decisions | [Decision records](docs/adr/) |
