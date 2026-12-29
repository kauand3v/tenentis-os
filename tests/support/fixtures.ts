import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { inject } from 'vitest';
import { createPool } from '../../src/db/pools.ts';
import { MembershipAuthorizer } from '../../src/identity/authorizer.ts';
import { createTrustedPrincipal, type TrustedPrincipal } from '../../src/identity/principal.ts';
import type { MembershipRole } from '../../src/identity/roles.ts';
import type { AuthorizedTenantContext } from '../../src/tenancy/context.ts';
import { TenantProvisioning, type Tenant } from '../../src/tenancy/provisioning.ts';

export const ISSUER = 'https://idp.test.tenentis.local';

export function urls() {
  return inject('tenentisDb');
}

export interface Pools {
  app: pg.Pool;
  authz: pg.Pool;
  admin: pg.Pool;
  end(): Promise<void>;
}

export function openPools(appMax = 5): Pools {
  const u = urls();
  const app = createPool('app', { connectionString: u.app, max: appMax });
  const authz = createPool('authz', { connectionString: u.authz, max: 3 });
  const admin = createPool('admin', { connectionString: u.admin, max: 3 });
  return { app, authz, admin, end: async () => void (await Promise.all([app.end(), authz.end(), admin.end()])) };
}

export interface Member {
  externalId: string;
  subjectId: string;
  principal: TrustedPrincipal;
  token: string;
}

export interface TwoTenantWorld {
  tenantA: Tenant;
  tenantB: Tenant;
  alice: Member; // owner of A
  bob: Member; // owner of B
  carol: Member; // viewer of A
  provisioning: TenantProvisioning;
  contextFor(member: Member, tenant: Tenant): Promise<AuthorizedTenantContext>;
  addMember(tenant: Tenant, role: MembershipRole): Promise<Member>;
}

const unique = () => randomBytes(5).toString('hex');

export async function createTwoTenantWorld(pools: Pools): Promise<TwoTenantWorld> {
  const provisioning = new TenantProvisioning(pools.admin, 'test-suite');
  const authorizer = new MembershipAuthorizer(pools.authz);
  const id = unique();
  const tenantA = await provisioning.createTenant({ slug: `tenant-a-${id}`, displayName: 'Tenant A' });
  const tenantB = await provisioning.createTenant({ slug: `tenant-b-${id}`, displayName: 'Tenant B' });

  async function addMember(tenant: Tenant, role: MembershipRole, name = `user-${unique()}`): Promise<Member> {
    const subject = await provisioning.ensureSubject({ issuer: ISSUER, externalId: name });
    await provisioning.grantMembership({ tenantId: tenant.id, subjectId: subject.id, role });
    return {
      externalId: name,
      subjectId: subject.id,
      principal: createTrustedPrincipal({ issuer: ISSUER, subject: name, verifiedBy: 'test' }),
      token: `tok_${randomBytes(18).toString('hex')}`,
    };
  }

  const alice = await addMember(tenantA, 'owner', `alice-${id}`);
  const bob = await addMember(tenantB, 'owner', `bob-${id}`);
  const carol = await addMember(tenantA, 'viewer', `carol-${id}`);

  return {
    tenantA,
    tenantB,
    alice,
    bob,
    carol,
    provisioning,
    contextFor: (member, tenant) => authorizer.authorize(member.principal, tenant.id),
    addMember: (tenant, role) => addMember(tenant, role),
  };
}

/** A raw client connected as a role, for database-level assertions. */
export async function rawClient(role: 'app' | 'authz' | 'admin' | 'migrator' | 'members' | 'worker' | 'eraser' | 'privileged'): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: urls()[role] });
  await client.connect();
  return client;
}

/** Runs `fn` as the app role inside a transaction with the given raw context, then rolls back. */
export async function asAppWithRawContext<T>(
  client: pg.Client,
  tenantId: string | null,
  subjectId: string | null,
  fn: () => Promise<T>,
): Promise<T> {
  await client.query('BEGIN');
  try {
    if (tenantId !== null) await client.query("SELECT set_config('tenentis.tenant_id', $1, true)", [tenantId]);
    if (subjectId !== null) await client.query("SELECT set_config('tenentis.subject_id', $1, true)", [subjectId]);
    return await fn();
  } finally {
    await client.query('ROLLBACK');
  }
}

/**
 * Test files share one database and run at the same time, and a worker takes
 * the jobs of every tenant. Whoever looks at jobs holds this lock meanwhile.
 */
export async function lockJobQueue(session: pg.Client): Promise<() => Promise<void>> {
  await session.query("SELECT pg_advisory_lock(hashtext('tests: job queue'))");
  return async () => void (await session.query("SELECT pg_advisory_unlock(hashtext('tests: job queue'))"));
}
