import type pg from 'pg';
import { sql } from '../../../../src/db/sql.ts';
import { withTenantTransaction, type TenantScope } from '../../../../src/db/tenant-transaction.ts';
import type { AuthorizedTenantContext } from '../../../../src/tenancy/context.ts';

async function save(scope: TenantScope) {
  await scope.db.query(sql`SELECT 1`);
}
export async function handler(pool: pg.Pool, ctx: AuthorizedTenantContext) {
  return withTenantTransaction(pool, ctx, async (scope) => {
    await new Promise((resolve) => setTimeout(resolve, 1));
    await save(scope);
    return scope.db.query(sql`SELECT 1`);
  });
}
