# Background jobs

Durable jobs stored in PostgreSQL (migration `0006`), executed by `pnpm worker`.

## How it works

1. A module calls `queue.enqueue(scope, { type, payload })` inside its tenant
   transaction. The job exists exactly when that transaction commits.
2. The role `tenentis_worker` hands out due jobs. It sees the queue of every
   tenant and nothing else: no contacts, no members, no audit events. It cannot
   create a job, change its tenant, author, type or payload, or mark it completed.
3. The worker checks the signature, the expiry, and that the envelope belongs to
   exactly this row. Then it looks up the author's membership again.
4. The handler runs as `tenentis_app` in the tenant's transaction. The first
   statement of that transaction marks the job as completed, if this worker still
   holds the lease. The handler's changes and the completion commit together.

## What is guaranteed

| Situation | Result |
|---|---|
| Changes in this database | Happen once, however often a job is delivered |
| Effects outside it (e-mail, another API) | At least once. Pass `jobId` along as the idempotency key |
| Worker process dies | The lease expires (5 minutes) and another worker takes the job |
| Handler runs longer than its lease | Its row lock keeps other workers away; it is not executed twice |
| Handler kills the process every time | Ends as `dead` after `maxAttempts` |
| Author lost access, role too low, tenant suspended, expired, invalid signature or input | `dead` at once, without running the handler (invalid input: as soon as the handler refuses it) |
| Any other failure | Repeated after 5 s, 10 s, 20 s and so on up to an hour, plus or minus 20 % |
| One tenant has a long backlog | Tenants take turns; within a tenant the oldest job goes first |
| Shutdown | No new jobs; running ones finish until the deadline, the rest return with their lease |

Order is not guaranteed: a repeated job runs after later ones.

## Dead jobs

Tenant administrators see them at `GET /v1/tenants/:tenantId/jobs?status=dead`,
with an error code and never the payload, and repeat them with
`POST .../jobs/:id/requeue`. The job is signed again and runs with the rights of
the administrator who asked, because its author may have left. The audit trail
records both.

## Keys and data

`TENENTIS_JOB_SIGNING_KEYS` holds one or more keys of at least 32 bytes, newest
first. The first signs, all are accepted. To rotate, put the new key in front and
remove the old one after the longest job lifetime (one day by default) plus the 30
days that dead jobs are kept, or accept that older dead jobs cannot be repeated.

The payload is **signed, not encrypted**. It is readable by whoever can read the
table, and it is in backups. It is removed when the job completes. Prefer ids to
personal data. Completed jobs are deleted after 7 days, dead ones after 30.

## Writing a job

```ts
export const handlers = {
  'invoices.send': { permission: P.write, handle: async (scope, payload, { jobId }) => { /* ... */ } },
};
await queue.enqueue(scope, { type: 'invoices.send', payload: { invoiceId }, dedupeKey: invoiceId });
```

`src/modules/contacts/jobs.ts` is a complete example. The reference worker runs
the handlers of the bundled module only; a product passes its own to `JobWorker`.
A worker leaves types it has no handler for, so new code can be deployed in steps.

## Why PostgreSQL and not a broker

| Option | For | Against, here |
|---|---|---|
| **Own table** (chosen) | Enqueue is part of the business transaction. RLS, roles, audit, erasure and backup already apply. No new service or dependency | We maintain it. Throughput is bounded by the primary database |
| `pg-boss`, `graphile-worker` | Mature, also transactional on PostgreSQL | They create and own their tables. Fitting tenant isolation, a role without tenant data, and the signed author into them means owning a fork of their schema |
| Redis with BullMQ | High throughput, many features | A second store. A crash between commit and enqueue loses the job, or an outbox table is needed, which is this table again |
| Managed or self-hosted queues (SQS, RabbitMQ) | Decoupling, scale | Same gap between commit and enqueue. Needs a provider or another service, and tenant isolation in the broker |
| Temporal and similar | Long workflows | Far more than any present need |

Move to a broker when measurements show that the queue hurts the database, or when
consumers are not part of this code base. `sealTenantJob` and `TenantJobRunner` are
transport-neutral and remain available for that.

## Limits

- No schedules (cron), no priorities, no workflows, no cancellation of a queued job.
- Polling once per second, so an idle queue starts a job up to a second late.
- The 64 KB body limit also limits what HTTP can enqueue; the table takes 256 KB.
- Handlers hold a transaction while they run. Do slow calls to other services in
  small jobs, not inside one long one.

## Observability

`tenentis_jobs_total{type,outcome}`, `tenentis_job_duration_seconds`,
`tenentis_jobs_backlog{state}` and `tenentis_jobs_oldest_due_seconds`, on the
worker's operations port. Alert when the oldest due job keeps getting older, or
when `dead` grows.

## Evidence

`tests/integration/job-worker.test.ts`: rollback of the enqueue, 40 jobs with 5
workers executed once each, starvation, retries without leftovers, lost access,
altered and swapped envelopes, key rotation, dead workers, slow handlers, a lease
lost before the start, shutdown, retention, the worker role with raw SQL, and the
whole path over HTTP. A dead worker is simulated by an expired lease in the table,
not by killing a machine.
