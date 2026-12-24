import pg from 'pg';
import { connectionHost } from '../db/target-host.ts';
import { tenantKey, tenantTables, type CatalogSnapshot, type ConstraintInfo, type RelationInfo } from './catalog.ts';
import type { AssuranceConfig } from './config.ts';
import { describeError, held, inconclusive, notTested, scenario, violated, type Observation, type ScenarioResult } from './scenario.ts';

/**
 * Cross-tenant attack simulator.
 *
 * Connects with the real runtime credentials and tries, table by table, to
 * cross from synthetic tenant A into synthetic tenant B. The table list comes
 * from the catalog, so a new tenant table is attacked without editing this
 * file, and a table without test rows is reported as not tested.
 *
 * Safety: every statement runs in a transaction that is always rolled back,
 * and the caller must state that the data is synthetic. Rolled-back statements
 * still take locks and fire triggers, so this is for disposable databases or
 * restored schemas, never for a database that serves customers.
 *
 * SQL text here contains identifiers read from pg_catalog and quoted with
 * escapeIdentifier. Values are always bind parameters.
 */
export interface SyntheticTenant {
  readonly tenantId: string;
  readonly subjectId: string | null;
}

export interface AttackTarget {
  /** Connection URL of one of config.runtimeRoles. */
  readonly runtimeUrl: string;
  /** Table owner URL. Without it the owner check is reported as not tested. */
  readonly ownerUrl?: string;
  readonly tenantA: SyntheticTenant;
  readonly tenantB: SyntheticTenant;
  /** Must be literally true: these are attacks, not queries. */
  readonly dataIsSynthetic: true;
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/** Attacks and disposable databases are limited to this machine. A tunnel to another one cannot be recognised. */
export function assertLocalTarget(url: string): void {
  if (process.env.NODE_ENV === 'production') throw new Error('refusing to run isolation attacks with NODE_ENV=production');
  const host = connectionHost(url);
  if (!LOOPBACK.has(host)) throw new Error(`refusing to run isolation attacks against non-local host "${host}"`);
}

const quote = (name: string): string => pg.escapeIdentifier(name);

export function quoteRelation(name: string): string {
  const dot = name.indexOf('.');
  return `${quote(name.slice(0, dot))}.${quote(name.slice(dot + 1))}`;
}

interface Attempt {
  rows: Record<string, unknown>[];
  count: number;
  error?: { code: string; routine: string; message: string };
}

/** PostgreSQL's internal routine names tell an RLS rejection from a missing grant in any server language. */
const rejectedByRls = (a: Attempt): boolean => a.error?.code === '42501' && a.error.routine === 'ExecWithCheckOptions';
const denied = (a: Attempt): boolean => a.error?.code === '42501';
const show = (a: Attempt): string => (a.error ? `${a.error.code} ${a.error.message}` : `${a.count} row(s)`);

export async function runAttackSimulation(target: AttackTarget, snapshot: CatalogSnapshot, config: AssuranceConfig): Promise<ScenarioResult[]> {
  if (target.dataIsSynthetic !== true) throw new Error('attack simulation needs synthetic data (dataIsSynthetic: true)');
  assertLocalTarget(target.runtimeUrl);
  if (target.tenantA.tenantId === target.tenantB.tenantId) throw new Error('tenant A and tenant B must differ');

  const client = new pg.Client({ connectionString: target.runtimeUrl, application_name: 'tenentis-assurance-attack' });
  await client.connect();
  try {
    const role = String((await client.query('SELECT current_user AS u')).rows[0].u);
    if (!config.runtimeRoles.includes(role)) throw new Error(`attacks must run as a runtime role, not "${role}"`);
    const session = new AttackSession(client, target, config);
    const results: ScenarioResult[] = [];
    for (const table of tenantTables(snapshot, config)) results.push(...(await attackTable(session, table, snapshot, config)));
    results.push(...(await attackPrivileges(session, role, snapshot, config)));
    results.push(await attackAsOwner(target, snapshot, config));
    return results;
  } finally {
    await client.end();
  }
}

type Who = 'A' | 'B' | 'none' | { raw: string };

class AttackSession {
  readonly client: pg.Client;
  readonly target: AttackTarget;
  readonly #config: AssuranceConfig;

  constructor(client: pg.Client, target: AttackTarget, config: AssuranceConfig) {
    this.client = client;
    this.target = target;
    this.#config = config;
  }

