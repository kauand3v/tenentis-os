# Performance

Measured with `pnpm bench` (`bench/run.ts`) against a throwaway PostgreSQL 16 container.
Load generator, API and database share one machine and there is no real network, so
these numbers compare changes. They do not predict production capacity.

Every client waits for its answer before it sends the next request, which
understates latency under overload. Each line is one run of one second; differences
of 10 to 20 % between runs are noise. Token signature checks are not included in the
HTTP lines.

## What the measurements changed

| Finding | Before | After | Change |
|---|---|---|---|
| Newest 50 contacts of a tenant with 200,000 | 13/s, median 286 ms | 1,444/s, median 2.7 ms | Index `(tenant_id, created_at, id)`, migration `0008` |
| Contacts by e-mail in that tenant | 99/s, median 39 ms | 1,909/s, median 2.0 ms | Index `(tenant_id, email)`, migration `0008` |
| Empty jobs, one worker | 87/s | 880/s | Claim query locks row by row through the primary key instead of joining the queue |
| Filter by extension field | 76/s | 82/s | None. See below |

**The index on extension fields never worked.** 0.1.0 created a GIN index for
`custom_fields @>` and described it as serving that filter. Under row-level security
PostgreSQL evaluates an operator only after the policy unless it is marked
"leakproof", and `@>` for `jsonb` is not. The plan for `tenentis_app` never used the
index, also with sequential scans forbidden; the plan for a superuser did. `0008`
removes it. The filter reads all contacts of the tenant: 46 ms for 200,000. A tenant
that needs it fast on a large table needs a real column.

## Results after the changes

Machine: 4 x Intel(R) Xeon(R) Processor @ 2.30GHz, 16 GiB. Node.js v22.24.0. PostgreSQL 16.16, shared_buffers 1GB, synchronous_commit on.
Data: 2000 tenants with 50 contacts each, one tenant with 200,000, 200,000 audit events. 1 s per line after a 0.3 s warm-up. Milliseconds.

| Group | Operation | Clients | Per second | Median | p95 | p99 | Errors | Samples |
|---|---|---|---|---|---|---|---|---|
| direct | SELECT 1 (one round trip) | 1 | 7991 | 0.11 | 0.18 | 0.37 | 0 | 7992 |
| direct | authorization | 1 | 1519 | 0.61 | 0.93 | 1.18 | 0 | 1520 |
| direct | empty tenant transaction | 1 | 910 | 1.04 | 1.58 | 1.96 | 0 | 911 |
| direct | read one contact | 1 | 717 | 1.34 | 1.89 | 2.37 | 0 | 718 |
| direct | read one contact | 20 | 2679 | 7.26 | 10.44 | 12.61 | 0 | 2699 |
| direct | create a contact, with its audit event | 10 | 1610 | 6.02 | 9.12 | 10.08 | 0 | 1616 |
| direct | one audit event | 10 | 2337 | 4.05 | 6.88 | 8.52 | 0 | 2343 |
| 200k tenant | 50 contacts by name | 4 | 1350 | 2.85 | 4.2 | 5.26 | 0 | 1354 |
| 200k tenant | 50 contacts newest first | 4 | 1444 | 2.68 | 3.94 | 4.71 | 0 | 1448 |
| 200k tenant | 50 contacts by extension field | 4 | 82 | 46.62 | 69.59 | 77.4 | 0 | 85 |
| 200k tenant | 50 contacts by e-mail | 4 | 1909 | 2 | 3.08 | 4.17 | 0 | 1912 |
| 200k tenant | 50 contacts by name, after 40,000 rows | 4 | 1535 | 2.5 | 3.74 | 4.65 | 0 | 1536 |
| jobs | empty jobs, 1 worker with concurrency 10 | 1 | 880 | - | - | - | 0 | 1000 |
| pgbouncer | SELECT 1 (one round trip) | 1 | 6394 | 0.14 | 0.22 | 0.37 | 0 | 6395 |
| pgbouncer | authorization | 1 | 1501 | 0.64 | 0.91 | 1.09 | 0 | 1502 |
| pgbouncer | empty tenant transaction | 1 | 697 | 1.38 | 2.03 | 2.76 | 0 | 697 |
| pgbouncer | read one contact | 1 | 552 | 1.75 | 2.51 | 3.92 | 0 | 552 |
| pgbouncer | read one contact | 20 | 2668 | 7.35 | 9.85 | 11.56 | 0 | 2682 |
| pgbouncer | create a contact, with its audit event | 10 | 1348 | 7.06 | 11.17 | 14.3 | 0 | 1356 |
| http | GET one contact, 2000 tenants, app pool 2 | 50 | 758 | 65.13 | 76.81 | 80.27 | 0 | 797 |
| http | GET one contact, 2000 tenants, app pool 10 | 1 | 284 | 3.32 | 4.86 | 6.47 | 0 | 285 |
| http | GET one contact, 2000 tenants, app pool 10 | 10 | 1352 | 7.17 | 11.04 | 13.48 | 0 | 1359 |
| http | GET one contact, 2000 tenants, app pool 10 | 50 | 1569 | 31.13 | 43.38 | 51.32 | 0 | 1602 |
| http | GET one contact, 2000 tenants, app pool 10 | 150 | 2098 | 71.06 | 80.36 | 82.78 | 0 | 2213 |
| http | GET one contact, 2000 tenants, app pool 20 | 50 | 1547 | 30.75 | 46.37 | 51.86 | 0 | 1579 |

