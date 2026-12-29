# Tenentis OS: Agent and Developer Guide

> Read this before changing anything. It describes the code that actually
> exists and the security rules that every change must follow.
> Uma versão resumida em português das regras de segurança está no fim do arquivo.

## 1. What Tenentis OS is

Tenentis OS is a **reusable multi-tenant application foundation**: tenant
isolation, identity and membership boundaries, PostgreSQL Row-Level Security,
controlled JSONB extension fields, audit, and a module contract that products
build on. It is **not** a CRM, billing product or SaaS application, and it must
not grow business logic of its own beyond small reference modules.

It is independent of every other K3V Labs project. Do not import, depend on,
or copy code from InstallPass or any other repository.

## 2. What exists today (source of truth)

| Area | Location | Status |
|---|---|---|
| Role bootstrap (privileged, one-time) | `db/bootstrap/001_roles_and_database.sql`, `src/db/bootstrap.ts` | Implemented, tested |
| SQL migrations + runner | `db/migrations/*.sql`, `src/db/migrate.ts` | Implemented, tested |
| Transaction-local tenant context | `src/db/tenant-transaction.ts` | Implemented, tested |
| Parameterized SQL builder | `src/db/sql.ts` | Implemented, tested |
| Trusted principal interface | `src/identity/principal.ts` | Implemented, tested |
| Membership authorization (authz role) | `src/identity/authorizer.ts` | Implemented, tested |
| Roles and permissions | `src/identity/roles.ts` | Implemented, tested |
| Tenant provisioning (admin role, audited), `pnpm tenant` | `src/tenancy/provisioning.ts`, `src/cli/tenant.ts` | Implemented, tested |
| Invitations and member management (members role) | `src/tenancy/members.ts`, `invitation-acceptance.ts`, migration 0005 | Implemented, tested; no e-mail |
| Erasure of an archived tenant (eraser role) | `src/tenancy/erasure.ts`, migration 0005 | Implemented, tested; does not reach backups or logs |
| Audit events (append-only) | `src/audit/audit.ts`, migration 0001 | Implemented, tested |
| JSONB extension fields | `src/extensions/`, migration 0002 | Implemented (minimal), tested |
| Module contract | `src/modules/contract.ts` | Implemented, tested |
| Example module "contacts" | `src/modules/contacts/`, migration 0003 | Reference only, tested |
| Request boundary + node:http API | `src/http/` | Implemented, tested |
| OIDC access token verifier | `src/identity/adapters/oidc-token-verifier.ts`, `verifier-from-env.ts` | Implemented, tested with a local issuer; not tested with a hosted provider |
| Production startup gate | `src/config/runtime-mode.ts`, `src/config/startup-gate.ts` | Implemented, tested over real TLS; trusts `NODE_ENV`, cannot see encryption at rest |
| Dev-only token verifier | `src/identity/adapters/static-token-verifier.ts` | Dev/test only |
| Isolation evidence demo (`pnpm demo:isolation`) | `src/demo/isolation-evidence.ts`, `src/cli/demo-isolation.ts` | Demo only, tested |
| Isolation assurance tools (`pnpm assurance`) | `src/assurance/`, `src/cli/assurance.ts`, `assurance.config.json` | Implemented, tested, in CI |
| Durable background jobs, `pnpm worker` | `src/jobs/`, migration 0006 | Implemented, tested |
| Rate limits and overload protection | `src/limits/`, `src/http/server.ts` | Implemented, tested; per process, not distributed |
| Idempotency keys, cursors, OpenAPI, typed client | `src/http/`, `src/db/page.ts`, `src/client/`, migration 0007 | Implemented, tested |
| Log, metrics, readiness, tracing hooks | `src/observability/`, `src/http/health.ts` | Implemented, tested; nothing collects them |
| Backup, failover and recovery drills | `scripts/` | Local only |
| Reference deployment | `deploy/reference/` | Experimental, checked on one machine, never hosted |
| Benchmarks (`pnpm bench`) | `bench/` | Local comparison only |
| Local `.env` generator (`pnpm env:init`) | `src/cli/env-init.ts` | Dev only |
| Format and security-rule linter (`pnpm lint`) | `tools/lint.ts` | Implemented, in CI |
| Docker Compose: dev + test PostgreSQL, PgBouncer, setup, API | `docker-compose.yml`, `docker/` | Dev/CI only, tested in CI |
| PgBouncer transaction-mode compatibility | `src/db/pools.ts`, `src/db/tenant-transaction.ts` | Tested (gate through PgBouncer 1.22 and 1.26) |
| CI: gate, PostgreSQL 14-18, PgBouncer, Docker quickstart | `.github/workflows/tenant-security.yml` | Green on GitHub Actions |
| Login pages, sessions, token introspection | — | Not implemented |
| Brokers, AI platform, frontends, Kubernetes, Terraform | — | Not implemented |

