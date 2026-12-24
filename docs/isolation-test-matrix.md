# Isolation test matrix

What is tested, by which suite, and in which environment. Suites: **U** unit,
**T** `test:tenant`, **S** `test:assurance` (tools against schemas broken on
purpose), **G** `pnpm assurance gate`.

## Scenarios

| Scenario | T | G | S: the tool notices when it is broken |
|---|---|---|---|
| Read another tenant's rows, named or unfiltered | yes | 6 tables | RLS disabled, open policy, view, materialized view |
| Update or move another tenant's rows, filtered and unfiltered | yes | 6 tables | open UPDATE policy |
| Delete another tenant's rows, filtered and unfiltered | yes | 6 tables | open DELETE policy |
| Insert for another tenant | yes | 6 tables | open INSERT policy |
| Read, insert and delete without context | yes | 6 tables | policy that opens on missing context |
| Malformed context | yes | 6 tables | no |
| Switch tenant inside a transaction | yes | 6 tables | tenant function that ignores the context |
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
| Undeclared table, role or grant | no | analyzer | yes |
| OIDC token checks | yes, local issuer | no | not applicable |

"No" in the last column means that no test breaks this on purpose to prove the
gate notices.

## Environments

Local results of 2026-12-23 for this change. T is 118 tests, S is 50.

| PostgreSQL | T | S | G |
|---|---|---|---|
| 14.25, 15.20, 17.12, 18.7, direct | 118 passed on each | 50 passed on each | 111 of 111 held on each |
| 16.16, direct | 118 passed | 50 passed | 111 of 111 held |
| 16.16, runtime roles through PgBouncer, transaction mode | 118 passed | not run | 120 of 120 held, direct and pooler |

Unit: 160 passed. Demo: 13 of 13. These results are for commit `c02bada`, on
which GitHub Actions also passed. Later changes added one unit test and one
assurance test; see the workflow runs for current results.

## Not tested

- A hosted identity provider, managed PostgreSQL services, other poolers
  (pgcat, Supavisor, RDS Proxy), PgBouncer session or statement mode.
- Logical replication, read replicas, partitioned tenant tables, foreign tables.
- ORMs. All statements use `pg` directly.
- Production volume, sustained load, planner behavior with many tenants.
- Timing side channels, and data copied outside PostgreSQL.
