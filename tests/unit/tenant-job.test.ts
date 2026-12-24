import { describe, expect, it } from 'vitest';
import { TenantContextError } from '../../src/errors.ts';
import { isVerifiedSubject } from '../../src/identity/principal.ts';
import { definePermission } from '../../src/identity/roles.ts';
import { JobRejectedError, sealTenantJob, TenantJobRunner } from '../../src/jobs/tenant-job.ts';
import { issueAuthorizedContext } from '../../src/tenancy/context.ts';

const KEY = 'k'.repeat(32);
const OLD = 'o'.repeat(32);
const ctx = issueAuthorizedContext({ tenantId: '11111111-1111-4111-8111-111111111111', subjectId: '22222222-2222-4222-8222-222222222222', role: 'viewer' });
const reached = new Error('reached the authorizer');
const calls: string[][] = [];
// Stops right after the envelope was accepted; execution is covered by the assurance gate.
const runner = (role?: 'viewer') =>
  new TenantJobRunner({
    keys: [KEY, OLD],
    authorizer: { authorizeSubject: async (subject) => { expect(isVerifiedSubject(subject)).toBe(true); calls.push([subject.subjectId, subject.tenantId]); if (role) return ctx; throw reached; } },
    appPool: null as never,
    handlers: { send: { permission: definePermission('mail.send', 'admin'), handle: async () => 'done' } },
  });

describe('sealTenantJob and TenantJobRunner', () => {
  it('re-authorizes the sealed subject in the sealed tenant, also with the previous key', async () => {
    for (const key of [KEY, OLD]) await expect(runner().run(sealTenantJob(key, ctx, { type: 'send', payload: 1 }))).rejects.toBe(reached);
    expect(calls).toEqual([[ctx.subjectId, ctx.tenantId], [ctx.subjectId, ctx.tenantId]]);
  });
  it('checks the permission of the handler, not only the membership', async () => {
    await expect(runner('viewer').run(sealTenantJob(KEY, ctx, { type: 'send', payload: 1 }))).rejects.toMatchObject({ status: 403, reason: 'missing permission mail.send' });
  });
  it('seals only an authorized context, with a long enough key', () => {
    expect(() => sealTenantJob(KEY, { ...ctx }, { type: 'send', payload: 1 })).toThrow(TenantContextError);
    expect(() => sealTenantJob('short', ctx, { type: 'send', payload: 1 })).toThrow(/32 bytes/);
  });
  it('refuses a payload the runner would reject later', () => {
    expect(() => sealTenantJob(KEY, ctx, { type: 'send', payload: 'x'.repeat(200_000) })).toThrow(/too large/);
  });
  it.each<[string, () => string, RegExp]>([
    ['plain text', () => 'hello', /not a job envelope/],
    ['an unsigned envelope', () => sealTenantJob(KEY, ctx, { type: 'send', payload: 1 }).replace(/\.[^.]+$/, ''), /not a job envelope/],
    ['an empty signature', () => sealTenantJob(KEY, ctx, { type: 'send', payload: 1 }).replace(/\.[^.]+$/, '.'), /not a job envelope/],
    ['another key', () => sealTenantJob('x'.repeat(32), ctx, { type: 'send', payload: 1 }), /invalid signature/],
    ['an expired job', () => sealTenantJob(KEY, ctx, { type: 'send', payload: 1, ttlSeconds: 1 }, Date.now() - 5000), /expired/],
    ['a job from the future', () => sealTenantJob(KEY, ctx, { type: 'send', payload: 1 }, Date.now() + 3_600_000), /future/],
    ['an unknown type', () => sealTenantJob(KEY, ctx, { type: 'toString', payload: 1 }), /no handler/],
  ])('refuses %s', async (_name, sealed, message) => {
    const error = await runner().run(sealed()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JobRejectedError);
    expect((error as Error).message).toMatch(message);
  });
});