The 206 empty placeholder files from the original scaffold were deleted (see
`docs/repository-inventory.md`; they remain in git history). Do not recreate
empty placeholders to make the repository look complete; add a component only
when there is a concrete need, tests, and a design note.

Stack (see `docs/adr/004-runtime-stack.md`): Node.js >= 22.18 running
TypeScript directly (type stripping), pnpm, PostgreSQL 14 to 18 (16 by
default), `pg`, `jose` (ADR 005), Vitest. No web framework. Keep dependencies minimal and justify each new one.

## 3. Mandatory security rules

These rules are not style preferences. A change that breaks one is a security
bug, whatever the tests say.

1. **Tenant identity never comes from the client.** Headers (`X-Tenant-Id`,
   `X-Organization-Id`, ...), body fields, cookies and query parameters are at
   most a *selector*. The only way to obtain a tenant context is
   `MembershipAuthorizer.authorize(principal, requestedTenantId)`, which checks
   an active membership of the verified subject in an active tenant.
   `authorizeSubject` makes the same check for a signed job, and accepts only a
   `VerifiedSubject`, never raw ids.
2. **Identity comes from a verified principal.** Only an authentication adapter
   implementing `PrincipalVerifier` creates a `TrustedPrincipal`, after
   verifying credentials. The core never parses tokens itself.
3. **Tenant context is transaction-local.** Use `withTenantTransaction`. It
   runs `BEGIN`, then `set_config('tenentis.tenant_id', $1, true)` (the `true`
   makes it local to the transaction), then your work, then `COMMIT` or
   `ROLLBACK`. Never use `SET`/`SET SESSION` for tenant state, never keep a
   checked-out connection across requests, never set context outside a
   transaction.
4. **Always parameterize SQL.** Use the `sql` tagged template (every
   interpolation becomes `$n`) or `client.query(text, values)` with constant
   text. Never build SQL by concatenating or interpolating runtime strings.
   Identifiers that vary must come from a fixed allow-list in code.
5. **Fail closed.** Missing context returns no rows and rejects writes;
   malformed context raises; unknown tenants, inactive memberships, suspended
   tenants and disabled subjects are rejected with a uniform 403.
6. **Keep the role boundaries.**
   - `tenentis_app`: runtime only; not superuser, not owner, no `BYPASSRLS`.
   - `tenentis_authz`: SELECT-only on tenants/subjects/memberships.
   - `tenentis_admin`: provisioning only; no access to module data.
   - `tenentis_members`: memberships and invitations of the current tenant only.
   - `tenentis_worker`: the job table only.
   - `tenentis_eraser`: operator only; one archived tenant after its retention.
   - `tenentis_migrator`: owns the schema; used only by `pnpm db:migrate`.
   - A superuser is used only by `pnpm db:bootstrap` and test setup.
   Never give an application process the migrator, admin, eraser or superuser URL.
