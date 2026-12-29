import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { recordAuditEvent } from '../audit/audit.ts';
import { runBootstrap } from '../db/bootstrap.ts';
import { MIGRATIONS_DIR, runMigrations } from '../db/migrate.ts';
import { createPool } from '../db/pools.ts';
import { withTenantTransaction } from '../db/tenant-transaction.ts';
import { JobQueue } from '../jobs/queue.ts';
import { createInvitation } from '../tenancy/members.ts';
import { sql } from '../db/sql.ts';
import { defineField } from '../extensions/repository.ts';
import { MembershipAuthorizer } from '../identity/authorizer.ts';
import { createTrustedPrincipal, type TrustedPrincipal } from '../identity/principal.ts';
import * as contacts from '../modules/contacts/repository.ts';
import type { AuthorizedTenantContext } from '../tenancy/context.ts';
import { TenantProvisioning } from '../tenancy/provisioning.ts';
import { assertLocalTarget } from './attack-simulator.ts';

/** Role URLs of a throwaway Tenentis database. */
export interface DisposableDatabase {
  readonly privileged: string;
  readonly migrator: string;
  readonly app: string;
  /** The app role without the pooler. Same as `app` when none is used. */
  readonly appDirect: string;
  readonly authz: string;
  readonly admin: string;
  readonly members: string;
  readonly worker: string;
  readonly eraser: string;
}

function withDatabase(url: string, database: string, user?: string, password?: string, via?: string): string {
  const u = new URL(url);
  if (via) {
    const pooler = new URL(via);
    u.hostname = pooler.hostname;
    u.port = pooler.port;
  }
  u.pathname = `/${database}`;
  if (user !== undefined) u.username = user;
  if (password !== undefined) u.password = password;
  return u.toString();
}

/**
 * Creates a uniquely named database on a local throwaway server, runs `work`
 * and drops it. Roles are cluster-wide, so bootstrap resets the passwords of
 * the tenentis_* roles on that server. `poolerUrl` routes the runtime roles
 * through a pooler in front of the same server.
 */
export async function withDisposableDatabase<T>(
  adminUrl: string,
  work: (db: DisposableDatabase) => Promise<T>,
  options: { poolerUrl?: string; migrationsDir?: string | null } = {},
): Promise<T> {
  assertLocalTarget(adminUrl);
  if (options.poolerUrl) assertLocalTarget(options.poolerUrl);
  const database = `tenentis_assurance_${randomBytes(6).toString('hex')}`;
  const onServer = async (text: string): Promise<void> => {
    const client = new pg.Client({ connectionString: adminUrl, application_name: 'tenentis-assurance-setup' });
    await client.connect();
    try {
      await client.query(text);
    } finally {
      await client.end();
    }
  };
  await onServer(`CREATE DATABASE ${database}`);
  try {
    const pw = (): string => randomBytes(24).toString('base64url');
    const passwords = { migrator: pw(), app: pw(), authz: pw(), admin: pw(), members: pw(), worker: pw(), eraser: pw() };
    const privileged = withDatabase(adminUrl, database);
    await runBootstrap(privileged, passwords);
    const migrator = withDatabase(adminUrl, database, 'tenentis_migrator', passwords.migrator);
    if (options.migrationsDir !== null) await runMigrations(migrator, options.migrationsDir ?? MIGRATIONS_DIR);
    return await work({
      privileged,
      migrator,
      app: withDatabase(adminUrl, database, 'tenentis_app', passwords.app, options.poolerUrl),
      appDirect: withDatabase(adminUrl, database, 'tenentis_app', passwords.app),
      authz: withDatabase(adminUrl, database, 'tenentis_authz', passwords.authz, options.poolerUrl),
      admin: withDatabase(adminUrl, database, 'tenentis_admin', passwords.admin, options.poolerUrl),
      members: withDatabase(adminUrl, database, 'tenentis_members', passwords.members, options.poolerUrl),
      worker: withDatabase(adminUrl, database, 'tenentis_worker', passwords.worker, options.poolerUrl),
      eraser: withDatabase(adminUrl, database, 'tenentis_eraser', passwords.eraser, options.poolerUrl),
    });
  } finally {
    await onServer(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
  }
}

export interface SyntheticMember {
  readonly tenantId: string;
  readonly subjectId: string;
  readonly principal: TrustedPrincipal;
  readonly context: AuthorizedTenantContext;
}

export interface SyntheticWorld {
  readonly a: SyntheticMember;
  readonly b: SyntheticMember;
}

const ISSUER = 'https://assurance.tenentis.invalid';

/** A principal for a synthetic subject; no credentials are involved. */
export const syntheticPrincipal = (externalId: string): TrustedPrincipal =>
  createTrustedPrincipal({ issuer: ISSUER, subject: externalId, verifiedBy: 'assurance' });

/** Two tenants with one owner each and at least one row in every current tenant table. */
export async function seedSyntheticTenants(db: Pick<DisposableDatabase, 'app' | 'authz' | 'admin' | 'members'>): Promise<SyntheticWorld> {
  const app = createPool('app', { connectionString: db.app, max: 1 });
  const authz = createPool('authz', { connectionString: db.authz, max: 1 });
  const admin = createPool('admin', { connectionString: db.admin, max: 1 });
  const members = createPool('members', { connectionString: db.members, max: 1 });
  const queue = new JobQueue([randomBytes(32).toString('base64url')]);
  try {
    const provisioning = new TenantProvisioning(admin, 'isolation-assurance');
    const authorizer = new MembershipAuthorizer(authz);
    const run = randomBytes(4).toString('hex');
    const seed = async (label: 'a' | 'b'): Promise<SyntheticMember> => {
      const tenant = await provisioning.createTenant({ slug: `assurance-${label}-${run}`, displayName: `Synthetic ${label.toUpperCase()}` });
      const externalId = `owner-${label}-${run}`;
      const subject = await provisioning.ensureSubject({ issuer: ISSUER, externalId });
      await provisioning.grantMembership({ tenantId: tenant.id, subjectId: subject.id, role: 'owner' });
      const principal = syntheticPrincipal(externalId);
      const context = await authorizer.authorize(principal, tenant.id);
      await withTenantTransaction(app, context, async (scope) => {
        await defineField(scope, { entityType: 'contact', key: 'tier', label: 'Tier', dataType: 'text' });
        const contact = await contacts.createContact(scope, { displayName: `Synthetic contact ${label}` });
        await contacts.addNote(scope, contact.id, `Synthetic note ${label}`);
        await recordAuditEvent(scope, { eventType: 'assurance.seeded' });
        await queue.enqueue(scope, { type: 'assurance.synthetic', payload: null });
        await scope.db.query(sql`INSERT INTO tenentis.idempotency_keys (key, request_hash) VALUES ('synthetic-key', ${randomBytes(32)})`);
      });
      await withTenantTransaction(members, context, (scope) => createInvitation(scope, { role: 'viewer' }));
      return { tenantId: tenant.id, subjectId: subject.id, principal, context };
    };
    return { a: await seed('a'), b: await seed('b') };
  } finally {
    await Promise.all([app.end(), authz.end(), admin.end(), members.end()]);
  }
}
