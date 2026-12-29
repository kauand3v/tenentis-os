import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Pool } from 'pg';
import { withTenantTransaction, type TenantScope } from '../db/tenant-transaction.ts';
import { AuthorizationError, TenentisError } from '../errors.ts';
import type { SubjectAuthorizer } from '../identity/authorizer.ts';
import { createVerifiedSubject } from '../identity/principal.ts';
import { roleGrants, type PermissionDefinition } from '../identity/roles.ts';
import { assertAuthorizedContext, type AuthorizedTenantContext } from '../tenancy/context.ts';

/**
 * Tenant context for background work. Queue-neutral: `sealTenantJob` returns
 * a string to put on any queue, and `TenantJobRunner.run` executes it.
 *
 * A queue message is not proof of anything, so:
 *  - only an AuthorizedTenantContext can be sealed, and the envelope is signed
 *    (HMAC-SHA256): whoever can write to the queue cannot choose a tenant;
 *  - the membership is checked again when the job runs, so a revoked member's
 *    queued jobs stop working;
 *  - the handler runs inside withTenantTransaction and gets only a TenantScope.
 *
 * Not provided: payload encryption. On an external queue there is no replay
 * protection either: a valid envelope can run more than once until it expires,
 * so handlers must be idempotent (`jobId` is stable across deliveries). The
 * bundled PostgreSQL queue (queue.ts, worker.ts) closes that gap: a job and its
 * completion are one transaction.
 */
const PREFIX = 'tenentis-job.v1';
const MAX_ENVELOPE_LENGTH = 256 * 1024;
const CLOCK_SKEW_MS = 60_000;

export class JobRejectedError extends TenentisError {
  constructor(reason: string) {
    super('job_rejected', 400, `job rejected: ${reason}`);
  }
}

/** @internal */
export interface Envelope {
  readonly jobId: string;
  readonly type: string;
  readonly tenantId: string;
  readonly subjectId: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly payload: unknown;
}

function sign(key: string, body: string): Buffer {
  if (Buffer.byteLength(key) < 32) throw new Error('job signing key must be at least 32 bytes');
  return createHmac('sha256', key).update(`${PREFIX}.${body}`).digest();
}

export function sealTenantJob(
  key: string,
  ctx: AuthorizedTenantContext,
  job: { type: string; payload: unknown; ttlSeconds?: number },
  now = Date.now(),
  jobId: string = randomUUID(),
): string {
  assertAuthorizedContext(ctx);
  const ttl = job.ttlSeconds ?? 24 * 60 * 60;
  if (!(ttl > 0)) throw new Error('ttlSeconds must be positive');
  const envelope: Envelope = {
    jobId, type: job.type, tenantId: ctx.tenantId, subjectId: ctx.subjectId,
    issuedAt: now, expiresAt: now + ttl * 1000, payload: job.payload ?? null,
  };
  const body = Buffer.from(JSON.stringify(envelope)).toString('base64url');
  const sealed = `${PREFIX}.${body}.${sign(key, body).toString('base64url')}`;
  // The runner refuses longer ones, so fail here, where the caller can react.
  if (sealed.length > MAX_ENVELOPE_LENGTH) throw new Error('job payload is too large; store it and pass a reference');
  return sealed;
}

/** @internal Checks signature and, unless `evenIfExpired`, the lifetime. */
export function openEnvelope(keys: readonly string[], sealed: string, now: number, evenIfExpired = false): Envelope {
  if (typeof sealed !== 'string' || sealed.length > MAX_ENVELOPE_LENGTH || !sealed.startsWith(`${PREFIX}.`)) throw new JobRejectedError('not a job envelope');
  const [body, signature, ...rest] = sealed.slice(PREFIX.length + 1).split('.');
  if (!body || !signature || rest.length > 0) throw new JobRejectedError('not a job envelope');
  const given = Buffer.from(signature, 'base64url');
  const valid = keys.some((key) => {
    const expected = sign(key, body);
    return expected.length === given.length && timingSafeEqual(expected, given);
  });
  if (!valid) throw new JobRejectedError('invalid signature');
  // Signed by us, so the shape is what sealTenantJob wrote.
  const envelope = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Envelope;
  if (!evenIfExpired && envelope.expiresAt <= now) throw new JobRejectedError('expired');
  if (envelope.issuedAt > now + CLOCK_SKEW_MS) throw new JobRejectedError('issued in the future');
  return envelope;
}

export interface JobHandler<T = unknown> {
  readonly permission: PermissionDefinition;
  readonly handle: (scope: TenantScope, payload: unknown, job: { readonly jobId: string }) => Promise<T>;
}

export interface TenantJobRunnerDeps {
  /** Accepted signing keys. List the old key second while rotating. */
  readonly keys: readonly string[];
  readonly authorizer: SubjectAuthorizer;
  readonly appPool: Pool;
  readonly handlers: Readonly<Record<string, JobHandler>>;
}

export class TenantJobRunner {
  readonly #deps: TenantJobRunnerDeps;

  constructor(deps: TenantJobRunnerDeps) {
    if (deps.keys.length === 0) throw new Error('at least one job signing key is required');
    this.#deps = deps;
  }

  async run(sealed: string, now = Date.now()): Promise<unknown> {
    const { keys, authorizer, appPool, handlers } = this.#deps;
    const job = openEnvelope(keys, sealed, now);
    if (!Object.hasOwn(handlers, job.type)) throw new JobRejectedError(`no handler for "${job.type}"`);
    const handler = handlers[job.type]!;
    const ctx = await authorizer.authorizeSubject(createVerifiedSubject(job));
    if (!roleGrants(ctx.role, handler.permission)) throw new AuthorizationError(`missing permission ${handler.permission.key}`);
    return withTenantTransaction(appPool, ctx, (scope) => handler.handle(scope, job.payload, { jobId: job.jobId }));
  }
}
