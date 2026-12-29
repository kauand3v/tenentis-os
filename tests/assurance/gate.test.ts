import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AssuranceReport } from '../../src/assurance/report.ts';
import { withDisposableDatabase, seedSyntheticTenants } from '../../src/assurance/disposable.ts';
import { adminUrl, execute, ROOT } from '../support/assurance.ts';

let dir: string;
beforeAll(async () => void (dir = await mkdtemp(join(tmpdir(), 'assurance-cli-'))));
afterAll(() => rm(dir, { recursive: true, force: true }));

function assurance(args: string[], env: Record<string, string> = {}): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, [`${ROOT}src/cli/assurance.ts`, ...args], { env: { PATH: process.env.PATH!, HOME: process.env.HOME!, ...env }, maxBuffer: 1 << 26 }, (error, out, err) =>
      resolve({ code: error ? Number(error.code) : 0, out, err }));
  });
}

describe('pnpm assurance', () => {
  it('gate: exits 0, writes evidence without credentials, and repeats the same outcome digest', async () => {
    const pooler: Record<string, string> = process.env.TENENTIS_TEST_POOLER_URL ? { TENENTIS_ASSURANCE_POOLER_URL: process.env.TENENTIS_TEST_POOLER_URL } : {};
    const env = { TENENTIS_ASSURANCE_ADMIN_URL: adminUrl(), ...pooler };
    const first = await assurance(['gate', '--format', 'json', '--out', dir], env);
    expect(first.err).not.toMatch(/^assurance:/m);
    expect(first.code).toBe(0);
    const report = JSON.parse(first.out) as AssuranceReport;
    expect(report).toMatchObject({ format: 'tenentis-assurance/1', verdict: 'held', blocking: [] });
    expect(new Set(report.scenarios.map((s) => s.family)).size).toBe(15);
    expect(report.policies).not.toHaveLength(0);
    expect(report.controls.map((c) => c.status).filter((s) => s !== 'PASS')).toEqual(pooler.TENENTIS_ASSURANCE_POOLER_URL ? [] : ['NOT APPLICABLE']);
    expect(report.limitations).not.toHaveLength(0);
    const files = (await Promise.all(['evidence.json', 'evidence.md'].map((f) => readFile(join(dir, f), 'utf8')))).join();
    expect(files).not.toContain(new URL(adminUrl()).password);
    expect(files).not.toMatch(/postgres(ql)?:\/\//);
    const second = JSON.parse((await assurance(['gate', '--format', 'json'], env)).out) as AssuranceReport;
    expect(second.outcomeDigest).toBe(report.outcomeDigest);
  });

  it('analyze, attack, snapshot and compare: exit 1 once the schema is broken, 3 when rows are missing', async () => {
    await withDisposableDatabase(adminUrl(), async (db) => {
      const world = await seedSyntheticTenants(db);
      const read = { TENENTIS_ASSURANCE_DATABASE_URL: db.migrator };
      const attack = ['attack', '--tenant-a', world.a.tenantId, '--tenant-b', world.b.tenantId];
      const runtime = { TENENTIS_ASSURANCE_RUNTIME_URL: db.appDirect, TENENTIS_ASSURANCE_OWNER_URL: db.migrator };
      const before = await assurance(['snapshot'], read);
      await writeFile(join(dir, 'before.json'), before.out);
      expect((await assurance(['analyze'], read)).code).toBe(0);
      expect((await assurance([...attack, '--synthetic-data'], runtime)).code).toBe(0);
      expect(await assurance(attack, runtime)).toMatchObject({ code: 2, err: expect.stringContaining('--synthetic-data') });
      const nobody = '00000000-0000-4000-8000-000000000000';
      expect((await assurance(['attack', '--tenant-a', world.a.tenantId, '--tenant-b', nobody, '--synthetic-data'], runtime)).code).toBe(3);

      await execute(db.privileged, 'ALTER TABLE tenentis.contacts DISABLE ROW LEVEL SECURITY');
      await writeFile(join(dir, 'after.json'), (await assurance(['snapshot'], read)).out);
      expect(await assurance(['analyze'], read)).toMatchObject({ code: 1, out: expect.stringContaining('rls-disabled:tenentis.contacts') });
      expect((await assurance([...attack, '--synthetic-data'], runtime)).code).toBe(1);
      expect(await assurance(['compare', join(dir, 'before.json'), join(dir, 'after.json')])).toMatchObject({ code: 1, out: expect.stringContaining('rls-removed:compare:tenentis.contacts') });
      expect((await assurance(['compare', join(dir, 'before.json'), join(dir, 'before.json')])).code).toBe(0);
    });
  });

  it('a run that cannot start exits 2', async () => {
    expect((await assurance(['gate'])).code).toBe(2);
    expect((await assurance(['nonsense'])).code).toBe(2);
    expect((await assurance(['source', '--config', join(dir, 'missing.json')])).code).toBe(2);
    expect((await assurance(['analyze'], { TENENTIS_ASSURANCE_DATABASE_URL: 'postgres://u:hunter2secret@127.0.0.1:1/x' }))).toMatchObject({ code: 2, err: expect.not.stringContaining('hunter2secret') });
  });
});
