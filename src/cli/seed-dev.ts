/**
 * pnpm dev:seed
 *
 * DEVELOPMENT ONLY. Creates two tenants, two subjects with memberships and
 * prints the tenant ids. Uses the admin pool, so every action is audited.
 * Required environment: TENENTIS_ADMIN_DATABASE_URL
 */
import { createPool, databaseUrlFromEnv } from '../db/pools.ts';
import { TenantProvisioning } from '../tenancy/provisioning.ts';

if (process.env.NODE_ENV === 'production') {
  console.error('dev:seed must not run in production');
  process.exit(2);
}

const pool = createPool('admin', { connectionString: databaseUrlFromEnv('admin'), max: 2 });
try {
  const prov = new TenantProvisioning(pool, 'dev-seed');
  const suffix = Date.now().toString(36);
  const acme = await prov.createTenant({ slug: `acme-${suffix}`, displayName: 'Acme (dev)' });
  const globex = await prov.createTenant({ slug: `globex-${suffix}`, displayName: 'Globex (dev)' });
  const alice = await prov.ensureSubject({ issuer: 'https://dev.local', externalId: 'alice', displayName: 'Alice' });
  const bob = await prov.ensureSubject({ issuer: 'https://dev.local', externalId: 'bob', displayName: 'Bob' });
  await prov.grantMembership({ tenantId: acme.id, subjectId: alice.id, role: 'owner' });
  await prov.grantMembership({ tenantId: globex.id, subjectId: bob.id, role: 'owner' });
  console.log(JSON.stringify({ acme: acme.id, globex: globex.id, alice: 'alice -> acme (owner)', bob: 'bob -> globex (owner)' }, null, 2));
} finally {
  await pool.end();
}
