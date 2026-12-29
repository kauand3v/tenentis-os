import type { Pool } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { sql } from '../../src/db/sql.ts';
import { withTenantTransaction } from '../../src/db/tenant-transaction.ts';
import { AuthenticationError, AuthorizationError } from '../../src/errors.ts';
import { TenantBoundary } from '../../src/http/boundary.ts';
import { MembershipAuthorizer, type TenantAuthorizer } from '../../src/identity/authorizer.ts';
import { createTrustedPrincipal, createVerifiedSubject, type PrincipalVerifier } from '../../src/identity/principal.ts';
import { definePermission } from '../../src/identity/roles.ts';
import { issueAuthorizedContext } from '../../src/tenancy/context.ts';

const T = '11111111-1111-4111-8111-111111111111';
const S = '22222222-2222-4222-8222-222222222222';
const READ = definePermission('demo.read', 'viewer');
const ADMIN_ONLY = definePermission('demo.admin', 'admin');

/** Fake pool that records the SQL protocol of withTenantTransaction. */
function fakePool(opts: { leaked?: boolean; failOn?: RegExp; currentRole?: string | null } = {}) {
  const log: string[] = [];
  const release = vi.fn();
  const client = {
    query: vi.fn(async (text: string, values?: unknown[]) => {
      log.push(values ? `${text} ${JSON.stringify(values)}` : text);
      if (opts.failOn?.test(text)) throw new Error(`fail: ${text}`);
      if (text.includes('NULLIF(current_setting')) {
        return { rows: [opts.leaked ? { tenant_id: T, subject_id: null } : { tenant_id: null, subject_id: null }] };
      }
      if (text.startsWith('SELECT m.role')) return { rows: opts.currentRole === null ? [] : [{ role: opts.currentRole ?? 'owner' }] };
      if (text.includes('set_config')) return { rows: [{ tenant_id: values?.[0], subject_id: values?.[1] }] };
      return { rows: [], command: text }; // PostgreSQL confirms COMMIT by name
    }),
    release,
  };
  const pool = { connect: vi.fn(async () => client) } as unknown as Pool;
  return { pool, log, release };
}

describe('withTenantTransaction protocol', () => {
  it('BEGIN, leak check, transaction-local set_config, work, COMMIT, release', async () => {
    const { pool, log, release } = fakePool();
    const ctx = issueAuthorizedContext({ tenantId: T, subjectId: S, role: 'member' });
    await withTenantTransaction(pool, ctx, (s) => s.db.query(sql`SELECT ${1}`));
    expect(log[0]).toBe('BEGIN');
    expect(log[1]).toContain("current_setting('tenentis.tenant_id', true)");
    expect(log[2]).toContain("set_config('tenentis.tenant_id', $1, true)");
    expect(log[2]).toContain("set_config('tenentis.subject_id', $2, true)");
    expect(log[2]).toContain("set_config('statement_timeout', $3, true)");
    expect(log[2]).toContain("set_config('idle_in_transaction_session_timeout', $4, true)");
    expect(log[2]).toContain(JSON.stringify([T, S, '30s', '30s']));
    expect(log[3]).toMatch(/^SELECT m\.role FROM tenentis\.memberships/);
    expect(log[4]).toBe('SELECT $1 [1]');
    expect(log[5]).toBe('COMMIT');
    expect(release).toHaveBeenCalledWith(false);
    expect(log.some((l) => /^SET /i.test(l))).toBe(false); // never session-level SET
  });

  it('refuses work when the membership is gone or its role was lowered since authorization', async () => {
    const ctx = issueAuthorizedContext({ tenantId: T, subjectId: S, role: 'admin' });
    for (const currentRole of [null, 'member', 'viewer', 'nonsense']) {
      const { pool, log } = fakePool({ currentRole });
      const work = vi.fn();
      await expect(withTenantTransaction(pool, ctx, work)).rejects.toMatchObject({ reason: 'membership changed since authorization' });
      expect(work).not.toHaveBeenCalled();
      expect(log.at(-1)).toBe('ROLLBACK');
    }
    for (const currentRole of ['admin', 'owner']) {
      await expect(withTenantTransaction(fakePool({ currentRole }).pool, ctx, async (s) => s.role)).resolves.toBe('admin');
    }
  });

  it('rolls back and returns the connection when work fails', async () => {
    const { pool, log, release } = fakePool();
    const ctx = issueAuthorizedContext({ tenantId: T, subjectId: S, role: 'member' });
    await expect(withTenantTransaction(pool, ctx, async () => Promise.reject(new Error('x')))).rejects.toThrow('x');
    expect(log.at(-1)).toBe('ROLLBACK');
    expect(log).not.toContain('COMMIT');
    expect(release).toHaveBeenCalledWith(false);
  });

  it('destroys the connection when ROLLBACK fails', async () => {
    const { pool, release } = fakePool({ failOn: /^(ROLLBACK|SELECT \$1)/ });
    const ctx = issueAuthorizedContext({ tenantId: T, subjectId: S, role: 'member' });
    await expect(withTenantTransaction(pool, ctx, (s) => s.db.query(sql`SELECT ${1}`))).rejects.toThrow();
    expect(release).toHaveBeenCalledWith(true);
  });

  it('destroys a connection that carries leaked tenant state and never runs the work', async () => {
    const { pool, release } = fakePool({ leaked: true });
    const ctx = issueAuthorizedContext({ tenantId: T, subjectId: S, role: 'member' });
    const work = vi.fn();
    await expect(withTenantTransaction(pool, ctx, work)).rejects.toThrow(/carried tenant context/);
    expect(work).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledWith(true);
  });

  it('scrubs leaked session state on the server connection (pooler safe) before discarding it', async () => {
    const { pool, log, release } = fakePool({ leaked: true });
    const ctx = issueAuthorizedContext({ tenantId: T, subjectId: S, role: 'member' });
    await expect(withTenantTransaction(pool, ctx, vi.fn())).rejects.toThrow(/carried tenant context/);
    expect(log[2]).toBe("SELECT set_config('tenentis.tenant_id', '', false), set_config('tenentis.subject_id', '', false)");
    expect(log[3]).toBe('COMMIT');
    expect(log).not.toContain('ROLLBACK');
    expect(log.some((l) => l.includes("set_config('tenentis.tenant_id', $1"))).toBe(false); // context never set
    expect(release).toHaveBeenCalledWith(true);
  });

  it('falls back to ROLLBACK and still discards the connection if the scrub fails', async () => {
    const { pool, log, release } = fakePool({ leaked: true, failOn: /'', false/ });
    const ctx = issueAuthorizedContext({ tenantId: T, subjectId: S, role: 'member' });
    await expect(withTenantTransaction(pool, ctx, vi.fn())).rejects.toThrow(/carried tenant context/);
    expect(log.at(-1)).toBe('ROLLBACK');
    expect(release).toHaveBeenCalledWith(true);
  });

  it('rejects contexts not issued by the authorizer before touching the pool', async () => {
    const { pool } = fakePool();
    await expect(withTenantTransaction(pool, { tenantId: T, subjectId: S, role: 'owner' }, vi.fn())).rejects.toThrow();
    expect(pool.connect).not.toHaveBeenCalled();
  });
});