7. **Every tenant-scoped table** has `tenant_id uuid NOT NULL DEFAULT
   tenentis.current_tenant_id()`, a composite primary key `(tenant_id, id)`,
   composite foreign keys `(tenant_id, parent_id)` to tenant-scoped parents,
   and `SELECT tenentis.apply_tenant_isolation('<table>')` (ENABLE + FORCE RLS +
   policy). FK checks bypass RLS, so single-column FKs to tenant rows are a
   cross-tenant leak.
8. **Modules get a `TenantScope`, nothing else.** No pools, no raw clients, no
   tenant parameters in module functions.
9. **Extension fields are validated.** Writes go through
   `validateCustomFields`; filters through `customFieldContainment`. Never
   accept arbitrary JSON paths, operators or nested documents from clients.
10. **Audit in the same transaction** as the change (`recordAuditEvent`).
    Never update or delete audit rows.
11. **No secrets in the repository.** Configuration comes from environment
    variables; `.env` is git-ignored; `.env.example` holds placeholders only.

### Secure patterns (copy these)

Request handling, transport-neutral:

```ts
import { TenantBoundary } from './src/http/boundary.ts';

const boundary = new TenantBoundary({ verifier, authorizer, appPool });

// requestedTenantId comes from the route, e.g. /v1/tenants/:tenantId/...
// It is only a selector: authorize() decides whether the caller may use it.
const request = { headers: req.headers, requestedTenantId: params.tenantId };
let ctx = await boundary.authorize(request, contactsModule.permissions.write);
const body = await readBody(req);           // only after authorization, outside the transaction
ctx = await boundary.authorize(request, contactsModule.permissions.write); // re-check: upload time is client-controlled
const result = await boundary.execute(ctx, (scope) => createContact(scope, body));
// boundary.run(request, permission, handler) authorizes and executes in one step when there is no body.
```

What `withTenantTransaction` does internally (do not re-implement it):

```ts
const client = await pool.connect();
try {
  await client.query('BEGIN');
  // (after checking the connection carries no leaked session context)
  await client.query(
    "SELECT set_config('tenentis.tenant_id', $1, true), set_config('tenentis.subject_id', $2, true), " +
      "set_config('statement_timeout', $3, true), set_config('idle_in_transaction_session_timeout', $4, true)",
    [ctx.tenantId, ctx.subjectId, '30s', '30s'], // ctx issued by MembershipAuthorizer only
  );
  const result = await work(scope);
  await client.query('COMMIT');
  return result;
} catch (error) {
  await client.query('ROLLBACK');           // connection destroyed if this fails
  throw error;
} finally {
  client.release();
}
```

Module data access:

```ts
export async function findByEmail(scope: TenantScope, email: string) {
  requirePermission(scope, contactsModule.permissions.read);
  return scope.db.query(sql`
    SELECT id, display_name FROM tenentis.contacts WHERE email = ${email}`);
  // no tenant_id filter needed for safety: RLS binds rows to the transaction's tenant
}
```

Background work goes through `JobQueue.enqueue(scope, ...)` in the transaction that
asks for it, and a handler for `JobWorker`. The worker checks the author's
membership again and runs the handler in `withTenantTransaction`. Do not start
work that outlives its request in any other way.

### Anti-patterns (never do this)

| Never | Why |
|---|---|
| `req.headers['x-tenant-id']` as the tenant | Client-controlled; anyone can switch tenants |
| `SET app.current_tenant_id = ...` / `SET tenentis.tenant_id` | Session scope survives `COMMIT` and leaks to the next pooled request |
| `"... WHERE id = '" + id + "'"` / template strings into SQL | SQL injection |
| Holding `req.dbClient` across middleware | Leaks connections and context on error paths |
| Running the app with the migrator/owner/superuser URL | Owners and superusers bypass or can disable RLS |
| `GRANT ... TO PUBLIC`, `BYPASSRLS`, `SECURITY DEFINER` without review | Silently widens access |

## 4. Working in this repository

