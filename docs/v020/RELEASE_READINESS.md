# Release readiness of 0.2.0

State of the branch `feat/v0.2.0-foundation` on 2026-12-29, based on commit `eb386ef`, which is
the content of `main` since the merge `e89e40a`. Unless stated otherwise, results are from one
development machine (4 cores, Docker). **`package.json` still says 0.1.0.** Nothing was
merged, tagged, published or deployed by this work.

## Verdict

**Ready for review as a release candidate. Not ready to be released yet, and not production-ready.**

Before the version is raised to 0.2.0:

1. The changed workflow has to run and pass on GitHub. It never ran.
2. Somebody other than the author has to review the change, first the five accepted findings on
   migration `0005` ([why](ASSURANCE_EXPANSION.md#result-for-this-version)).

## Criteria

| Criterion | State |
|---|---|
| Major new capabilities implemented | yes ([list](IMPLEMENTATION_STATUS.md)) |
| Existing functionality intact | yes; every value exported by 0.1 is still exported |
| All tests pass | locally yes, in CI not run |
| No security regression | none found; gate held on every version |
| Documentation matches | reviewed; the OpenAPI document is compared with the routes by a test |
| Migrations safe | rehearsed with existing rows; `0008` blocks writes to `contacts` while it builds indexes |
| API compatibility documented | yes ([migration guide](MIGRATION_GUIDE.md)) |
| Known limitations explicit | below |

## Results

| Check | Result |
|---|---|
| Types, lint | clean; 0 findings |
| Unit tests | 234 of 234 |
| `pnpm audit` | no known vulnerabilities |

| PostgreSQL | Security tests | Assurance tests | Gate |
|---|---|---|---|
| 14 | 229 of 229 | 66 of 66 | 240 of 240 held |
| 15 | 229 of 229 | 66 of 66 | 240 of 240 held |
| 16 | 229 of 229 | 66 of 66 | 240 of 240 held |
| 16 through PgBouncer | 229 of 229 | not run | 249 of 249 held |
| 17 | 229 of 229 | 66 of 66 | 240 of 240 held |
| 18 | 229 of 229 | 66 of 66 | 240 of 240 held |

| Operational check | Result |
|---|---|
| Quickstart from a clean copy, API through PgBouncer | 13 smoke checks passed, including a background job; demo 13 of 13 |
| `pnpm db:check` | 9 PASS, 1 INCOMPLETE (long transactions: the role cannot see other sessions) |
| Backup and restore drill | passed |
| Failover | 757 acknowledged writes, 0 lost, 6 refused, longest gap 420 ms with an immediate manual promotion |
| Point-in-time recovery | stopped between two writes, as asked |
| Reference deployment | 24 of 24 checks |
| 0.1 code on the 0.2 schema | 127 of 128; the other test creates its own migration `0004`, which now exists |
| Benchmarks | run; see [PERFORMANCE](PERFORMANCE.md) |
| Search for secrets in the change | none; no value of the local `.env` is in any file |

### Failures on the way

Two security tests failed once each on PostgreSQL 18. Both were tests that disturb each other in the
shared test database: one test file deleted the jobs of another, and one counted the people of
all files. They were fixed by a lock and by counting only their own rows. No product code was
involved. After that the whole suite ran three times each on 17 and 18 without a failure.

## Not validated

- Sign-in with a hosted identity provider. Local issuers only.
- Encryption at rest, a real deployment, a managed database, a real network.
- Hours of load, large tables, several API processes behind a load balancer.
- An OpenTelemetry backend, a Prometheus server, a web framework.
- Rotation of database passwords and job keys on a running system.

## Known limitations

- Rate limits count per process. There are no quotas.
- A compromised API process can choose any tenant. This is inherent to the design.
- Jobs have effects outside the database at least once, not exactly once.
- Revocation does not stop a transaction that is already running (30 s at most).
- No tenant data export, no e-mail delivery, no high availability.
- `audit_events` grows without limit.
- Filtering contacts by an extension field reads the whole tenant (about 50 ms with 200,000 contacts).
- Names of operators in the audit trail are typed, not proven.

Before real customer data, see [production readiness](../production-readiness.md).

## Risk of the change

About 155 files. The parts to read first: `src/db/tenant-transaction.ts` (membership check and order of
statements), migrations `0005` and `0006` (new roles and triggers), `src/http/server.ts`, and
`assurance.config.json` (accepted findings and exceptions).
