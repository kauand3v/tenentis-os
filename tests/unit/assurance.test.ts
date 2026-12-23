import { describe, expect, it } from 'vitest';
import { parseAssuranceConfig } from '../../src/assurance/config.ts';
import { classifyExpression } from '../../src/assurance/expression.ts';
import { scanMigrationText } from '../../src/assurance/migration-guard.ts';
import type { Finding } from '../../src/assurance/policy-analyzer.ts';
import { buildReport, formatMarkdown, type ReportInput } from '../../src/assurance/report.ts';
import type { ScenarioResult } from '../../src/assurance/scenario.ts';
import { config } from '../support/assurance.ts';

describe('policy expressions', () => {
  const ctx = ['tenentis.current_tenant_id()', "(current_setting('app.tenant_id'::text))::uuid"];
  it.each([
    ['(tenant_id = tenentis.current_tenant_id())', 'bound'],
    ['(tenentis.current_tenant_id() = tenant_id)', 'bound'],
    ["(tenant_id = (current_setting('app.tenant_id'::text))::uuid)", 'bound'],
    ['(tenant_id = ( SELECT tenentis.current_tenant_id() AS current_tenant_id))', 'bound'],
    ["((tenant_id = tenentis.current_tenant_id()) AND (kind = 'a OR b'::text))", 'bound'],
    ['((tenant_id = tenentis.current_tenant_id()) OR ((tenant_id = tenentis.current_tenant_id()) AND shared))', 'bound'],
    ['true', 'always-true'],
    ['(true OR (tenant_id = tenentis.current_tenant_id()))', 'always-true'],
    ['false', 'always-false'],
    ['((tenant_id = tenentis.current_tenant_id()) OR (tenentis.current_tenant_id() IS NULL))', 'unproven'],
    ['((tenant_id = tenentis.current_tenant_id()) OR is_public)', 'unproven'],
    ['(NOT (tenant_id = tenentis.current_tenant_id()))', 'unproven'],
    ['(tenant_id <> tenentis.current_tenant_id())', 'unproven'],
    ['(tenant_id >= tenentis.current_tenant_id())', 'unproven'],
    ['(tenant_id = COALESCE(tenentis.current_tenant_id(), tenant_id))', 'unproven'],
    ['(tenant_id = tenant_id)', 'unproven'],
    ['((tenant_id = tenentis.current_tenant_id()) IS NOT FALSE)', 'unproven'],
    ['(other_id = tenentis.current_tenant_id())', 'unproven'],
    ['CASE WHEN (tenant_id = tenentis.current_tenant_id()) THEN true ELSE true END', 'unproven'],
    ["(note = 'tenant_id = tenentis.current_tenant_id()'::text)", 'unproven'],
    [null, 'unproven'],
  ])('%s is %s', (expression, verdict) => {
    expect(classifyExpression(expression, 'tenant_id', ctx)).toBe(verdict);
  });
});

describe('config', () => {
  const valid = { schemas: ['app'], tenantColumn: 'tenant_id', runtimeRoles: ['app'], tenantContextExpressions: ['f()'], tenantSetting: 'app.tenant' };
  it('accepts a minimal config and fails on high by default', () => {
    expect(parseAssuranceConfig(valid)).toMatchObject({ failOn: 'high', accepted: [], crossTenantRoles: [] });
  });
  it.each([
    ['a typo', { ...valid, runtimeRole: ['x'] }, /unknown key "runtimeRole"/],
    ['no runtime role', { ...valid, runtimeRoles: [] }, /runtimeRoles/],
    ['an acceptance without a date', { ...valid, accepted: [{ id: 'x', reason: 'y' }] }, /expiry date/],
    ['a cross-tenant role without a reason', { ...valid, crossTenantRoles: [{ role: 'r', access: 'read', tables: ['a.b'] }] }, /reason/],
    ['a role that is both', { ...valid, crossTenantRoles: [{ role: 'app', access: 'read', tables: ['a.b'], reason: 'r' }] }, /cannot be both/],
    ['an unknown severity', { ...valid, failOn: 'severe' }, /failOn/],
    ['a list', [], /JSON object/],
  ])('refuses %s', (_name, input, message) => {
    expect(() => parseAssuranceConfig(input)).toThrow(message);
  });
});

describe('migration text', () => {
  it('ignores comments and reports the line', () => {
    expect(scanMigrationText('m', '-- DISABLE ROW LEVEL SECURITY\n/* BYPASSRLS */\nALTER ROLE a NOBYPASSRLS;')).toEqual([]);
    expect(scanMigrationText('m', '-- x\nSET row_security = off;')[0]).toMatchObject({ rule: 'text-row-security-off', evidence: 'line 2: row_security = off' });
  });
});

describe('report', () => {
  const finding: Finding = { id: 'rule:thing', rule: 'rule', severity: 'high', object: 'thing', summary: 's', evidence: 'a | b', why: 'w', fix: 'f' };
  const result = (status: ScenarioResult['status']): ScenarioResult => ({ id: status, family: 'read', object: 'o', title: 't', status, observed: '<x>', durationMs: 1 });
  const report = (part: Partial<ReportInput>, accepted: { id: string; reason: string; expires: string }[] = []) =>
    buildReport({
      tool: { version: '0', commit: null, uncommittedChanges: null }, command: 'c', startedAt: new Date('2026-01-01'), finishedAt: new Date('2026-01-02'),
      environment: { postgres: '16', node: 'v', platform: 'p', connectionPaths: [] }, config: { ...config, accepted }, tenantTables: [], policies: [], coverage: [],
      migrations: [], source: null, findings: [], scenarios: [result('held')], timings: [], notRun: [], ...part,
    });

  it('never counts a missing answer as success', () => {
    expect(report({}).verdict).toBe('held');
    expect(report({ scenarios: [result('held'), result('not-tested')] }).verdict).toBe('incomplete');
    expect(report({ scenarios: [result('inconclusive')] }).verdict).toBe('incomplete');
    expect(report({ scenarios: [result('not-tested'), result('violated')] }).verdict).toBe('violated');
    expect(report({ findings: [finding] }).verdict).toBe('violated');
    expect(report({ findings: [{ ...finding, severity: 'medium' }] }).verdict).toBe('held');
  });
  it('accepts a finding until the expiry date, and keeps it in the report', () => {
    const accepted = report({ findings: [finding] }, [{ id: 'rule:thing', reason: 'known', expires: '2026-01-02' }]);
    expect(accepted).toMatchObject({ verdict: 'held', findings: [{ accepted: { reason: 'known' } }] });
    expect(report({ findings: [finding] }, [{ id: 'rule:thing', reason: 'known', expires: '2026-01-01' }]).verdict).toBe('violated');
    expect(report({}, [{ id: 'gone', reason: 'x', expires: '2027-01-01' }]).findings[0]!.id).toBe('stale-acceptance:gone');
  });
  it('escapes table cells', () => {
    const text = formatMarkdown(report({ findings: [finding] }));
    expect(text).toContain('a \\| b');
    expect(text).toContain('&lt;x>');
  });
});
