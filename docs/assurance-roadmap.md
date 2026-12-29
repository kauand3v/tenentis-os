# Implementation priorities

State of the ten priorities in the assurance brief, and what comes next. Order
follows risk to tenant data first, then what a first customer needs.

| # | Priority | State | Remaining |
|---|---|---|---|
| 1 | Current-state audit | done | none |
| 2 | OIDC/JWT | implemented, local issuers only | test with the chosen hosted provider |
| 3 | Tenant context security | done, including a durable job queue | none planned |
| 4 | RLS policy analyzer | done | more proven policy shapes, driven by real schemas |
| 5 | Cross-tenant test harness | done | generated test rows for unknown schemas |
| 6 | CI gate | done, with 18 controls | first run of the 0.2 jobs on GitHub |
| 7 | Connection-pool tests | done, direct and PgBouncer transaction mode | other poolers |
| 8 | Migration guard | done | none planned |
| 9 | Observability | log, metrics, tracing hooks | alerts, once something collects them |
| 10 | Backup and recovery | restore, failover and point-in-time recovery rehearsed locally | the same on the chosen host |

## Next, in this order

1. **Review of 0.2 by a second person**, first the five accepted findings on migration `0005`.
2. **Hosted identity provider test.** Needs the owner's choice of provider.
3. **A real deployment** from the reference, with backups, collected metrics and alerts.
4. **Independent security review.**
5. **Tenant data export**, before the first offboarding.
6. **A shared store for rate limits**, when more than a few API processes run.
7. **Row generation for unknown schemas.** Today a customer's schema needs
   hand-written rows for the attack simulator. This is most of the effort of an
   assessment.
8. **One ORM adapter**, chosen by the first customer.
9. **Partitioning of `audit_events`**, before it reaches hundreds of millions of rows.

## Not planned

A dashboard, a hosted service, a security score, certification claims, support
for databases other than PostgreSQL.
