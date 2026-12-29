# Database reliability

## What happens when something goes wrong

| Event | Behaviour | Evidence |
|---|---|---|
| Database down or unreachable | Every request gets `503 database_unavailable` within the connect timeout (5 s). Service resumes by itself | `database-failure.test.ts` |
| Connection stalls | The client gives up after 35 s and destroys the connection | `database-failure.test.ts` |
| Pool exhausted | Waiting requests get `503` after the connect timeout, the metric counts them, and service resumes | `database-reliability.test.ts` |
| Deadlock, lock or statement timeout | Rolled back; `503 try_again` with `Retry-After` | `database-reliability.test.ts` |
| Backend dies inside a transaction | That operation fails, the process does not | `lost-connection.test.ts` |
| Connection lost during COMMIT | Outcome unknown. The caller gets `500` and must not assume either. Repeat with the same `Idempotency-Key` | Not reproduced in a test; the window is one round trip |
| Failover | Writes resume when the address points to the new primary | `scripts/recovery-drill.sh` |

The application never retries by itself.

## Migrations

- One runner at a time, each file in its own transaction, checksums, forward only.
- Waiting for a table lock ends after 10 s and rolls back, because a waiting
  migration blocks every later query on that table.
- `pnpm db:migrate --status` lists pending files (exit code 4 when there are some).
- `pnpm db:migrate --dry-run` applies them to the real data and rolls back. It takes
  the same locks as the real run.
- A missing database role produces the hint to run the bootstrap.

### Release order

Bootstrap, migrate, then new code. The other order fails: 0.2 code needs columns and
policies from `0004` and later. The reverse direction works: the test suite of 0.1.0
was run with 0.1.0 code on the 0.2 schema. 127 of 128 tests passed; the remaining one
creates its own file numbered `0004`, which now exists. So the code can be rolled back
without touching the schema.

`0005` adds triggers to `memberships` and columns to `tenants` and briefly takes
exclusive locks on them. Run it at a quiet moment.

## Operational checks

`pnpm db:check` reports schema version, primary or standby, invalid indexes,
unvalidated constraints, role attributes, timeouts, connect rights, transaction age,
connection use and long transactions, as `PASS`, `FAIL` or `INCOMPLETE`. A check that
cannot see what it needs is `INCOMPLETE`, never `PASS`: `tenentis_migrator` cannot
see other sessions, so "long transactions" normally ends that way.

## Drills

**Backup and restore** (`scripts/backup-drill.sh`): dump, restore, bootstrap, compare
rows, compare isolation guarantees, `db:check`. Passed.

**Failover** (`scripts/recovery-drill.sh`), one run on the development container:

| Measured | Value |
|---|---|
| Writes acknowledged before and after | 355 and 683 |
| Refused during the switch | 6 |
| Acknowledged and lost | 0 |
| Longest time without a successful write | 380 ms |

The promotion was immediate and by hand, on one machine, with an almost empty
database. A real failover adds the time to notice the failure and to move the
address. Replication was asynchronous, so another run may lose writes.

**Point-in-time recovery** (same script): base backup plus archived WAL, recovered to
a moment between two writes. The first was there, the second was not.

## RPO and RTO

Not claimed. They follow from decisions that are not made in this repository:

| Choice | Data that can be lost | Time to return |
|---|---|---|
| Daily `pg_dump` | Up to a day | Restore time; grows with the data |
| Base backup and WAL archive | Up to `archive_timeout` | Restore plus replay |
| Asynchronous standby | Usually seconds, not bounded | Detection plus promotion |
| Synchronous standby | None that was acknowledged | Detection plus promotion; slower writes |

Set targets, choose, and rehearse on production-sized data.

## Not done

- **High availability is not claimed.** There is no automatic failover, no leader
  election and no protection against two primaries.
- node-postgres connects to one host. Use an address that follows the primary: a
  managed endpoint, a proxy, or DNS with a short lifetime.
- No read replicas. Authorization has to read from the primary.
- No partitioning. `audit_events` grows without limit; see `PERFORMANCE.md`.
