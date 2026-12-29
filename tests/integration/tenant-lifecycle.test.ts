import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createPool } from '../../src/db/pools.ts';
import { withTenantTransaction } from '../../src/db/tenant-transaction.ts';
import * as contacts from '../../src/modules/contacts/repository.ts';
import { TenantEraser } from '../../src/tenancy/erasure.ts';
import type { Tenant } from '../../src/tenancy/provisioning.ts';
import { createTwoTenantWorld, ISSUER, openPools, rawClient, urls, type Pools, type TwoTenantWorld } from '../support/fixtures.ts';

let pools: Pools;
let eraserPool: pg.Pool;
let eraser: TenantEraser;
let superuser: pg.Client;
let world: TwoTenantWorld;

beforeAll(async () => {
  pools = openPools();
  eraserPool = createPool('eraser', { connectionString: urls().eraser, max: 1 });
  eraser = new TenantEraser(eraserPool, 'test-operator');
  superuser = await rawClient('privileged');
});
beforeEach(async () => {
  world = await createTwoTenantWorld(pools);
  for (const [who, tenant] of [[world.alice, world.tenantA], [world.bob, world.tenantB]] as const) {
    await withTenantTransaction(pools.app, await world.contextFor(who, tenant), async (s) => {
      const c = await contacts.createContact(s, { displayName: 'someone' });
      await contacts.addNote(s, c.id, 'something');
    });
  }
});
afterAll(async () => {
  await superuser?.end();
  await eraserPool?.end();
  await pools?.end();
});

/** Moves the archive date back. The trigger refuses that to every role, so the test disables triggers as superuser. */
async function archivedDaysAgo(tenant: Tenant, days: number): Promise<void> {
  await world.provisioning.setTenantStatus(tenant.id, 'archived');
  await superuser.query("BEGIN; SET LOCAL session_replication_role = 'replica'");
  await superuser.query('UPDATE tenentis.tenants SET archived_at = now() - make_interval(days => $2) WHERE id = $1', [tenant.id, days]);
  await superuser.query('COMMIT');
}
const rowsOf = async (tenant: Tenant): Promise<Record<string, number>> => {
  const out: Record<string, number> = {};
  for (const t of ['contacts', 'contact_notes', 'memberships', 'audit_events']) {
    out[t] = (await superuser.query(`SELECT count(*)::int AS n FROM tenentis.${t} WHERE tenant_id = $1`, [tenant.id])).rows[0].n;
  }
  return out;
};

describe('states', () => {
  it('only the defined transitions work, and archiving is final', async () => {
    const t = await world.provisioning.createTenant({ slug: `life-${world.tenantA.slug.slice(-10)}`, displayName: 'x', status: 'provisioning' });
    const to = (status: Tenant['status']) => world.provisioning.setTenantStatus(t.id, status);
    await expect(to('suspended')).rejects.toMatchObject({ code: 'invalid_transition', status: 409 });
    await to('active');
    await to('suspended');
    await to('active');
    await to('archived');
    expect((await world.provisioning.findTenant(t.slug))?.archived_at).toBeInstanceOf(Date);
    for (const s of ['active', 'suspended', 'provisioning'] as const) await expect(to(s)).rejects.toMatchObject({ code: 'invalid_transition' });
  });

  it('members lose access at once when a tenant is suspended or archived, and get it back when it is reactivated', async () => {
    await world.provisioning.setTenantStatus(world.tenantA.id, 'suspended');
    await expect(world.contextFor(world.alice, world.tenantA)).rejects.toMatchObject({ reason: 'tenant is suspended' });
    await world.provisioning.setTenantStatus(world.tenantA.id, 'active');
    await expect(world.contextFor(world.alice, world.tenantA)).resolves.toMatchObject({ role: 'owner' });
    await world.provisioning.setTenantStatus(world.tenantA.id, 'archived');
    await expect(world.contextFor(world.alice, world.tenantA)).rejects.toMatchObject({ reason: 'tenant is archived' });
  });
});

