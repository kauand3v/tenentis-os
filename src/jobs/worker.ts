import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { sql } from '../db/sql.ts';
import { withTenantTransaction } from '../db/tenant-transaction.ts';
import { AuthorizationError, TenentisError } from '../errors.ts';
import type { SubjectAuthorizer } from '../identity/authorizer.ts';
import { createVerifiedSubject } from '../identity/principal.ts';
import { roleGrants } from '../identity/roles.ts';
import type { TenentisMetrics } from '../observability/instruments.ts';
import type { Logger } from '../observability/logger.ts';
import { traced, type Tracing } from '../observability/tracing.ts';
import { JobRejectedError, openEnvelope, type JobHandler } from './tenant-job.ts';

/**
 * Executes jobs from the PostgreSQL queue.
 *
 * Handing out: `tenentis_worker` takes due jobs with SKIP LOCKED, one per tenant
 * in turn, so a tenant with a long backlog does not starve the others. Each job
 * gets a lease. If this process dies, the lease expires and another worker
 * takes the job.
 *
 * Execution: as `tenentis_app`, after checking the signature and the author's
 * membership again. The first statement of the tenant transaction marks the job
 * as completed, if this worker still holds the lease. The handler's changes and
 * the completion commit together, so the changes in this database happen exactly
 * once, however often a job is delivered. Effects outside the database (an
 * e-mail, a call to another service) can happen more than once; pass `jobId`
 * along as their idempotency key.
 *
 * Failure: refusals (expired, no longer a member, invalid input) are final.
 * Everything else is repeated with growing pauses and ends as "dead", where a
 * tenant administrator can look at it and repeat it.
 */
export interface JobWorkerOptions {
  readonly workerPool: Pool;
  readonly appPool: Pool;
  readonly authorizer: SubjectAuthorizer;
  readonly keys: readonly string[];
  readonly handlers: Readonly<Record<string, JobHandler>>;
  /** Jobs at the same time. Each uses one connection of appPool. Default 4. */
  readonly concurrency?: number;
  /** Pause when there is nothing to do. Default 1 s. */
  readonly pollMs?: number;
  /** How long another worker waits before it assumes this one died. Default 5 min; must exceed the longest handler. */
  readonly leaseSeconds?: number;
  readonly retryDelayMs?: (attempt: number) => number;
  readonly log?: Logger;
  readonly metrics?: TenentisMetrics;
  readonly tracing?: Tracing;
}

interface ClaimedJob {
  tenant_id: string;
  id: string;
  type: string;
  envelope: string;
  attempts: number;
  max_attempts: number;
}

/** 5 s, 10 s, 20 s ... at most one hour, plus or minus 20 % so that failures do not return in step. */
export function defaultRetryDelayMs(attempt: number, random = Math.random()): number {
  return Math.round(Math.min(5_000 * 2 ** (attempt - 1), 3_600_000) * (0.8 + 0.4 * random));
}

/**
 * Due jobs, fairly. `busy` steps through the index from tenant to tenant, so the
 * cost follows the number of tenants with work, not the length of the queue. It
 * locks one job after the other by its key, so a queue without fresh statistics is
 * not slower. It looks at ten times the wanted number, so that workers competing for the same
 * rows still find others.
 */
const CLAIM = `
  WITH RECURSIVE busy AS (
    (SELECT tenant_id FROM tenentis.jobs WHERE status = 'queued' ORDER BY tenant_id LIMIT 1)
    UNION ALL
    SELECT (SELECT j.tenant_id FROM tenentis.jobs j WHERE j.status = 'queued' AND j.tenant_id > b.tenant_id ORDER BY j.tenant_id LIMIT 1)
      FROM busy b WHERE b.tenant_id IS NOT NULL
  ), due AS (
    SELECT d.tenant_id, d.id, d.run_at, row_number() OVER (PARTITION BY d.tenant_id ORDER BY d.run_at, d.id) AS turn
      FROM busy b CROSS JOIN LATERAL (
        SELECT j.tenant_id, j.id, j.run_at FROM tenentis.jobs j
         WHERE j.tenant_id = b.tenant_id AND j.status = 'queued' AND j.run_at <= now() AND j.type = ANY ($1)
         ORDER BY j.run_at, j.id LIMIT $2 * 10) d
     WHERE b.tenant_id IS NOT NULL
  ), picked AS (
    SELECT x.tenant_id, x.id FROM (SELECT * FROM due ORDER BY turn, run_at LIMIT $2 * 10) c
     CROSS JOIN LATERAL (SELECT j.tenant_id, j.id FROM tenentis.jobs j WHERE j.tenant_id = c.tenant_id AND j.id = c.id AND j.status = 'queued' FOR UPDATE SKIP LOCKED) x
     LIMIT $2
  )
  UPDATE tenentis.jobs j
     SET status = 'running', attempts = j.attempts + 1, lease_token = $3, lease_expires_at = now() + make_interval(secs => $4)
    FROM picked p WHERE j.tenant_id = p.tenant_id AND j.id = p.id
  RETURNING j.tenant_id, j.id, j.type, j.envelope, j.attempts, j.max_attempts`;