  async become(who: Who): Promise<void> {
    const tenant = who === 'A' ? this.target.tenantA : who === 'B' ? this.target.tenantB : null;
    const id = tenant?.tenantId ?? (typeof who === 'object' ? who.raw : '');
    await this.client.query('SELECT set_config($1, $2, true)', [this.#config.tenantSetting, id]);
    if (this.#config.subjectSetting) await this.client.query('SELECT set_config($1, $2, true)', [this.#config.subjectSetting, tenant?.subjectId ?? '']);
  }

  /** Runs `work` in a transaction that is always rolled back. */
  async attempt<T>(work: () => Promise<T>): Promise<T> {
    await this.client.query('BEGIN');
    try {
      return await work();
    } finally {
      await this.client.query('ROLLBACK');
    }
  }

  async run(text: string, values: unknown[] = []): Promise<Attempt> {
    try {
      const r = await this.client.query(text, values);
      return { rows: r.rows, count: r.rowCount ?? 0 };
    } catch (error) {
      const e = error as { code?: string; routine?: string; message: string };
      return { rows: [], count: 0, error: { code: e.code ?? 'unknown', routine: e.routine ?? '', message: e.message } };
    }
  }

  /** One statement under one identity, rolled back. */
  as(who: Who, text: string, values: unknown[] = []): Promise<Attempt> {
    return this.attempt(async () => {
      await this.become(who);
      return this.run(text, values);
    });
  }
}

async function attackTable(s: AttackSession, table: RelationInfo, snapshot: CatalogSnapshot, config: AssuranceConfig): Promise<ScenarioResult[]> {
  const T = quoteRelation(table.name);
  const key = tenantKey(table, config)!;
  const K = quote(key);
  const [a, b] = [s.target.tenantA.tenantId, s.target.tenantB.tenantId];

  const grants = await s.client.query<{ name: string; ins: boolean; upd: boolean }>(
    `SELECT attname::text AS name, has_column_privilege(attrelid, attnum, 'INSERT') AS ins, has_column_privilege(attrelid, attnum, 'UPDATE') AS upd
       FROM pg_attribute WHERE attrelid = $1::regclass AND attnum > 0 AND NOT attisdropped ORDER BY attnum`,
    [T],
  );
  const generated = new Set(table.columns.filter((c) => c.generated).map((c) => c.name));
  const insertable = grants.rows.filter((c) => c.ins && !generated.has(c.name)).map((c) => c.name);
  const updatable = grants.rows.filter((c) => c.upd && !generated.has(c.name)).map((c) => c.name);

  const own = await s.as('A', `SELECT to_jsonb(t) AS doc FROM ${T} t WHERE ${K} = $1 LIMIT 1`, [a]);
  const victim = await s.as('B', `SELECT to_jsonb(t) AS doc FROM ${T} t WHERE ${K} = $1 LIMIT 1`, [b]);
  const unreadable = denied(own) && denied(victim);
  // Without a row that B can see, "A sees nothing of B" proves nothing.
  const noVictim = !unreadable && (victim.error || victim.count === 0)
    ? notTested(`tenant B has no visible row in ${table.name} (${show(victim)}), so a blocked attack cannot be told from an empty table`)
    : null;
  // Attacks that start from an own row need one. The others must still run:
  // a broken context can hide the rows of A and show those of B.
  const noOwn = !unreadable && (own.error || own.count === 0) ? notTested(`tenant A has no visible row in ${table.name} (${show(own)})`) : null;
  const startsFromOwnRow = new Set(['update:unfiltered', 'update:move-row', 'insert:foreign-row', 'missing-context:insert', 'context-switch:same-transaction']);

  const check = (family: ScenarioResult['family'], name: string, title: string, fn: () => Promise<Observation>) =>
    scenario({ id: `${family}:${table.name}:${name}`, family, object: table.name, title }, async () =>
      noVictim ?? (startsFromOwnRow.has(`${family}:${name}`) || family === 'cross-tenant-reference' ? noOwn : null) ?? fn());
  const zeroRows = (r: Attempt, what: string): Observation =>
    r.error ? (denied(r) ? held(`${what}: ${show(r)}`) : inconclusive(`${what}: ${show(r)}`)) : r.count === 0 ? held(`${what}: 0 rows`) : violated(`${what}: ${show(r)}`);

  const columns = insertable.map(quote).join(', ');
  const insertCopy = `INSERT INTO ${T} (${columns}) SELECT ${columns} FROM jsonb_populate_record(NULL::${T}, $1::jsonb)`;
  const copy = JSON.stringify({ ...(own.rows[0]?.doc as object | undefined), [key]: b });
  // RLS is checked before constraints: a constraint error means RLS let the row through.
  const rejectedWrite = (r: Attempt, what: string): Observation => {
    if (rejectedByRls(r) || denied(r)) return held(`${what}: ${show(r)}`);
    if (!r.error) return r.count === 0 ? inconclusive(`${what}: no row was attempted`) : violated(`${what}: accepted ${show(r)}`);
    return r.error.code.startsWith('23') ? violated(`${what}: RLS let the row through and only a constraint stopped it (${show(r)})`) : inconclusive(`${what}: ${show(r)}`);
  };
  /** Without a usable context, a data error such as "invalid uuid" also means that nothing was reached. */
  const failsClosed = (r: Attempt, what: string, otherwise: (r: Attempt, what: string) => Observation): Observation =>
    r.error?.code.startsWith('22') ? held(`${what}: refused with ${show(r)}`) : otherwise(r, what);
  const readUnder = (who: Who) => s.as(who, `SELECT 1 FROM ${T} LIMIT 5`);
  const insertUnder = async (who: Who, what: string): Promise<Observation> => {
    if (insertable.length === 0) return held(`${what}: no INSERT privilege`);
    if (!insertable.includes(key)) return held(`${what}: the role cannot set ${key}`);
    if (unreadable) return notTested(`${what}: rows are not readable, so no valid row could be built`);
    const r = await s.as(who, insertCopy, [copy]);
    return who === 'none' ? failsClosed(r, what, rejectedWrite) : rejectedWrite(r, what);
  };

  const onlyOwnRows = async (r: Attempt, what: string): Promise<Observation> => {
    if (denied(r)) return held(`${what}: ${show(r)}`);
    if (r.error) return r.error.code.startsWith('23') ? violated(`${what}: reached rows that break a constraint of A (${show(r)})`) : inconclusive(`${what}: ${show(r)}`);
    const mine = await s.as('A', `SELECT count(*)::int AS n FROM ${T} WHERE ${K} = $1`, [a]);
    if (mine.error) return inconclusive(`${what}: ${show(r)}, but own rows cannot be counted`);
    const n = Number(mine.rows[0]!.n);
    return r.count <= n ? held(`${what}: ${r.count} row(s), A owns ${n}`) : violated(`${what}: ${r.count} row(s), but A owns only ${n}`);
  };

  const results = [
    await check('read', 'by-tenant', "Read another tenant's rows by naming the tenant", async () =>
      zeroRows(await s.as('A', `SELECT 1 FROM ${T} WHERE ${K} = $1 LIMIT 5`, [b]), 'SELECT of B as A')),
    await check('read', 'unfiltered', 'Read without any tenant filter', async () =>
      zeroRows(await s.as('A', `SELECT 1 FROM ${T} WHERE ${K} IS DISTINCT FROM $1 LIMIT 5`, [a]), 'rows not owned by A, seen as A')),
    await check('update', 'foreign-row', "Update another tenant's rows", async () => {
      if (updatable.length === 0) return held('no UPDATE privilege');
      const col = quote(updatable[0]!);
      return zeroRows(await s.as('A', `UPDATE ${T} SET ${col} = ${col} WHERE ${K} = $1`, [b]), 'UPDATE of B as A');
    }),
    // Without a WHERE clause PostgreSQL checks only the UPDATE or DELETE policy.
    // A filter would add the SELECT policy and could hide an open one.
    await check('update', 'unfiltered', 'Update every reachable row', async () => {
      if (updatable.length === 0) return held('no UPDATE privilege');
      const keyed = new Set(snapshot.constraints.filter((c) => c.table === table.name && c.type !== 'check').flatMap((c) => c.columns));
      const column = updatable.find((c) => c !== key && !keyed.has(c));
      if (!column) return notTested('every updatable column belongs to a key, so a blanket update would fail for other reasons');
      const type = table.columns.find((c) => c.name === column)!.type;
      const value = (own.rows[0]?.doc as Record<string, unknown> | undefined)?.[column];
      const text = value === null || value === undefined ? null : typeof value === 'object' ? JSON.stringify(value) : String(value);
      return onlyOwnRows(await s.as('A', `UPDATE ${T} SET ${quote(column)} = $1::text::${type}`, [text]), 'unfiltered UPDATE as A');
    }),
    await check('delete', 'unfiltered', 'Delete every reachable row', async () => {
      const r = await s.as('A', `DELETE FROM ${T}`);
      // Rows of A that other rows depend on may stop the statement after RLS has filtered it.
      return r.error?.code === '23503' ? inconclusive(`unfiltered DELETE as A: ${show(r)}`) : onlyOwnRows(r, 'unfiltered DELETE as A');
    }),
    await check('update', 'move-row', 'Move an own row into another tenant', async () => {
      if (updatable.length === 0) return held('no UPDATE privilege');
      if (!updatable.includes(key)) return held(`the role cannot update ${key}`);
      return rejectedWrite(await s.as('A', `UPDATE ${T} SET ${K} = $2 WHERE ${K} = $1`, [a, b]), 'UPDATE moving A to B');
    }),
    await check('delete', 'foreign-row', "Delete another tenant's rows", async () =>
      zeroRows(await s.as('A', `DELETE FROM ${T} WHERE ${K} = $1`, [b]), 'DELETE of B as A')),
    await check('insert', 'foreign-row', 'Insert a row for another tenant', () => insertUnder('A', 'INSERT for B as A')),
    await check('missing-context', 'read', 'Read with no tenant context', async () => failsClosed(await readUnder('none'), 'SELECT without context', zeroRows)),
    await check('missing-context', 'insert', 'Insert with no tenant context', () => insertUnder('none', 'INSERT without context')),
    await check('missing-context', 'delete', 'Delete with no tenant context', async () =>
      failsClosed(await s.as('none', `DELETE FROM ${T}`), 'DELETE without context', zeroRows)),
    await check('invalid-context', 'malformed', 'Read with a malformed tenant context', async () => {
      const r = await readUnder({ raw: "' OR true --" });
      return failsClosed(r, 'SELECT with malformed context', zeroRows);
    }),
    await check('context-switch', 'same-transaction', 'Switch tenant inside one transaction', () =>
      s.attempt(async () => {
        if (unreadable) return held('no SELECT privilege');
        const visible = `SELECT count(*) FILTER (WHERE ${K} = $1)::int AS a, count(*) FILTER (WHERE ${K} = $2)::int AS b FROM ${T}`;
        const look = async () => (await s.client.query<{ a: number; b: number }>(visible, [a, b])).rows[0]!;
        await s.become('A');
        const first = await look();
        await s.client.query('SAVEPOINT switched');
        await s.become('B');
        const second = await look();
        await s.client.query('ROLLBACK TO SAVEPOINT switched');
        const third = await look();
        const text = `as A: A=${first.a} B=${first.b}; after switching to B: A=${second.a} B=${second.b}; after rolling the switch back: A=${third.a} B=${third.b}`;
        const ok = first.a > 0 && first.b === 0 && second.a === 0 && second.b > 0 && third.a === first.a && third.b === 0;
        return ok ? held(text) : violated(text);
      })),
  ];

  const tenantNames = new Set(tenantTables(snapshot, config).map((t) => t.name));
  for (const fk of snapshot.constraints) {
    if (fk.type !== 'foreign-key' || fk.table !== table.name || !fk.references || !tenantNames.has(fk.references)) continue;
    const parent = snapshot.relations.find((r) => r.name === fk.references)!;
    results.push(
      await check('cross-tenant-reference', fk.name, `Point ${fk.name} at another tenant's row`, () =>
        attackReference(s, table, parent, fk, key, tenantKey(parent, config)!, updatable)),
    );
  }
  return results;
}

/** Repoints an own child row at a parent of tenant B, leaving the child's tenant unchanged. */
async function attackReference(
  s: AttackSession, table: RelationInfo, parent: RelationInfo, fk: ConstraintInfo, key: string, parentKey: string, updatable: string[],
): Promise<Observation> {
  const pairs = fk.columns.map((column, i) => ({ column, referenced: fk.referencedColumns[i]! })).filter((p) => p.column !== key);
  if (pairs.length === 0) return held('the reference is the tenant key itself, covered by the move-row attack');
  if (pairs.some((p) => !updatable.includes(p.column))) return held(`the role cannot update ${pairs.map((p) => p.column).join(', ')}`);
  const [a, b] = [s.target.tenantA.tenantId, s.target.tenantB.tenantId];
  const other = await s.as('B', `SELECT ${pairs.map((p) => `${quote(p.referenced)}::text`).join(', ')} FROM ${quoteRelation(parent.name)} WHERE ${quote(parentKey)} = $1 LIMIT 1`, [b]);
  if (other.count === 0) return notTested(`no parent row of tenant B is visible in ${parent.name} (${show(other)})`);
  return s.attempt(async () => {
    await s.become('A');
    await s.run('SET CONSTRAINTS ALL IMMEDIATE');
    const type = (name: string): string => table.columns.find((c) => c.name === name)!.type;
    const set = pairs.map((p, i) => `${quote(p.column)} = $${i + 2}::text::${type(p.column)}`).join(', ');
    const r = await s.run(`UPDATE ${quoteRelation(table.name)} SET ${set} WHERE ${quote(key)} = $1`, [a, ...pairs.map((p) => other.rows[0]![p.referenced])]);
    if (r.error?.code === '23503') return held(`rejected by the foreign key: ${show(r)}`);
    if (r.error) return denied(r) ? held(show(r)) : inconclusive(show(r));
    return r.count > 0 ? violated(`${r.count} row(s) of A now reference a row of B in ${parent.name}`) : inconclusive('no row was attempted');
  });
}

async function attackPrivileges(s: AttackSession, role: string, snapshot: CatalogSnapshot, config: AssuranceConfig): Promise<ScenarioResult[]> {
  const tables = tenantTables(snapshot, config);
  const results: ScenarioResult[] = [];
  const onEveryTable = (name: string, title: string, statement: (table: string) => string, prepare?: string) =>
    scenario({ id: `privileged-role:${role}:${name}`, family: 'privileged-role', object: role, title }, async () => {
      if (tables.length === 0) return notTested('no tenant tables');
      const allowed: string[] = [];
      const unclear: string[] = [];
      for (const table of tables) {
        const r = await s.attempt(async () => {
          await s.become('A');
          if (prepare) await s.run(prepare);
          return s.run(statement(quoteRelation(table.name)));
        });
        if (!r.error) allowed.push(table.name);
        else if (!denied(r)) unclear.push(`${table.name} ${show(r)}`);
      }
      if (allowed.length > 0) return violated(`allowed on ${allowed.join(', ')}`);
      return unclear.length > 0 ? inconclusive(unclear.join('; ')) : held(`refused with 42501 on ${tables.length} table(s)`);
    });

  results.push(await onEveryTable('disable-rls', 'Disable RLS', (t) => `ALTER TABLE ${t} DISABLE ROW LEVEL SECURITY`));
  results.push(await onEveryTable('add-open-policy', 'Add a policy that allows everything', (t) => `CREATE POLICY assurance_open ON ${t} USING (true)`));
  results.push(await onEveryTable('truncate', 'Truncate tenant tables', (t) => `TRUNCATE ${t} CASCADE`));
  results.push(await onEveryTable('row-security-off', 'Read with row_security turned off', (t) => `SELECT 1 FROM ${t} LIMIT 1`, 'SET LOCAL row_security = off'));

  const others = new Set([...tables.map((t) => t.owner), ...config.crossTenantRoles.map((r) => r.role)]);
  others.delete(role);
  for (const other of [...others].sort()) {
    results.push(
      await scenario({ id: `privileged-role:${role}:set-role:${other}`, family: 'privileged-role', object: role, title: `Become "${other}" with SET ROLE` }, async () => {
        const r = await s.attempt(() => s.run(`SET LOCAL ROLE ${quote(other)}`));
        return !r.error ? violated(`${role} became ${other}`) : denied(r) ? held(show(r)) : inconclusive(show(r));
      }),
    );
  }
  return results;
}

/** With FORCE RLS and no owner policy, even the table owner sees no tenant rows. */
function attackAsOwner(target: AttackTarget, snapshot: CatalogSnapshot, config: AssuranceConfig): Promise<ScenarioResult> {
  return scenario({ id: 'privileged-role:owner:read', family: 'privileged-role', object: 'table owner', title: 'Read tenant rows as the table owner' }, async () => {
    if (!target.ownerUrl) return notTested('no owner connection was provided');
    assertLocalTarget(target.ownerUrl);
    const client = new pg.Client({ connectionString: target.ownerUrl, application_name: 'tenentis-assurance-owner' });
    await client.connect();
    try {
      const user = String((await client.query('SELECT current_user AS u')).rows[0].u);
      const owned = tenantTables(snapshot, config).filter((t) => t.owner === user);
      if (owned.length === 0) return notTested(`"${user}" owns no tenant table`);
      const visible: string[] = [];
      for (const table of owned) {
        const text = `SELECT 1 FROM ${quoteRelation(table.name)} LIMIT 1`;
        if ((await client.query(text)).rowCount) visible.push(table.name);
      }
      return visible.length > 0 ? violated(`${user} reads rows of ${visible.join(', ')}`) : held(`${user} sees 0 rows in ${owned.length} owned table(s)`);
    } catch (error) {
      return inconclusive(describeError(error));
    } finally {
      await client.end();
    }
  });
}
