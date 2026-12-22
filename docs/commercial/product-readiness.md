# Product readiness

Assessed 2026-12-17 on branch `commercial/tenentis-first-offer` (base `main` at
`721c35b`), Node 22.23.5, pnpm 10.28.0, PostgreSQL 16.15.

## Installation and onboarding

| Item | Finding |
|---|---|
| Clean clone to evidence | **Measured:** `pnpm install --frozen-lockfile` ~1 s (warm store) then `pnpm demo:isolation` 0.9 s on local PostgreSQL 16. The docker compose path was not exercised here (no Docker daemon in this environment): **unverified**. |
| Clean clone to first working tenant (API) | 8 steps (`.env` with 4 role passwords + dev tokens, compose, install, bootstrap, migrate, seed, serve, curl). Works, but `.env.example` requires hand-editing every value and keeping passwords consistent across two places. Not timed. |
| Environment configuration | Explicit per-role URLs, no defaults (good for safety). No single "check my config" command. |
| Database bootstrap | Idempotent, re-asserts least privilege. Resets cluster-wide role passwords: documented. |
| Migrations | Checksummed, advisory-locked, migrator-only. Good. |
| Failure messages | Clear for missing env vars and wrong roles. The demo CLI adds messages for no server, old PostgreSQL, remote host. |
| Sample application | Reference `contacts` module + node:http API. Adequate for demo; not representative of a customer's ORM. |
| Lint / format / build scripts | **None exist** (no ESLint/Prettier config, no build step by design: Node type stripping). Baseline could only run typecheck + tests. |
| License | Proprietary, All Rights Reserved (`LICENSE`). Any use needs a written agreement; a source sale needs its own license terms (legal review). |

## Tenant security demonstration

`pnpm demo:isolation` (new) reproduces all requested properties with synthetic
data and prints evidence; 13/13 held on 2026-12-17. A negative control (RLS
disabled on `contacts`) produced 3/13 and exit 1. Covered by 4 new tests in the
security gate.

## Developer experience

| Area | Status |
|---|---|
| API stability | Pre-1.0 (`0.1.0`), exports in `src/index.ts`; no stability promise or changelog. |
| Module contract | Small and clear (`defineModule`, `TenantScope` only). Good. |
| Documentation | Accurate architecture/security docs; README still has a long "intended architecture" section, three links to nonexistent docs, and ~200 empty placeholder files that confuse evaluators. |
| Extension mechanism | Modules + JSONB fields; migrations in a single global folder (module-owned migrations not separated). |
| Error handling | Typed error taxonomy with stable codes; uniform 403. `pool.on('error', () => {})` swallows idle-client errors without logging (observability gap). |
| Type safety | Strict TS, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`. Good. |
| Observability | None (no structured logs, metrics, tracing hooks). |
| Upgrade strategy | Forward-only migrations; no versioning/publishing of the package. |
| Compatibility | Node >= 22.18 (type stripping), PostgreSQL 16 tested only, `pg` driver only. No ORM adapters (Prisma/Drizzle/TypeORM) — the biggest adoption gap for existing apps. |
| Dependencies | Minimal and pinned (`pg` runtime). Good. |

## Production gaps, by stage

| Gap | Local demo | Paid source product | Limited customer pilot (recommended offer) | Production deployments | Enterprise claims |
|---|---|---|---|---|---|
| Isolation evidence | Done | Done | Done (adapt per customer) | Required | Required + external audit |
| LICENSE decision | – | **Required** | Required (contract clause) | Required | Required |
| Clean README / remove placeholders | Nice | **Required** | Nice | – | – |
| OIDC/JWT adapter (`PrincipalVerifier`) | – | Required | **Not required** (customer keeps own auth) | Required | Required |
| ORM context adapters | – | Required (≥1) | Adapt per engagement | – | – |
| Session management | – | – | – | Required (by the product, not core) | Required |
| Secrets management | env vars | Document | Customer's | Required | Required |
| Deployment config | – | Example | – | Required | Required |
| Backups / recovery | – | – | Customer's | Required | Required + tested |
| Monitoring / logging hooks | – | Nice | – | Required | Required |
| Rate limiting | – | – | – | Required (at edge) | Required |
| Support / incident response | – | Defined terms | 30-day async (offer) | Required | SLA |
| Independent security review | – | Nice | – | Strongly advised | **Required** |
| Lint/format in CI | – | Required | Nice | – | – |

## OIDC decision

OIDC does **not** materially improve the first sale under the recommended
offer: the pilot works inside the customer's existing authentication. Build it
only when a buyer wants to build on Tenentis itself. Recommended strategy then:
a `JwtPrincipalVerifier` adapter (RS256/ES256 allow-list, JWKS fetch with
caching and key rotation, exact `iss` and `aud` match, `exp`/`nbf` with small
clock skew, `sub` -> `TrustedPrincipal.subject`), using one well-maintained
dependency (e.g. `jose`) after an ADR. It slots into `PrincipalVerifier`
without touching the authorizer, context or RLS layers, and must never read
tenant ids from token claims as authorization.
