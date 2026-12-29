/**
 * pnpm dev:seed
 *
 * DEVELOPMENT ONLY. Idempotently ensures two synthetic tenants ("acme" and
 * "globex"), two subjects (alice, bob from issuer https://dev.local, matching
 * the default TENENTIS_DEV_TOKENS) and their owner memberships, then prints the
 * tenant ids. Re-running prints the same ids. Uses the admin pool, so every
 * change is audited.
 * Required environment: TENENTIS_ADMIN_DATABASE_URL
 */
import { isProduction } from '../config/runtime-mode.ts';
import { createPool, databaseUrlFromEnv } from '../db/pools.ts';
import { TenantProvisioning, type Tenant } from '../tenancy/provisioning.ts';

if (isProduction()) {
  console.error('dev:seed must not run in production; set NODE_ENV=development (an unset NODE_ENV means production)');
  process.exit(2);
}

const ISSUER = 'https://dev.local';
const pool = createPool('admin', { connectionString: databaseUrlFromEnv('admin'), max: 2 });
try {
  const prov = new TenantProvisioning(pool, 'dev-seed');

  async function ensureTenant(slug: string, displayName: string): Promise<Tenant> {
    const { rows } = await pool.query<Tenant>(
      'SELECT id, slug, display_name, status FROM tenentis.tenants WHERE slug = $1',
      [slug],
    );
    return rows[0] ?? prov.createTenant({ slug, displayName });
  }

  const acme = await ensureTenant('acme', 'Acme (synthetic dev tenant)');
  const globex = await ensureTenant('globex', 'Globex (synthetic dev tenant)');
  const alice = await prov.ensureSubject({ issuer: ISSUER, externalId: 'alice', displayName: 'Alice' });
  const bob = await prov.ensureSubject({ issuer: ISSUER, externalId: 'bob', displayName: 'Bob' });
  await prov.grantMembership({ tenantId: acme.id, subjectId: alice.id, role: 'owner' });
  await prov.grantMembership({ tenantId: globex.id, subjectId: bob.id, role: 'owner' });
  console.log(
    JSON.stringify(
      { acme: acme.id, globex: globex.id, members: { alice: 'owner of acme', bob: 'owner of globex' }, issuer: ISSUER },
      null,
      2,
    ),
  );
} finally {
  await pool.end();
}
