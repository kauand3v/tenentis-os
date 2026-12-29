import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { guardMigrations } from '../../src/assurance/migration-guard.ts';
import { applyAcceptances } from '../../src/assurance/policy-analyzer.ts';
import { MIGRATIONS_DIR } from '../../src/db/migrate.ts';
import { adminUrl, config } from '../support/assurance.ts';

async function guard(sql: string, overrides = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'guard-test-'));
  try {
    await cp(MIGRATIONS_DIR, dir, { recursive: true });
    await writeFile(join(dir, '0099_change.sql'), sql);
    return await guardMigrations(adminUrl(), { ...config, ...overrides }, dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const C = 'tenentis.contacts';
describe('migration guard', () => {
  it.each<[string, string, string]>([
    ['disables RLS', `ALTER TABLE ${C} DISABLE ROW LEVEL SECURITY;`, `critical rls-removed:0099_change.sql:${C}`],
    ['disables RLS with dynamic SQL', `DO $$ BEGIN EXECUTE 'ALTER TABLE ${C} DISABLE' || ' ROW LEVEL' || ' SECURITY'; END $$;`, `critical rls-removed:0099_change.sql:${C}`],
    ['disables RLS only for a while', `ALTER TABLE ${C} DISABLE ROW LEVEL SECURITY; ALTER TABLE ${C} ENABLE ROW LEVEL SECURITY;`, 'high text-rls-switched-off:0099_change.sql'],
    ['removes FORCE', `ALTER TABLE ${C} NO FORCE ROW LEVEL SECURITY;`, `high force-rls-removed:0099_change.sql:${C}`],
    ['drops the policy', `DROP POLICY tenant_isolation ON ${C};`, `medium policy-removed:0099_change.sql:${C}.tenant_isolation`],
    ['weakens the policy', `ALTER POLICY tenant_isolation ON ${C} USING (true);`, `high policy-changed:0099_change.sql:${C}.tenant_isolation`],
    ['adds an open policy', `CREATE POLICY p ON ${C} FOR SELECT USING (true);`, `critical open-policy-added:0099_change.sql:${C}.p`],
    ['rewrites the tenant function', `CREATE OR REPLACE FUNCTION tenentis.current_tenant_id() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULL::uuid $$;`, 'critical guard-function-changed:0099_change.sql:tenentis.current_tenant_id()'],
    ['rewrites the audit trigger function', `CREATE OR REPLACE FUNCTION tenentis.reject_audit_mutation() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN OLD; END $$;`, 'high guard-function-changed:0099_change.sql:tenentis.reject_audit_mutation()'],
    ['drops the audit trigger', 'DROP TRIGGER audit_events_immutable ON tenentis.audit_events;', 'high trigger-weakened:0099_change.sql:tenentis.audit_events.audit_events_immutable'],
    ['leaves the audit trigger on for replicas only', 'ALTER TABLE tenentis.audit_events ENABLE REPLICA TRIGGER audit_events_immutable;', 'high trigger-weakened:0099_change.sql:tenentis.audit_events.audit_events_immutable'],
    ['drops a composite foreign key', 'ALTER TABLE tenentis.contact_notes DROP CONSTRAINT contact_notes_tenant_id_contact_id_fkey;', 'high constraint-weakened:0099_change.sql:tenentis.contact_notes.contact_notes_tenant_id_contact_id_fkey'],
    ['drops the tenant column', `ALTER TABLE tenentis.contact_notes DROP COLUMN tenant_id CASCADE;`, 'critical tenant-key-removed:0099_change.sql:tenentis.contact_notes'],
    ['widens a role', `GRANT SELECT ON ${C} TO tenentis_authz;`, `high privilege-added:0099_change.sql:${C}/tenentis_authz`],
    ['grants to PUBLIC', `GRANT SELECT ON ${C} TO PUBLIC;`, `high public-grant-added:0099_change.sql:${C}`],
    ['turns a function into SECURITY DEFINER', 'ALTER FUNCTION tenentis.jsonb_is_flat_object(jsonb) SECURITY DEFINER;', 'high function-became-definer:0099_change.sql:tenentis.jsonb_is_flat_object(doc jsonb)'],
  ])('reports a migration that %s', async (_name, sql, expected) => {
    const { findings } = await guard(sql);
    expect(findings.map((f) => `${f.severity} ${f.id}`)).toContain(expected);
  });

  it('stays quiet for a new module table and a policy recreated unchanged', async () => {
    const { findings, migrations } = await guard(`
      -- never DISABLE ROW LEVEL SECURITY here
      CREATE TABLE tenentis.tasks (tenant_id uuid NOT NULL DEFAULT tenentis.current_tenant_id(), id uuid NOT NULL, PRIMARY KEY (tenant_id, id));
      GRANT SELECT ON tenentis.tasks TO tenentis_app;
      SELECT tenentis.apply_tenant_isolation('tenentis.tasks');
      DROP POLICY tenant_isolation ON ${C};
      CREATE POLICY tenant_isolation ON ${C} FOR ALL TO tenentis_app
        USING (tenant_id = tenentis.current_tenant_id()) WITH CHECK (tenant_id = tenentis.current_tenant_id());`, { migrationsReviewedThrough: '0008' });
    expect(findings).toEqual([]);
    expect(migrations).toEqual(['0099_change.sql']);
  });

  it('every finding of medium or above on the shipped migrations was accepted with a reason', async () => {
    const { findings } = await guard('SELECT 1;');
    const open = applyAcceptances(findings, config).filter((f) => !f.accepted && ['critical', 'high', 'medium'].includes(f.severity));
    expect(open).toEqual([]);
  });

  it('shows the new roles of 0005 and 0006 to whoever reviews them for the first time', async () => {
    const { findings } = await guard('SELECT 1;', { migrationsReviewedThrough: '0004' });
    const high = findings.filter((f) => f.severity === 'high').map((f) => f.object);
    expect(high).toEqual(expect.arrayContaining(['tenentis.memberships/tenentis_members', 'tenentis.subjects/tenentis_members']));
  });

  it('compares only migrations after migrationsReviewedThrough', async () => {
    const { findings, migrations } = await guard(`ALTER TABLE ${C} DISABLE ROW LEVEL SECURITY;`, { migrationsReviewedThrough: '0099' });
    expect(findings).toEqual([]);
    expect(migrations).toEqual([]);
  });
});
