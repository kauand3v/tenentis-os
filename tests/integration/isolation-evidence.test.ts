import { describe, expect, it } from 'vitest';
import { formatEvidenceReport, runIsolationEvidence } from '../../src/demo/isolation-evidence.ts';
import { urls } from '../support/fixtures.ts';

// The buyer-facing demo must report exactly what the security gate proves.
// Runs against the same disposable database and real roles as the gate.
describe('isolation evidence report (pnpm demo:isolation)', () => {
  const EXPECTED = [
    'tenant-a-own-data',
    'tenant-b-own-data',
    'cross-tenant-route',
    'cross-tenant-read',
    'cross-tenant-update',
    'cross-tenant-delete',
    'cross-tenant-insert',
    'header-spoofing',
    'missing-context',
    'invalid-context',
    'inactive-membership',
    'pool-no-leak',
    'roles-restricted',
  ];

  it('every demonstrated property holds against the real roles', async () => {
    const u = urls();
    const report = await runIsolationEvidence({ app: u.app, authz: u.authz, admin: u.admin });
    const failed = report.checks.filter((c) => !c.passed);
    expect(failed, formatEvidenceReport(report)).toEqual([]);
    expect(report.checks.map((c) => c.id)).toEqual(EXPECTED);
    expect(report.passed).toBe(true);
    expect(report.postgresVersion).toMatch(/^\d+/);
  });

  it('is repeatable on the same database (unique synthetic tenants per run)', async () => {
    const u = urls();
    const second = await runIsolationEvidence({ app: u.app, authz: u.authz, admin: u.admin });
    expect(second.passed, formatEvidenceReport(second)).toBe(true);
  });

  it('refuses to run with NODE_ENV=production', async () => {
    const u = urls();
    await expect(
      runIsolationEvidence({ app: u.app, authz: u.authz, admin: u.admin }, { NODE_ENV: 'production' }),
    ).rejects.toThrow(/production/);
  });

  it('marks a failed property as FAIL in the printed report', () => {
    const text = formatEvidenceReport({
      postgresVersion: '16',
      passed: false,
      checks: [{ id: 'x', property: 'Example property', passed: false, evidence: 'observed something bad' }],
    });
    expect(text).toContain('[FAIL] Example property');
    expect(text).toContain('0/1 properties held. SOME PROPERTIES FAILED.');
  });
});
