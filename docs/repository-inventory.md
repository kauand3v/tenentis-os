# Repository inventory and classification

Snapshot taken when the first vertical slice was implemented (branch
`feat/first-vertical-slice`, based on `main` at `8743066`). Before this work
the repository had 219 tracked files; 217 were empty (0 bytes) on every branch
and in every commit. Only `README.md` and `AGENTS.md` had content. The other
remote branch, `kauandias747474-hue-patch-1`, is an older state of `main` with
the same empty files plus a one-line `docker/init.sql`.

## Classification

### 1. Authoritative specifications

| File | Notes |
|---|---|
| `AGENTS.md` | Rewritten. Now the binding security rules and a map of the real code. |
| `docs/architecture/overview.md`, `security.md`, `multi-tenancy.md`, `modules.md` | Written from the implementation. |
| `docs/adr/001-rls-isolation.md`, `002-jsonb-dynamic-schema.md`, `004-runtime-stack.md` | Decisions taken in this milestone. |
| `db/bootstrap/*.sql`, `db/migrations/*.sql` | The schema, roles, grants and policies are specified by these files. |
| `tests/integration/*.test.ts` | Executable specification of the security guarantees. |

### 2. Outdated documentation

| File | Notes |
|---|---|
| `AGENTS.md` (previous version) | Described a scaffold, mandated `SET app.current_tenant_id` per request, read the tenant from `X-Tenant-Id`, and showed string-concatenated SQL in a Java worker. Replaced. |
| `README.md` sections "Technology direction", "Repository layout", "Roadmap" | Still describe the original broad design (Java workers, brokers, AI platform, frontends). Kept as direction, now clearly separated from the "Implemented today" section. The layout block lists `.env.example`, which had been deleted and is now re-added with placeholders. The README also links three docs (`docs/sentinelflux-design.md`, `docs/aws-deployment-reference.md`, `docs/shopify-connector-design.md`) that do not exist. |

### 3. Empty scaffolding (0 bytes, kept untouched)

These files contain nothing and specify nothing. They are left in place so this
change does not delete anything without the owner's decision. Recommendation:
delete them in a separate, reviewed commit, and recreate a component only when
it is actually built.

| Area | Count | Examples |
|---|---|---|
| `ai-platform/` | 42 | rag-engine, embeddings, model-hub, vector-store, ai-agents |
| `frontend/` | 42 | admin-portal, tenant-portal, shared-ui |
| `infrastructure/` | 37 | Kubernetes, Terraform, monitoring, Dockerfiles, CI stubs |
| `workers/` | 19 | Java audit/llm/notification/report workers |
| `src/` (legacy paths) | 15 | `src/api/**`, `src/core/**`, `src/schemas/**`, `src/security/**`, `src/db/connection.ts`, `src/db/migrations/20260614_init_rls_setup.ts`, `src/db/seeds/initial_tenants.ts`, `src/server.ts`, `src/utils/logger.ts` |
| `shared/` | 15 | types, constants, api-client |
| `tests/` (legacy) | 12 | `tests/e2e/**`, `tests/performance/**`, `tests/unit/schema_validation.spec.ts`, `tests/integration/rls_isolation.spec.ts` |
| `docs/` (remaining) | 12 | api-reference, deployment and AI guides, `adr/003-java-virtual-threads.md`, `architecture/diagrams/system-architecture.png` |
| `scripts/` | 8 | backup, deploy, migration, setup shell scripts |
| root / misc | 5 | `.vscode/launch.json`, `.vscode/settings.json`, `docker/init.sql`, `render.yaml`, `turbo.json` |

The legacy empty `src/` and `tests/` files are excluded from the test runner
(Vitest only collects `*.test.ts`) and type-check trivially.

Root files that were empty and are now real configuration because the
implementation needs them: `.gitignore`, `package.json`, `pnpm-workspace.yaml`,
`tsconfig.json`, `docker-compose.yml`.

### 4. Actual implementation

None before this milestone. Now: see the table in `AGENTS.md` section 2 and
`docs/architecture/overview.md`.

### 5. Proposed future functionality (not implemented)

- OIDC authentication adapter (issuer/audience/algorithm/expiry validation).
  Since implemented, see `docs/authentication.md`.
- Background workers with tenant context and a message broker.
- AI/RAG integrations, frontends, Kubernetes/Terraform deployment.
- Business modules (CRM, billing, documents, scheduling, assets).
- Advanced extension fields: required-field rollout, per-field indexes, schema
  version migration of stored values.
- SentinelFlux, Shopify connector and AWS reference designs mentioned in the README.

## Update: completion milestone (branch `commercial/tenentis-first-offer`)

- `README.md` was rewritten from scratch to describe only verified behavior.
  The old "Technology direction", "Repository layout" and broad roadmap
  sections, and the links to the three nonexistent design documents, were
  removed. Planned technologies (Java workers, brokers, AI, frontends) are now
  listed only as not implemented.
- New documentation: `docs/api.md`, `docs/configuration.md`, `docs/testing.md`,
  `docs/pgbouncer.md`, `docs/troubleshooting.md`, `docs/deployment.md`,
  `docs/licensing.md`. Updated: `docs/quickstart.md`,
  `docs/guides/development/setup.md`, `docs/architecture/overview.md`,
  `docs/architecture/security.md`, `docs/adr/004-runtime-stack.md`, `AGENTS.md`.
- New non-empty files: `docker/Dockerfile`, `docker/pgbouncer/entrypoint.sh`,
  `.dockerignore`, `scripts/smoke-api.sh`, `tools/lint.ts`,
  `src/cli/env-init.ts`, `tests/integration/migrations.test.ts`.
  `docker/no-extra-ca.pem` is intentionally empty (default for the optional
  build CA secret).
- The empty placeholder files listed above were left untouched in that milestone.

## Update: scaffold cleanup

On the owner's decision, all 206 tracked empty (0-byte) placeholder files were
deleted in one commit: `ai-platform/` (42), `frontend/` (42),
`infrastructure/` (37), `workers/` (19), `shared/` (15), legacy `src/` (15),
legacy `tests/` (12), `docs/` (11: empty ADR 003, API reference, guides and a
0-byte diagram), `scripts/` (8), `.vscode/` (2), `docker/init.sql`,
`render.yaml`, `turbo.json`. Before deleting, every build, test, Docker and
workflow configuration was checked: only `.dockerignore` named five of the
directories, and those lines were removed. Typecheck, lint, the unit tests and
the security gate passed afterwards. The files remain in git history.

Kept on purpose: `docker/no-extra-ca.pem`, the empty default for the optional
build CA secret.

The sections above are a historical record of the repository before cleanup.
