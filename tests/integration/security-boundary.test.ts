import { afterAll, beforeAll, expect, it } from 'vitest';
import { withTenantTransaction } from '../../src/db/tenant-transaction.ts';
import { createContact } from '../../src/modules/contacts/repository.ts';
import { createTwoTenantWorld, openPools, rawClient, type Pools, type TwoTenantWorld } from '../support/fixtures.ts';

// What an attacker with free SQL as the application role can and cannot do.
// docs/architecture/threat-model.md (T14) describes this limit. If the first
// expectation ever fails, the limit is gone and that page must change.
let pools: Pools;
let world: TwoTenantWorld;

beforeAll(async () => {
  pools = openPools();
  world = await createTwoTenantWorld(pools);
  await withTenantTransaction(pools.app, await world.contextFor(world.bob, world.tenantB), (scope) => createContact(scope, { displayName: 'of-b' }));
});
afterAll(() => pools.end());

it('free SQL as the application role can choose a tenant whose id it knows, but cannot discover one, reach two at once, or use identities', async () => {
  const client = await rawClient('app');
  try {
    const rows = async (text: string, values: unknown[] = []) => (await client.query(text, values)).rows;
    const context = "SELECT set_config('tenentis.tenant_id', $1, true)";

    await client.query('BEGIN');
    expect(await rows('SELECT id FROM tenentis.tenants')).toEqual([]); // no list of tenants to choose from
    await client.query(context, [world.tenantB.id]);
    expect(await rows('SELECT display_name FROM tenentis.contacts')).toEqual([{ display_name: 'of-b' }]); // the limit
    await client.query(context, [world.tenantA.id]);
    expect(await rows('SELECT display_name FROM tenentis.contacts')).toEqual([]); // one tenant at a time
    await expect(client.query('SELECT issuer FROM tenentis.subjects')).rejects.toMatchObject({ code: '42501' });
    await client.query('ROLLBACK');

    await client.query('BEGIN');
    await client.query(context, [world.tenantB.id]);
    await expect(client.query("UPDATE tenentis.memberships SET role = 'owner'")).rejects.toMatchObject({ code: '42501' });
    await client.query('ROLLBACK');
  } finally {
    await client.end();
  }
});

it('a context object that the authorizer did not issue is refused, even a perfect copy', async () => {
  const real = await world.contextFor(world.alice, world.tenantA);
  for (const forged of [{ ...real }, { ...real, tenantId: world.tenantB.id }, Object.create(real), structuredClone(real)]) {
    await expect(withTenantTransaction(pools.app, forged, async () => 'ran')).rejects.toThrow(/not issued by the membership authorizer/);
  }
  expect(() => Object.assign(real, { tenantId: world.tenantB.id })).toThrow(TypeError);
});