describe('erasure', () => {
  it('refuses a tenant in use, one still in retention, a wrong confirmation, and a retention below the floor', async () => {
    const erase = (confirmSlug: string, retentionDays?: number) => eraser.erase({ tenantId: world.tenantA.id, confirmSlug, ...(retentionDays ? { retentionDays } : {}) });
    await expect(erase(world.tenantA.slug)).rejects.toMatchObject({ code: 'not_erasable', message: 'archive the tenant first' });
    await archivedDaysAgo(world.tenantA, 29);
    const before = await rowsOf(world.tenantA);
    expect(await eraser.plan(world.tenantA.id)).toMatchObject({ erasable: false, rows: { 'tenentis.contacts': 1, 'tenentis.contact_notes': 1, 'tenentis.memberships': 2 } });
    await expect(erase(world.tenantA.slug)).rejects.toMatchObject({ code: 'not_erasable' });
    await expect(erase(world.tenantB.slug, 7)).rejects.toMatchObject({ code: 'validation_failed' });
    await expect(erase(world.tenantA.slug, 6)).rejects.toMatchObject({ code: 'validation_failed' });
    expect(await rowsOf(world.tenantA)).toEqual(before);
  });

  it('removes every row of one tenant, proves it, keeps the audit trail and touches no other tenant', async () => {
    await archivedDaysAgo(world.tenantA, 31);
    const other = await rowsOf(world.tenantB);
    const audit = (await rowsOf(world.tenantA)).audit_events!;
    const result = await eraser.erase({ tenantId: world.tenantA.id, confirmSlug: world.tenantA.slug });
    expect(result.deleted).toMatchObject({ 'tenentis.contacts': 1, 'tenentis.contact_notes': 1, 'tenentis.memberships': 2 });
    expect(await rowsOf(world.tenantA)).toEqual({ contacts: 0, contact_notes: 0, memberships: 0, audit_events: audit + 1 });
    expect(await rowsOf(world.tenantB)).toEqual(other);
    expect(await world.provisioning.findTenant(world.tenantA.id)).toMatchObject({ slug: `erased-${world.tenantA.id}`, display_name: 'erased', status: 'archived', erased_at: expect.any(Date) });
    const { rows } = await superuser.query("SELECT actor_label, data FROM tenentis.audit_events WHERE tenant_id = $1 AND event_type = 'core.tenant.erased'", [world.tenantA.id]);
    expect(rows).toEqual([{ actor_label: 'test-operator', data: { deleted: result.deleted, retentionDays: 30 } }]);
    await expect(eraser.erase({ tenantId: world.tenantA.id, confirmSlug: `erased-${world.tenantA.id}` })).rejects.toMatchObject({ code: 'already_erased' });
  });

  it('erases nothing at all when one tenant table is out of its reach', async () => {
    await archivedDaysAgo(world.tenantA, 31);
    const before = await rowsOf(world.tenantA);
    await superuser.query('CREATE TABLE tenentis.forgotten_table (tenant_id uuid NOT NULL)');
    try {
      await expect(eraser.erase({ tenantId: world.tenantA.id, confirmSlug: world.tenantA.slug })).rejects.toThrow(/may not delete from tenentis\.forgotten_table/);
      expect(await rowsOf(world.tenantA)).toEqual(before);
    } finally {
      await superuser.query('DROP TABLE tenentis.forgotten_table');
    }
  });

  it('the database role cannot delete from an active, suspended or freshly archived tenant with any SQL', async () => {
    const c = await rawClient('eraser');
    const attempt = async (tenantId: string) => {
      await c.query('BEGIN');
      try {
        await c.query("SELECT set_config('tenentis.tenant_id', $1, true)", [tenantId]);
        return [(await c.query('SELECT * FROM tenentis.contacts')).rowCount, (await c.query('DELETE FROM tenentis.contacts')).rowCount, (await c.query('DELETE FROM tenentis.memberships')).rowCount];
      } finally {
        await c.query('ROLLBACK');
      }
    };
    try {
      expect(await attempt(world.tenantA.id)).toEqual([0, 0, 0]);
      await world.provisioning.setTenantStatus(world.tenantA.id, 'suspended');
      expect(await attempt(world.tenantA.id)).toEqual([0, 0, 0]);
      await archivedDaysAgo(world.tenantA, 6);
      expect(await attempt(world.tenantA.id)).toEqual([0, 0, 0]);
      await expect(c.query("UPDATE tenentis.tenants SET archived_at = now() - interval '1 year'")).rejects.toMatchObject({ code: '42501' });
      await expect(c.query("UPDATE tenentis.tenants SET status = 'archived'")).rejects.toMatchObject({ code: '42501' });
      await expect(c.query('SELECT * FROM tenentis.audit_events')).rejects.toMatchObject({ code: '42501' });
      await superuser.query("BEGIN; SET LOCAL session_replication_role = 'replica'");
      await superuser.query("UPDATE tenentis.tenants SET archived_at = now() - interval '8 days' WHERE id = $1", [world.tenantA.id]);
      await superuser.query('COMMIT');
      expect(await attempt(world.tenantA.id)).toEqual([1, 1, 2]); // rolled back
    } finally {
      await c.end();
    }
  });
});