/** Jobs of workers that died. A handler that still runs holds the row lock and is skipped. */
const RECOVER = `
  UPDATE tenentis.jobs j
     SET status = CASE WHEN j.attempts >= j.max_attempts THEN 'dead' ELSE 'queued' END,
         finished_at = CASE WHEN j.attempts >= j.max_attempts THEN now() END,
         run_at = now(), lease_token = NULL, lease_expires_at = NULL, last_error = 'lease_expired'
    FROM (SELECT tenant_id, id FROM tenentis.jobs WHERE status = 'running' AND lease_expires_at <= now() LIMIT 100 FOR UPDATE SKIP LOCKED) x
   WHERE j.tenant_id = x.tenant_id AND j.id = x.id
  RETURNING j.status, j.type`;

const FAIL = `
  UPDATE tenentis.jobs
     SET status = CASE WHEN $4::float8 IS NULL THEN 'dead' ELSE 'queued' END,
         finished_at = CASE WHEN $4::float8 IS NULL THEN now() END,
         run_at = now() + make_interval(secs => COALESCE($4::float8, 0)), lease_token = NULL, lease_expires_at = NULL, last_error = $5
   WHERE tenant_id = $1 AND id = $2 AND lease_token = $3 AND status = 'running'`;

const PURGE = `
  DELETE FROM tenentis.jobs WHERE (tenant_id, id) IN (
    SELECT tenant_id, id FROM tenentis.jobs WHERE finished_at < now() - interval '7 days' AND status = 'completed'
     UNION ALL SELECT tenant_id, id FROM tenentis.jobs WHERE finished_at < now() - interval '30 days' AND status = 'dead' LIMIT 5000)`;

const BACKLOG = `
  SELECT status, count(*)::int AS n, COALESCE(EXTRACT(epoch FROM now() - min(run_at) FILTER (WHERE status = 'queued' AND run_at <= now())), 0)::float8 AS oldest
    FROM tenentis.jobs WHERE status <> 'completed' GROUP BY status`;

class LeaseLostError extends Error {}

export class JobWorker {
  readonly #o: JobWorkerOptions;
  readonly #types: readonly string[];
  readonly #active = new Set<Promise<void>>();
  #loop: Promise<void> | null = null;
  #stopping = false;
  #wake: (() => void) | null = null;
  #nextUpkeep = 0;
  #nextPurge = 0;

