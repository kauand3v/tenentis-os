// Mistakes on purpose, for tests/unit/source-auditor.test.ts. Never imported.
import type { IncomingMessage } from 'node:http';
import pg from 'pg';
import { sql } from '../../../../src/db/sql.ts';
import type { TenantScope } from '../../../../src/db/tenant-transaction.ts';
import { createTrustedPrincipal, createVerifiedSubject } from '../../../../src/identity/principal.ts';
import { issueAuthorizedContext } from '../../../../src/tenancy/context.ts';

const storage = new pg.Pool();
let current: TenantScope | undefined;

export async function renamedPool(anything: pg.Pool) {
  return anything.query('SELECT 1');
}
export function tenantOf(req: IncomingMessage) {
  return req.headers['x-tenant-id'];
}
export const forged = issueAuthorizedContext({ tenantId: 'x', subjectId: 'y', role: 'owner' });
export const principal = createTrustedPrincipal({ issuer: 'i', subject: 's', verifiedBy: 'nobody' });
export const subject = createVerifiedSubject({ subjectId: 's', tenantId: 'x' });

async function save(scope: TenantScope) {
  await scope.db.query(sql`SELECT 1`);
}
export async function handler(scope: TenantScope) {
  save(scope);
  void scope.db.query(sql`SELECT 1`);
  setTimeout(() => void save(scope), 1000);
  current = scope;
  return [current, storage];
}
