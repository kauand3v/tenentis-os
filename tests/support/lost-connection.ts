// Runs as its own process; see tests/integration/lost-connection.test.ts.
import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import { createPool } from '../../src/db/pools.ts';
import { sql } from '../../src/db/sql.ts';
import { withTenantTransaction } from '../../src/db/tenant-transaction.ts';
import { MembershipAuthorizer } from '../../src/identity/authorizer.ts';
import { createTrustedPrincipal } from '../../src/identity/principal.ts';
import { TenantProvisioning } from '../../src/tenancy/provisioning.ts';

const app = createPool('app', { connectionString: process.env.APP_URL!, max: 2 });
const authz = createPool('authz', { connectionString: process.env.AUTHZ_URL!, max: 1 });
const admin = createPool('admin', { connectionString: process.env.ADMIN_URL!, max: 2 });

const id = randomBytes(4).toString('hex');
const provisioning = new TenantProvisioning(admin, 'lost-connection');
const tenant = await provisioning.createTenant({ slug: `lost-${id}`, displayName: 'Lost connection' });
const subject = await provisioning.ensureSubject({ issuer: 'https://idp.test', externalId: id });
await provisioning.grantMembership({ tenantId: tenant.id, subjectId: subject.id, role: 'owner' });
const ctx = await new MembershipAuthorizer(authz).authorize(createTrustedPrincipal({ issuer: 'https://idp.test', subject: id, verifiedBy: 'test' }), tenant.id);
const pause = () => new Promise((resolve) => setTimeout(resolve, 100));

await withTenantTransaction(app, ctx, async (scope) => {
  const row = await scope.db.one<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
  await app.query('SELECT pg_terminate_backend($1)', [row!.pid]);
  await pause(); // the error arrives while no query is running
  await scope.db.query(sql`SELECT 1`);
}).catch(() => console.log('tenant operation rejected'));

// Provisioning checks out its own client: kill it as soon as it is handed over.
const connect = admin.connect.bind(admin) as () => Promise<pg.PoolClient>;
let armed = true;
admin.connect = (async () => {
  const client = await connect();
  if (armed) {
    armed = false;
    const { rows } = await client.query('SELECT pg_backend_pid() AS pid');
    const query = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
    client.query = (async (...args: unknown[]) => {
      const result = await query(...args);
      if (args[0] === 'BEGIN') {
        const killer = await connect();
        await killer.query('SELECT pg_terminate_backend($1)', [rows[0].pid]);
        killer.release();
        await pause();
      }
      return result;
    }) as never;
  }
  return client;
}) as never;
await provisioning.createTenant({ slug: `lost2-${id}`, displayName: 'x' }).catch(() => console.log('provisioning rejected'));

await withTenantTransaction(app, ctx, (scope) => scope.db.query(sql`SELECT 1`));
console.log('next operation works');
await Promise.all([app.end(), authz.end(), admin.end()]);
