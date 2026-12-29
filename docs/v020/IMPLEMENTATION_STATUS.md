# Implementation status

States: **tested** (automated tests on real PostgreSQL), **rehearsed** (run by hand or by a script on a
development machine), **partial**, **not implemented**. Nothing here has run in production.

| Capability | State | Limit |
|---|---|---|
| Tenant isolation, roles, audit, migrations (0.1) | tested | |
| Access checked again inside the transaction | tested | |
| Structured log, metrics, health checks | tested | nothing collects them; no alerts |
| Tracing hooks | tested with the OpenTelemetry SDK | the bundled server has no exporter |
| Rate limits, overload protection | tested | per process |
| Graceful shutdown | tested, rehearsed in containers | |
| Tenant states, operator command | tested | operator name is not proven |
| Invitations and member management | tested | no e-mail delivery |
| Erasure after retention, anonymous subjects | tested | no data export; backups and logs not reached |
| Durable jobs and worker | tested | no schedules, priorities or cancellation |
| Idempotency keys, cursor pagination | tested | not for invitations |
| OpenAPI document, typed client | tested against each other | client not published |
| Migration status and dry run, `db:check` | tested | |
| Backup and restore, failover, point-in-time recovery | rehearsed | on one machine; no schedule |
| Benchmarks | rehearsed | one machine, no network |
| Reference deployment | rehearsed, **experimental** | not hosted anywhere |
| Assurance controls | tested, in the gate | [limits](ASSURANCE_EXPANSION.md#limits) |
| Sign-in with a hosted identity provider | **not validated** | local issuers only; needs an account |
| Encryption at rest | **not validated** | operator evidence |
| Distributed rate limits, quotas per tenant | not implemented | interface for a shared store exists |
| Tenant data export | not implemented | |
| High availability | not implemented | |
| Migration of stored extension fields | not implemented | |
| Independent security review | **not done** | |

What a release needs: [RELEASE_READINESS](RELEASE_READINESS.md).