describe('MembershipAuthorizer', () => {
  it('refuses raw ids and look-alikes in place of a verified subject, before any query', async () => {
    const query = vi.fn();
    const authorizer = new MembershipAuthorizer({ query } as never);
    for (const forged of [{ subjectId: S, tenantId: T }, { ...createVerifiedSubject({ subjectId: S, tenantId: T }) }, S]) {
      await expect(authorizer.authorizeSubject(forged as never)).rejects.toMatchObject({ status: 403, reason: 'subject was not named by a verified source' });
    }
    expect(query).not.toHaveBeenCalled();
  });
});

describe('TenantBoundary', () => {
  const principal = createTrustedPrincipal({ issuer: 'https://idp', subject: 'u1', verifiedBy: 'test' });

  function setup(opts: { authenticated: boolean; role?: 'viewer' | 'admin'; deny?: boolean }) {
    const verifier: PrincipalVerifier = { name: 'fake', verify: vi.fn(async () => (opts.authenticated ? principal : null)) };
    const authorizer: TenantAuthorizer = {
      authorize: vi.fn(async () => {
        if (opts.deny) throw new AuthorizationError('no membership');
        return issueAuthorizedContext({ tenantId: T, subjectId: S, role: opts.role ?? 'viewer' });
      }),
    };
    const { pool } = fakePool();
    return { boundary: new TenantBoundary({ verifier, authorizer, appPool: pool }), authorizer, pool };
  }

  it('unauthenticated requests never reach authorization, the database or the handler', async () => {
    const { boundary, authorizer, pool } = setup({ authenticated: false });
    const handler = vi.fn();
    await expect(boundary.run({ headers: {}, requestedTenantId: T }, READ, handler)).rejects.toBeInstanceOf(AuthenticationError);
    expect(authorizer.authorize).not.toHaveBeenCalled();
    expect(pool.connect).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });

  it('passes the route tenant (not headers) to the authorizer', async () => {
    const { boundary, authorizer } = setup({ authenticated: true });
    await boundary.run({ headers: { 'x-tenant-id': 'spoofed' }, requestedTenantId: T }, READ, async () => 'ok');
    expect(authorizer.authorize).toHaveBeenCalledWith(principal, T);
  });

  it('denied membership stops before the database', async () => {
    const { boundary, pool } = setup({ authenticated: true, deny: true });
    await expect(boundary.run({ headers: {}, requestedTenantId: T }, READ, vi.fn())).rejects.toBeInstanceOf(AuthorizationError);
    expect(pool.connect).not.toHaveBeenCalled();
  });

  it('missing permission stops before the database', async () => {
    const { boundary, pool } = setup({ authenticated: true, role: 'viewer' });
    await expect(boundary.run({ headers: {}, requestedTenantId: T }, ADMIN_ONLY, vi.fn())).rejects.toBeInstanceOf(
      AuthorizationError,
    );
    expect(pool.connect).not.toHaveBeenCalled();
  });

  it('runs the handler with a scope bound to the authorized tenant', async () => {
    const { boundary } = setup({ authenticated: true, role: 'admin' });
    const scope = await boundary.run({ headers: {}, requestedTenantId: T }, ADMIN_ONLY, async (s) => ({
      tenantId: s.tenantId,
      role: s.role,
    }));
    expect(scope).toEqual({ tenantId: T, role: 'admin' });
  });
});
