import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from '../../src/db/sql.ts';
import { withTenantTransaction } from '../../src/db/tenant-transaction.ts';
import { AuthorizationError, NotFoundError, TenantContextError } from '../../src/errors.ts';
import * as contacts from '../../src/modules/contacts/repository.ts';
import { asAppWithRawContext, createTwoTenantWorld, openPools, rawClient, type Pools, type TwoTenantWorld } from '../support/fixtures.ts';

let pools: Pools;
let world: TwoTenantWorld;
let contactA: contacts.Contact;
let contactB: contacts.Contact;
let raw: pg.Client;

beforeAll(async () => {
  pools = openPools();
  world = await createTwoTenantWorld(pools);
  const ctxA = await world.contextFor(world.alice, world.tenantA);
  const ctxB = await world.contextFor(world.bob, world.tenantB);
  contactA = await withTenantTransaction(pools.app, ctxA, (s) => contacts.createContact(s, { displayName: 'A only' }));
  contactB = await withTenantTransaction(pools.app, ctxB, (s) => contacts.createContact(s, { displayName: 'B only' }));
  raw = await rawClient('app');
});

afterAll(async () => {
  await raw?.end();
  await pools?.end();
});

const asA = async <T>(fn: Parameters<typeof withTenantTransaction<T>>[2]) =>
  withTenantTransaction(pools.app, await world.contextFor(world.alice, world.tenantA), fn);
const asB = async <T>(fn: Parameters<typeof withTenantTransaction<T>>[2]) =>
  withTenantTransaction(pools.app, await world.contextFor(world.bob, world.tenantB), fn);

describe('cross-tenant reads', () => {
  it('tenant A lists only its own records', async () => {
    const list = await asA((s) => contacts.listContacts(s));
    expect(list.map((c) => c.id)).toContain(contactA.id);
    expect(list.map((c) => c.id)).not.toContain(contactB.id);
  });

  it("tenant A cannot fetch tenant B's record by id", async () => {
    await expect(asA((s) => contacts.getContact(s, contactB.id))).rejects.toBeInstanceOf(NotFoundError);
  });

  it("raw SQL as the app role with tenant A context cannot see tenant B's rows, even without a WHERE clause", async () => {
    const rows = await asAppWithRawContext(raw, world.tenantA.id, world.alice.subjectId, async () =>
      (await raw.query('SELECT tenant_id FROM tenentis.contacts')).rows,
    );
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.tenant_id === world.tenantA.id)).toBe(true);
  });

  it('core tables are filtered too: only the active tenant and its memberships are visible', async () => {
    const result = await asAppWithRawContext(raw, world.tenantA.id, world.alice.subjectId, async () => ({
      tenants: (await raw.query('SELECT id FROM tenentis.tenants')).rows,
      memberships: (await raw.query('SELECT tenant_id FROM tenentis.memberships')).rows,
    }));
    expect(result.tenants).toEqual([{ id: world.tenantA.id }]);
    expect(result.memberships.every((m) => m.tenant_id === world.tenantA.id)).toBe(true);
  });
});

