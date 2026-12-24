import { randomBytes } from 'node:crypto';
import { expect, it } from 'vitest';
import { runAttackSimulation } from '../../src/assurance/attack-simulator.ts';
import { parseAssuranceConfig } from '../../src/assurance/config.ts';
import { withDisposableDatabase } from '../../src/assurance/disposable.ts';
import { snapshotDatabase } from '../../src/assurance/gate.ts';
import { analyzePolicies } from '../../src/assurance/policy-analyzer.ts';
import { adminUrl, execute } from '../support/assurance.ts';

// The analyzer and the attacks must not depend on Tenentis itself: bigint
// tenant ids, another setting, quoted names and an identity column.
const other = parseAssuranceConfig({
  schemas: ['shop'], tenantColumn: 'account_id', tenantColumnOverrides: { 'shop.accounts': 'id' }, runtimeRoles: ['assurance_shop'],
  tenantContextExpressions: ["(current_setting('shop.account'::text, true))::bigint"], tenantSetting: 'shop.account',
});
const SCHEMA = `
  CREATE SCHEMA shop; GRANT USAGE ON SCHEMA shop TO assurance_shop;
  CREATE TABLE shop.accounts (id bigint PRIMARY KEY, name text NOT NULL);
  CREATE TABLE shop."Order Lines" (account_id bigint NOT NULL REFERENCES shop.accounts, id bigint GENERATED ALWAYS AS IDENTITY, "Note" text, PRIMARY KEY (account_id, id));
  INSERT INTO shop.accounts VALUES (1, 'one'), (2, 'two');
  INSERT INTO shop."Order Lines" (account_id, "Note") VALUES (1, 'a'), (2, 'b'), (2, NULL);
  ALTER TABLE shop.accounts ENABLE ROW LEVEL SECURITY; ALTER TABLE shop.accounts FORCE ROW LEVEL SECURITY;
  ALTER TABLE shop."Order Lines" ENABLE ROW LEVEL SECURITY; ALTER TABLE shop."Order Lines" FORCE ROW LEVEL SECURITY;
  CREATE POLICY own ON shop.accounts USING (id = current_setting('shop.account', true)::bigint);
  CREATE POLICY own ON shop."Order Lines" USING (account_id = current_setting('shop.account', true)::bigint);
  GRANT SELECT ON shop.accounts TO assurance_shop;
  GRANT SELECT, INSERT, UPDATE, DELETE ON shop."Order Lines" TO assurance_shop;`;

it('works on a schema that is not Tenentis', async () => {
  const password = randomBytes(18).toString('hex');
  await withDisposableDatabase(adminUrl(), async (db) => {
    await execute(db.privileged, `CREATE ROLE assurance_shop LOGIN PASSWORD '${password}'; ${SCHEMA}`);
    try {
      await execute(db.privileged, 'DO $$ BEGIN EXECUTE format(\'GRANT CONNECT ON DATABASE %I TO assurance_shop\', current_database()); END $$');
      const url = new URL(db.privileged);
      url.username = 'assurance_shop';
      url.password = password;
      const examine = async () => {
        const snapshot = await snapshotDatabase(url.toString(), other);
        const target = { runtimeUrl: url.toString(), tenantA: { tenantId: '1', subjectId: null }, tenantB: { tenantId: '2', subjectId: null }, dataIsSynthetic: true as const };
        return { analysis: analyzePolicies(snapshot, other), scenarios: await runAttackSimulation(target, snapshot, other) };
      };
      const good = await examine();
      expect(good.analysis.findings).toEqual([]);
      expect(good.scenarios.filter((s) => s.status !== 'held').map((s) => s.id)).toEqual(['privileged-role:owner:read']); // no owner URL given

      await execute(db.privileged, `CREATE POLICY everyone ON shop."Order Lines" FOR SELECT USING (true)`);
      const bad = await examine();
      expect(bad.analysis.findings.map((f) => f.id)).toEqual(['policy-open:shop.Order Lines:everyone:USING']);
      expect(bad.scenarios.filter((s) => s.status === 'violated').map((s) => s.id)).toContain('read:shop.Order Lines:by-tenant');
    } finally {
      await execute(db.privileged, 'DROP OWNED BY assurance_shop; DROP ROLE assurance_shop');
    }
  }, { migrationsDir: null });
});
