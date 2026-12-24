import { expect, it } from 'vitest';
import { auditSource } from '../../src/assurance/source-auditor.ts';
import { config, ROOT } from '../support/assurance.ts';

it('reports each kind of mistake once, and nothing in the correct file', async () => {
  const audit = await auditSource(`${ROOT}tests/fixtures/source-audit`, { ...config, source: { include: ['src'], trusted: {} } });
  expect(audit.findings.map((f) => f.id).sort()).toEqual([
    'context-forged:src/aliased.ts:1',
    'context-forged:src/aliased.ts:2',
    'context-forged:src/bad.ts:1',
    'principal-forged:src/aliased.ts:1',
    'principal-forged:src/bad.ts:1',
    'raw-connection:src/bad.ts:1',
    'raw-query:src/bad.ts:1',
    'scope-stored:src/bad.ts:1',
    'subject-forged:src/aliased.ts:1',
    'subject-forged:src/bad.ts:1',
    'tenant-from-header:src/bad.ts:1',
    'unawaited-tenant-work:src/bad.ts:1',
    'unawaited-tenant-work:src/bad.ts:2',
    'work-after-transaction:src/bad.ts:1',
  ]);
  expect(audit.entryPoints).toEqual(['src/aliased.ts:11 run', 'src/good.ts:10 withTenantTransaction']);
}, 30_000);

it('the repository itself has no finding, and every trusted file still exists', async () => {
  expect((await auditSource(ROOT, config)).findings).toEqual([]);
}, 30_000);