describe('cross-tenant writes', () => {
  it("tenant A cannot update tenant B's record", async () => {
    await expect(asA((s) => contacts.updateContact(s, contactB.id, { displayName: 'hijacked' }))).rejects.toBeInstanceOf(
      NotFoundError,
    );
    const updated = await asAppWithRawContext(raw, world.tenantA.id, world.alice.subjectId, async () =>
      (await raw.query("UPDATE tenentis.contacts SET display_name = 'hijacked' WHERE id = $1", [contactB.id])).rowCount,
    );
    expect(updated).toBe(0);
    const stillB = await asB((s) => contacts.getContact(s, contactB.id));
    expect(stillB.display_name).toBe('B only');
  });

  it("tenant A cannot delete tenant B's record", async () => {
    await expect(asA((s) => contacts.deleteContact(s, contactB.id))).rejects.toBeInstanceOf(NotFoundError);
    const deleted = await asAppWithRawContext(raw, world.tenantA.id, world.alice.subjectId, async () =>
      (await raw.query('DELETE FROM tenentis.contacts WHERE id = $1', [contactB.id])).rowCount,
    );
    expect(deleted).toBe(0);
    await expect(asB((s) => contacts.getContact(s, contactB.id))).resolves.toMatchObject({ id: contactB.id });
  });

  it('tenant A cannot insert a record that belongs to tenant B', async () => {
    await expect(
      asAppWithRawContext(raw, world.tenantA.id, world.alice.subjectId, () =>
        raw.query("INSERT INTO tenentis.contacts (tenant_id, display_name) VALUES ($1, 'smuggled')", [world.tenantB.id]),
      ),
    ).rejects.toMatchObject({ code: '42501' }); // new row violates row-level security policy
  });

  it("tenant A cannot move its own record into tenant B", async () => {
    await expect(
      asAppWithRawContext(raw, world.tenantA.id, world.alice.subjectId, () =>
        raw.query('UPDATE tenentis.contacts SET tenant_id = $1 WHERE id = $2', [world.tenantB.id, contactA.id]),
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('tenant A cannot write audit events for tenant B or as another actor', async () => {
    await expect(
      asAppWithRawContext(raw, world.tenantA.id, world.alice.subjectId, () =>
        raw.query(
          "INSERT INTO tenentis.audit_events (tenant_id, actor_kind, actor_subject_id, event_type) VALUES ($1, 'subject', $2, 'x.y')",
          [world.tenantB.id, world.alice.subjectId],
        ),
      ),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      asAppWithRawContext(raw, world.tenantA.id, world.alice.subjectId, () =>
        raw.query(
          "INSERT INTO tenentis.audit_events (tenant_id, actor_kind, actor_subject_id, event_type) VALUES ($1, 'subject', $2, 'x.y')",
          [world.tenantA.id, world.bob.subjectId],
        ),
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });
});

describe('tenant-aware foreign keys', () => {
  it("rejects a child row in tenant A that references tenant B's parent (module API)", async () => {
    await expect(asA((s) => contacts.addNote(s, contactB.id, 'cross-tenant note'))).rejects.toBeInstanceOf(NotFoundError);
  });

  it('rejects the same reference at the database level (composite FK, which RLS alone would not stop)', async () => {
    await expect(
      asAppWithRawContext(raw, world.tenantA.id, world.alice.subjectId, () =>
        raw.query("INSERT INTO tenentis.contact_notes (contact_id, body) VALUES ($1, 'x')", [contactB.id]),
      ),
    ).rejects.toMatchObject({ code: '23503' });
  });

  it('accepts a child row referencing a parent in the same tenant', async () => {
    const note = await asA((s) => contacts.addNote(s, contactA.id, 'same-tenant note'));
    expect(note.contact_id).toBe(contactA.id);
  });
});

describe('missing or invalid tenant context fails closed', () => {
  it('with no context, reads return nothing', async () => {
    const rows = await asAppWithRawContext(raw, null, null, async () => (await raw.query('SELECT 1 FROM tenentis.contacts')).rows);
    expect(rows).toEqual([]);
  });

  it('with no context, writes are rejected', async () => {
    await expect(
      asAppWithRawContext(raw, null, null, () => raw.query("INSERT INTO tenentis.contacts (display_name) VALUES ('orphan')")),
    ).rejects.toMatchObject({ code: expect.stringMatching(/^(23502|42501)$/) });
  });

  it('with an empty-string context, reads return nothing', async () => {
    const rows = await asAppWithRawContext(raw, '', null, async () => (await raw.query('SELECT 1 FROM tenentis.contacts')).rows);
    expect(rows).toEqual([]);
  });

  it('a malformed tenant id raises instead of matching anything', async () => {
    await expect(
      asAppWithRawContext(raw, "' OR 1=1 --", null, () => raw.query('SELECT 1 FROM tenentis.contacts')),
    ).rejects.toMatchObject({ code: '22P02' });
  });

  it('withTenantTransaction refuses a context that was not issued by the authorizer', async () => {
    const forged = { tenantId: world.tenantB.id, subjectId: world.alice.subjectId, role: 'owner' as const };
    await expect(withTenantTransaction(pools.app, forged, async () => 'should not run')).rejects.toBeInstanceOf(
      TenantContextError,
    );
  });

  it('a syntactically valid but unknown tenant id is rejected by authorization', async () => {
    await expect(
      world.contextFor(world.alice, { ...world.tenantA, id: '00000000-0000-4000-8000-000000000000' }),
    ).rejects.toBeInstanceOf(AuthorizationError);
  });

  it('a tenant-scoped handler cannot switch tenant mid-transaction', async () => {
    await expect(
      asA((s) => s.db.query(sql`SELECT set_config('tenentis.tenant_id', ${world.tenantB.id}, true)`)),
    ).rejects.toThrow(/tenant context may not be changed/);
  });
});
