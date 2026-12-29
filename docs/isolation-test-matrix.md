# Isolation test matrix

What is tested, by which suite, and in which environment. Suites: **U** unit,
**T** `test:tenant`, **S** `test:assurance` (tools against schemas broken on
purpose), **G** `pnpm assurance gate`.

## Scenarios

| Scenario | T | G | S: the tool notices when it is broken |
|---|---|---|---|
| Read another tenant's rows, named or unfiltered | yes | every table | RLS disabled, open policy, view, materialized view |
| Update or move another tenant's rows, filtered and unfiltered | yes | every table | open UPDATE policy |
| Delete another tenant's rows, filtered and unfiltered | yes | every table | open DELETE policy |
| Insert for another tenant | yes | every table | open INSERT policy |
| Read, insert and delete without context | yes | every table | policy that opens on missing context |
| Malformed context | yes | every table | no |
| Switch tenant inside a transaction | yes | every table | tenant function that ignores the context |
| Reference another tenant's row | yes | every foreign key of a tenant table | foreign key without the tenant |
| Runtime role: disable RLS, add a policy, truncate, change role, `row_security` | yes | yes | BYPASSRLS, role membership, TRUNCATE grant |
| Owner reads tenant rows | yes | yes | FORCE removed |
| Connection reuse after commit, application error, database error | yes | direct and pooler | control scenario leaks on purpose |
| Reuse after a killed backend, a vanished client, leaked session context | yes | direct and pooler | same control |
| Named prepared statements and concurrent tenants | concurrent only | direct and pooler | same control |
| Another tenant in route or header | yes | yes | no |
| Interleaved requests, parallel queries, use after the transaction | partly | yes | no |
| Job: edited, wrong key, expired, revoked member | U for permission and keys | yes | no |
| Process survives a killed backend | yes | no | not applicable |
| Database down, or stalled: bounded 503, no details, recovery without a restart | yes | no | not applicable |
| Transaction cut off halfway: nothing stored, other tenant undisturbed | yes | no | not applicable |
| Failed statement whose error is ignored is not reported as saved | yes | no | not applicable |
| Free SQL as the runtime role: what it can and cannot reach | yes | context switch | not applicable |
| Migration weakens a guarantee | no | current migrations | 16 kinds of change |
| Code reaches the database outside a tenant transaction | no | source audit | U, fixture files |
| Undeclared table, role or grant, default privileges, preset tenant | no | analyzer, grant audit | yes |
| Every route: no credentials, stranger, lower role | main routes | every route | route that lets a lower role in |
| Unsafe production setting | yes | 12 settings | start-up check that forgets rules |
| Write without an audit event | no | source audit | fixture files |
| Member management: owner rules, invitations, raw SQL of the role | yes | grants only | not applicable |
| Erasure: one tenant only, not early, complete | yes | every table reachable | revoked grant |
| Durable jobs: once, after death of a worker, not after lost access | yes | signed envelope | not applicable |
| OIDC token checks | yes, local issuer | no | not applicable |

"No" in the last column means that no test breaks this on purpose to prove the
gate notices.

## Environments

Local results for 0.2 are in [RELEASE_READINESS](v020/RELEASE_READINESS.md), with the
number of tests and attempts for each PostgreSQL version and for PgBouncer. Results in
CI are in the workflow runs.

## Not tested

- A hosted identity provider, managed PostgreSQL services, other poolers
  (pgcat, Supavisor, RDS Proxy), PgBouncer session or statement mode.
- Logical replication, read replicas, partitioned tenant tables, foreign tables.
- ORMs. All statements use `pg` directly.
- Production volume, sustained load, planner behavior with many tenants.
- Timing side channels, and data copied outside PostgreSQL.
