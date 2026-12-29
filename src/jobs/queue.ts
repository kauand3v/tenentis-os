import { randomUUID } from 'node:crypto';
import { recordAuditEvent } from '../audit/audit.ts';
import { readPage, type Page, type PageRequest } from '../db/page.ts';
import { sql } from '../db/sql.ts';
import { contextOf, type TenantScope } from '../db/tenant-transaction.ts';
import { AuthorizationError, NotFoundError, ValidationError } from '../errors.ts';
import { CorePermissions, roleGrants } from '../identity/roles.ts';
import { isUuid } from '../tenancy/context.ts';
import { hasUnstorableText, UNSTORABLE_TEXT } from '../text.ts';
import { openEnvelope, sealTenantJob } from './tenant-job.ts';

/**
 * Background jobs stored in PostgreSQL (migration 0006).
 *
 * `enqueue` writes the job in the caller's tenant transaction. The job exists
 * exactly when the change that caused it was committed, which a separate broker
 * cannot promise. JobWorker (worker.ts) executes it.
 *
 * The payload is signed, not encrypted, and is removed when the job completes.
 * Prefer ids over personal data.
 */
export interface EnqueueInput {
  /** Name of the handler: "<module>.<action>". */
  readonly type: string;
  readonly payload: unknown;
  /** The job is dropped as dead when it has not succeeded by then. Default one day. */
  readonly ttlSeconds?: number;
  /** A second job with the same type and key in this tenant is not created while the first is kept (7 days after success). */
  readonly dedupeKey?: string;
  /** Executions before the job is dead. Default 5. */
  readonly maxAttempts?: number;
  readonly delaySeconds?: number;
}

export type JobStatus = 'queued' | 'running' | 'completed' | 'dead';
const JOB_STATUSES: readonly JobStatus[] = ['queued', 'running', 'completed', 'dead'];
const JOB_TYPE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;

/** What tenant administrators see. Never the payload. */
export interface JobRow {
  id: string;
  type: string;
  status: JobStatus;
  attempts: number;
  max_attempts: number;
  run_at: Date;
  last_error: string | null;
  created_by: string;
  created_at: Date;
  finished_at: Date | null;
}

const COLUMNS = sql`id, type, status, attempts, max_attempts, run_at, last_error, created_by, created_at, finished_at`;

export class JobQueue {
  readonly #keys: readonly string[];

  /** Signing keys, newest first. The first one signs; all are accepted. */
  constructor(keys: readonly string[]) {
    if (keys.length === 0) throw new Error('at least one job signing key is required');
    if (keys.some((k) => Buffer.byteLength(k) < 32)) throw new Error('job signing keys must be at least 32 bytes');
    this.#keys = keys;
  }

  /** Returns `created: false` and the id of the existing job when `dedupeKey` matched. */
  async enqueue(scope: TenantScope, input: EnqueueInput): Promise<{ jobId: string; created: boolean }> {
    const { type, payload, ttlSeconds = 86_400, dedupeKey, maxAttempts = 5, delaySeconds = 0 } = input;
    const issues: string[] = [];
    if (!JOB_TYPE.test(type) || type.length > 120) issues.push('job type must look like "module.action"');
    if (dedupeKey !== undefined && (dedupeKey.length < 1 || dedupeKey.length > 200)) issues.push('dedupeKey must be 1-200 characters');
    if (hasUnstorableText(dedupeKey)) issues.push(UNSTORABLE_TEXT);
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 50) issues.push('maxAttempts must be 1-50');
    if (!(delaySeconds >= 0) || !(delaySeconds < ttlSeconds)) issues.push('delaySeconds must be at least 0 and shorter than ttlSeconds');
    if (issues.length) throw new ValidationError(issues);

    const id = randomUUID();
    const envelope = sealTenantJob(this.#keys[0]!, contextOf(scope), { type, payload, ttlSeconds }, Date.now(), id);
    const row = await scope.db.one<{ id: string }>(sql`
      INSERT INTO tenentis.jobs (id, type, envelope, dedupe_key, max_attempts, run_at)
      VALUES (${id}, ${type}, ${envelope}, ${dedupeKey ?? null}, ${maxAttempts}, now() + make_interval(secs => ${delaySeconds}))
      ON CONFLICT (tenant_id, type, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
      RETURNING id`);
    if (row) return { jobId: id, created: true };
    const existing = await scope.db.one<{ id: string }>(sql`SELECT id FROM tenentis.jobs WHERE type = ${type} AND dedupe_key = ${dedupeKey ?? null}`);
    return { jobId: existing!.id, created: false };
  }

  async list(scope: TenantScope, options: PageRequest & { status?: string } = {}): Promise<Page<JobRow>> {
    this.#need(scope);
    const { status } = options;
    if (status !== undefined && !JOB_STATUSES.includes(status as JobStatus)) throw new ValidationError([`status must be one of ${JOB_STATUSES.join(', ')}`]);
    return readPage<JobRow>(scope, {
      sort: '-created', direction: 'desc', key: sql`created_at`, keyType: 'timestamp', id: sql`id`, columns: COLUMNS, from: sql`tenentis.jobs`,
      where: status === undefined ? [] : [sql`status = ${status}`],
    }, options, { fallback: 100, max: 500 });
  }

  /**
   * Repeats a dead job. It is signed again and from now on runs with the rights
   * of the administrator who asked for it, because the original author may no
   * longer be a member.
   */
  async requeue(scope: TenantScope, id: string): Promise<JobRow> {
    this.#need(scope);
    if (!isUuid(id)) throw new NotFoundError();
    const dead = await scope.db.one<{ envelope: string; created_by: string }>(sql`SELECT envelope, created_by FROM tenentis.jobs WHERE id = ${id} AND status = 'dead' FOR UPDATE`);
    if (!dead) throw new NotFoundError('dead job not found');
    const old = openEnvelope(this.#keys, dead.envelope, Date.now(), true);
    if (old.jobId !== id || old.tenantId !== scope.tenantId) throw new NotFoundError('dead job not found');
    const envelope = sealTenantJob(this.#keys[0]!, contextOf(scope), { type: old.type, payload: old.payload }, Date.now(), id);
    const row = await scope.db.one<JobRow>(sql`
      UPDATE tenentis.jobs
         SET status = 'queued', envelope = ${envelope}, attempts = 0, run_at = now(), last_error = NULL, finished_at = NULL, created_by = ${scope.subjectId}
       WHERE id = ${id} RETURNING ${COLUMNS}`);
    await recordAuditEvent(scope, { eventType: 'core.job.requeued', targetType: 'job', targetId: id, data: { type: old.type, originalAuthor: dead.created_by } });
    return row!;
  }

  #need(scope: TenantScope): void {
    if (!roleGrants(scope.role, CorePermissions.manageJobs)) throw new AuthorizationError(`missing permission ${CorePermissions.manageJobs.key}`);
  }
}