it('a disabled person without memberships can be made anonymous; others are refused', async () => {
  const id = world.carol.subjectId;
  await expect(world.provisioning.anonymizeSubject(id)).rejects.toMatchObject({ code: 'conflict' });
  await world.provisioning.setSubjectStatus(id, 'disabled');
  await expect(world.provisioning.anonymizeSubject(id)).rejects.toMatchObject({ message: expect.stringContaining('memberships') });
  await world.provisioning.setMembershipStatus(world.tenantA.id, id, 'revoked');
  await world.provisioning.anonymizeSubject(id);
  const { rows } = await superuser.query('SELECT issuer, external_id, display_name FROM tenentis.subjects WHERE id = $1', [id]);
  expect(rows).toEqual([{ issuer: 'erased', external_id: id, display_name: null }]);
  expect(await world.provisioning.findSubject(ISSUER, world.carol.externalId)).toBeUndefined();
});

describe('operator command', () => {
  const run = (args: string[], env: Record<string, string> = {}) => {
    const r = spawnSync(process.execPath, [fileURLToPath(new URL('../../src/cli/tenant.ts', import.meta.url)), ...args], {
      env: { NODE_ENV: 'development', TENENTIS_OPERATOR: 'ops@test', TENENTIS_ADMIN_DATABASE_URL: urls().admin, TENENTIS_ERASER_DATABASE_URL: urls().eraser, ...env }, encoding: 'utf8',
    });
    return { code: r.status, out: r.stdout ? JSON.parse(r.stdout) : null, err: r.stderr };
  };

  it('creates a tenant with an owner, suspends, reactivates and archives it, under the operator name', () => {
    const slug = `cli-${world.tenantA.slug.slice(-10)}`;
    const created = run(['create', '--slug', slug, '--name', 'CLI', '--owner-issuer', ISSUER, '--owner-subject', `owner-of-${slug}`]);
    expect(created.code, created.err).toBe(0);
    expect(run(['suspend', slug]).out.status).toBe('suspended');
    expect(run(['reactivate', slug]).out.status).toBe('active');
    expect(run(['show', slug]).out).toMatchObject({ tenant: { active_owners: 1 }, members: [{ role: 'owner', external_id: `owner-of-${slug}` }] });
    expect(run(['archive', slug]).code).toBe(2);
    expect(run(['archive', slug, '--confirm', 'other'])).toMatchObject({ code: 3 });
    expect(run(['archive', slug, '--confirm', slug]).out.status).toBe('archived');
    expect(run(['erase', created.out.tenant.id, '--confirm', slug])).toMatchObject({ code: 3, err: expect.stringMatching(/can be erased from/) });
    expect(run(['create', '--slug', slug, '--name', 'again']).err).toMatch(/already taken/);
  });

  it('refuses changes without a name for the audit trail, unknown commands, and production without TLS', () => {
    expect(run(['suspend', world.tenantA.slug], { TENENTIS_OPERATOR: '' })).toMatchObject({ code: 2, err: expect.stringMatching(/--actor/) });
    expect(run(['destroy', world.tenantA.slug]).code).toBe(2);
    expect(run(['list', '--nope']).code).toBe(2);
    const production = run(['list'], { NODE_ENV: 'production' });
    expect(production).toMatchObject({ code: 1, err: expect.stringMatching(/verify-full/) });
    expect(production.err).not.toContain(new URL(urls().admin).password);
  });
});