| App pool | Clients | Event loop delay p99 | Memory (whole process) |
|---|---|---|---|
| 2 | 50 | 2.8 ms | 185 MiB |
| 10 | 1, 10, 50, 150 | 1.6 ms | 190 MiB |
| 20 | 50 | 2.5 ms | 192 MiB |

| Query, tenant with 200k contacts | Plan | Execution |
|---|---|---|
| Contacts by name, first page | Limit / Incremental Sort / Index Scan using contacts_tenant_name_idx on contacts | 0.353 ms |
| Contacts by name, page in the middle | Limit / Incremental Sort / Index Scan using contacts_tenant_name_idx on contacts | 0.340 ms |
| Contacts, newest first | Limit / Index Only Scan Backward using contacts_tenant_created_idx on contacts | 0.070 ms |
| Contacts by extension field | Limit / Incremental Sort / Index Scan using contacts_tenant_name_idx on contacts | 45.796 ms |
| Contacts by e-mail | Limit / Sort / Index Scan using contacts_tenant_email_idx on contacts | 0.052 ms |
| Audit events, newest first | Limit / Incremental Sort / Index Scan Backward using audit_events_tenant_time_idx on audit_events | 0.364 ms |

## Reading them

- **The boundary costs round trips.** An empty tenant transaction is five: `BEGIN`,
  leak check, context, access check, `COMMIT`. At 0.11 ms each on this machine that is
  most of its 1.0 ms. With 1 ms between API and database it is about 5 ms, and an
  HTTP read with authorization about 7 ms. Keep them close to each other.
- The access check inside the transaction, new in 0.2, is one of the five. It closes
  the gap between authorization and use (B1), so it stays.
- **Pool size:** 2 connections halve the throughput, 20 add nothing over 10 on four
  cores. The default is 10. One process does about 1,500 to 2,000 small requests per
  second here; add processes, not connections.
- **PgBouncer** adds about 0.3 ms to an empty transaction. Use it when many processes
  would open too many connections, not to be faster.
- **Pages by cursor** cost the same after 40,000 rows as at the start.
- Memory includes the load generator. The event loop was never blocked for long.

## Not measured

A real network, replicas, hours of load, tables larger than memory, more than 2,001
tenants, growth of `audit_events` beyond 200,000 rows, OIDC verification, and
anything on other PostgreSQL versions.

`audit_events` is never deleted. The newest events stay fast, but the table grows
for ever. Plan partitioning by time before it reaches hundreds of millions of rows.
