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