  constructor(options: JobWorkerOptions) {
    if (options.keys.length === 0) throw new Error('at least one job signing key is required');
    this.#o = options;
    this.#types = Object.keys(options.handlers);
    if (this.#types.length === 0) throw new Error('a worker needs at least one handler');
  }

  start(): void {
    if (this.#loop) throw new Error('the worker is already running');
    this.#loop = this.#run();
  }

  /** Takes no new jobs and waits for the running ones. */
  async stop(): Promise<void> {
    this.#stopping = true;
    this.#wake?.();
    await this.#loop;
    await Promise.all(this.#active);
  }

  /** Takes and executes one batch. Returns how many jobs it took. Useful in tests and scheduled commands. */
  async runOnce(): Promise<number> {
    await this.recover();
    const jobs = await this.#claim(this.#o.concurrency ?? 4);
    await Promise.all(jobs.map((job) => this.#track(job)));
    return jobs.length;
  }

  /** Returns jobs with an expired lease to the queue. */
  async recover(): Promise<number> {
    const { rows } = await this.#o.workerPool.query<{ status: string; type: string }>(RECOVER);
    for (const r of rows) {
      this.#o.metrics?.job(r.type, 'lost', 0);
      this.#o.log?.warn('job lease expired', { type: r.type, status: r.status });
    }
    return rows.length;
  }

  /** Deletes completed jobs after 7 days and dead ones after 30. The policies enforce both. */
  async purge(): Promise<number> {
    return (await this.#o.workerPool.query(PURGE)).rowCount ?? 0;
  }

  async #run(): Promise<void> {
    const { concurrency = 4, pollMs = 1_000 } = this.#o;
    while (!this.#stopping) {
      let taken = 0;
      try {
        await this.#upkeep();
        const free = concurrency - this.#active.size;
        const jobs = free > 0 ? await this.#claim(free) : [];
        taken = jobs.length;
        for (const job of jobs) void this.#track(job);
      } catch (error) {
        this.#o.log?.error('job queue is not reachable', { error });
      }
      if (this.#stopping) break;
      // A finished job wakes the loop at once; otherwise look again after the pause.
      if (taken === 0 || this.#active.size >= concurrency) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, pollMs);
          this.#wake = () => (clearTimeout(timer), resolve());
        });
        this.#wake = null;
      }
    }
  }

  async #upkeep(): Promise<void> {
    const now = performance.now();
    if (now >= this.#nextUpkeep) {
      this.#nextUpkeep = now + 15_000;
      await this.recover();
      if (this.#o.metrics) {
        const { rows } = await this.#o.workerPool.query<{ status: string; n: number; oldest: number }>(BACKLOG);
        const states: Record<string, number> = { queued: 0, running: 0, dead: 0 };
        for (const r of rows) states[r.status] = r.n;
        this.#o.metrics.backlog(states, rows.find((r) => r.status === 'queued')?.oldest ?? 0);
      }
    }
    if (now >= this.#nextPurge) {
      this.#nextPurge = now + 3_600_000;
      await this.purge();
    }
  }

  async #claim(limit: number): Promise<(ClaimedJob & { lease: string })[]> {
    const lease = randomUUID();
    const { rows } = await this.#o.workerPool.query<ClaimedJob>(CLAIM, [this.#types, limit, lease, this.#o.leaseSeconds ?? 300]);
    return rows.map((r) => ({ ...r, lease }));
  }

  #track(job: ClaimedJob & { lease: string }): Promise<void> {
    const running = this.#execute(job).finally(() => {
      this.#active.delete(running);
      this.#wake?.();
    });
    this.#active.add(running);
    return running;
  }

  /** Never rejects: whatever happens, the lease ends the matter. */
  async #execute(job: ClaimedJob & { lease: string }): Promise<void> {
    const { log, metrics, tracing } = this.#o;
    const start = performance.now();
    const fields = { jobId: job.id, type: job.type, tenantId: job.tenant_id, attempt: job.attempts };
    const seconds = (): number => (performance.now() - start) / 1000;
    try {
      await traced(tracing, `job ${job.type}`, { attributes: { 'tenentis.job.attempt': job.attempts } }, () => this.#perform(job));
      metrics?.job(job.type, 'completed', seconds());
      log?.info('job completed', { ...fields, durationMs: Math.round(seconds() * 1000) });
    } catch (error) {
      if (error instanceof LeaseLostError) {
        metrics?.job(job.type, 'lost', seconds());
        log?.warn('job was taken over by another worker', fields);
        return;
      }
      const final = isFinal(error) || job.attempts >= job.max_attempts;
      const delayMs = final ? null : (this.#o.retryDelayMs ?? defaultRetryDelayMs)(job.attempts);
      metrics?.job(job.type, final ? 'dead' : 'retried', seconds());
      log?.[final ? 'error' : 'warn'](final ? 'job is dead' : 'job failed and will be repeated', { ...fields, delayMs, error });
      try {
        // If the transaction did commit and only the answer was lost, the job is completed and this changes nothing.
        await this.#o.workerPool.query(FAIL, [job.tenant_id, job.id, job.lease, delayMs === null ? null : delayMs / 1000, errorCode(error)]);
      } catch (e) {
        log?.error('the result of a job could not be saved; its lease will expire', { ...fields, error: e });
      }
    }
  }

  async #perform(job: ClaimedJob & { lease: string }): Promise<void> {
    const { keys, authorizer, appPool, handlers, tracing } = this.#o;
    const envelope = openEnvelope(keys, job.envelope, Date.now());
    if (envelope.jobId !== job.id || envelope.tenantId !== job.tenant_id || envelope.type !== job.type) throw new JobRejectedError('the envelope belongs to another job');
    const handler = handlers[job.type]!;
    const ctx = await authorizer.authorizeSubject(createVerifiedSubject(envelope));
    if (!roleGrants(ctx.role, handler.permission)) throw new AuthorizationError(`missing permission ${handler.permission.key}`);
    await withTenantTransaction(appPool, ctx, async (scope) => {
      const mine = await scope.db.one(sql`
        UPDATE tenentis.jobs SET status = 'completed', finished_at = now(), envelope = NULL, lease_token = NULL, lease_expires_at = NULL, last_error = NULL
         WHERE id = ${job.id} AND status = 'running' AND lease_token = ${job.lease} RETURNING id`);
      if (!mine) throw new LeaseLostError('lease lost');
      await handler.handle(scope, envelope.payload, { jobId: job.id });
    }, tracing ? { tracing } : {});
  }
}

/** A refusal gives the same answer every time, so repeating it is pointless. */
const isFinal = (error: unknown): boolean => error instanceof TenentisError && error.status < 500 && error.status !== 429;

function errorCode(error: unknown): string {
  if (error instanceof TenentisError) return error.code.slice(0, 100);
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(code) ? `error_${code}` : 'handler_failed';
}
