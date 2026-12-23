# ADR 004: Runtime stack for the first implementation

Status: accepted

## Context

The existing README and AGENTS.md already named Node.js, TypeScript, PostgreSQL
and pnpm. They also named Express, Java workers, brokers, Python AI services and
Next.js frontends, none of which existed.

## Decision

| Choice | Reason |
|---|---|
| Node.js >= 22.18, TypeScript run directly (type stripping, `erasableSyntaxOnly`) | Already documented; no build step; `tsc --noEmit` for type checking |
| pnpm, single package | Already documented; workspaces only when a second package exists |
| PostgreSQL 16 | RLS, JSONB, `xid8`, `gen_random_uuid()` built in |
| `pg` (node-postgres) | Explicit transactions and parameterized queries, no ORM hiding the SQL |
| Plain SQL migrations + ~100-line runner | Reviewable SQL for policies and grants; checksums; no extra dependency |
| Vitest | Fast, TypeScript-native, project split between unit and security gate |
| `node:http` for the reference API | No framework dependency; `TenantBoundary` is transport-neutral |

Runtime dependency: `pg` only. Dev dependencies: `typescript`, `vitest`,
`@types/node`, `@types/pg`.

## Not adopted now

Express/Fastify, an ORM, node-pg-migrate, Turborepo, Java workers, brokers,
Redis, Qdrant, Next.js. Each needs a concrete consumer and its own ADR.

## Update (completion milestone)

The decision stands. Later verification added:

- PostgreSQL **14, 15, 16, 17 and 18** all pass the security gate (CI job
  `postgres-versions`); 16 stays the default in compose and the main CI job.
- PgBouncer in transaction mode is supported (see `docs/pgbouncer.md`). Pools
  therefore send no startup parameters.
- `jose` was added as the second runtime dependency (ADR 005).
- `pnpm lint` (`tools/lint.ts`, no dependency) checks formatting basics and
  tenant-security rules. A full formatter such as Prettier was not adopted.