```bash
pnpm install --frozen-lockfile
pnpm env:init                     # .env with random local-only values
set -a; . ./.env; set +a
docker compose up -d --wait       # dev PostgreSQL :54329, throwaway test server :54330
pnpm db:bootstrap                 # privileged, once per database
pnpm db:migrate                   # as tenentis_migrator
pnpm test                         # typecheck + lint + unit + tenant security gate + assurance tests
pnpm assurance gate               # isolation gate with an evidence report
```

`pnpm test:tenant` is the **required security gate**. It runs against real
PostgreSQL (never SQLite or mocks) using a fresh, throwaway database. Any change
to SQL, roles, policies, the tenant transaction, authorization, the HTTP
boundary or a module table must keep it green and add a test for the new
behavior. CI runs it on every push and pull request, on PostgreSQL 14 to 18 and
through PgBouncer (`.github/workflows/tenant-security.yml`). `pnpm lint` must
report 0 findings, and `pnpm assurance gate` must exit 0. A new tenant table
needs test rows in `src/assurance/disposable.ts`, or the gate reports it as not
tested (exit 3). A write without an audit event, a table the eraser cannot empty,
a route that lets a lower role in, and a regression test that is gone fail it too.
After fixing a security defect, add its test to `regressionTests`.
After changing a route, run `pnpm openapi`. Accept a deliberate lint exception only with an inline
`lint-allow: <reason>`, and an assurance finding only in `accepted` in
`assurance.config.json`, with a reason and an expiry date.

Adding a module: see `docs/architecture/modules.md`. In short: a migration
following rule 7, a `defineModule(...)` declaration, operations taking a
`TenantScope`, and integration tests proving cross-tenant isolation for the new
tables.

Changing the schema: add a new `db/migrations/NNNN_description.sql`. Never edit
an applied migration; the runner refuses changed checksums, missing applied
files and new files numbered below the latest applied one. The migration guard reports what
a new migration takes away; raise `migrationsReviewedThrough` only when a second person
reviewed it.

## 5. Contribution policy

Tenentis OS is proprietary (`LICENSE`). Only the copyright holder and
collaborators working under a written agreement change this repository;
external contributions are not accepted until a contribution and IP policy
exists (`CONTRIBUTING.md`). Do not copy third-party code into the repository
without checking its license.

- Code, identifiers and comments in English.
- Conventional Commits (`feat:`, `fix:`, `docs:`, `test:`...).
- Small, single-concern changes with tests and the commands used to verify them.
- Label status honestly: Implemented / Tested locally / Tested in CI /
  Requires deployment configuration / Not implemented. Passing tests do not
  mean production-ready.
- No real customer data, production credentials or unredacted logs, ever.

---

## Regras de segurança (resumo em português)

1. A identidade do tenant nunca vem do cliente (headers, body, query). Ela só
   existe depois de `MembershipAuthorizer.authorize`, que verifica uma
   associação ativa do sujeito autenticado em um tenant ativo.
2. A identidade do usuário vem de um `TrustedPrincipal` criado por um
   adaptador de autenticação que já verificou as credenciais.
3. O contexto do tenant é local à transação: use `withTenantTransaction`
   (`BEGIN` + `set_config(..., true)`). Nunca use `SET` de sessão.
4. SQL sempre parametrizado (template `sql` ou `query(texto, valores)`). Nunca
   concatene strings em SQL.
5. Falhe fechado: sem contexto não há linhas; contexto inválido gera erro.
6. Respeite os papéis: `tenentis_app` não é superusuário, não é dono de tabelas
   e não tem `BYPASSRLS`; migrações só com `tenentis_migrator`.
7. Tabelas por tenant: `tenant_id` obrigatório, chave `(tenant_id, id)`, FKs
   compostas e `tenentis.apply_tenant_isolation`.
8. `pnpm test:tenant` (PostgreSQL real) é obrigatório e deve continuar verde.
