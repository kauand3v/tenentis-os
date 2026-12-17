import { describe, expect, it } from 'vitest';
import { assertTenantSafeStatement, isSqlQuery, joinSql, sql } from '../../src/db/sql.ts';

describe('sql tagged template', () => {
  it('turns every interpolation into a bind parameter', () => {
    const evil = "'; DROP TABLE tenentis.contacts; --";
    const q = sql`SELECT * FROM tenentis.contacts WHERE email = ${evil} AND id = ${42}`;
    expect(q.text).toBe('SELECT * FROM tenentis.contacts WHERE email = $1 AND id = $2');
    expect(q.values).toEqual([evil, 42]);
  });

  it('renumbers parameters of nested fragments', () => {
    const filter = sql`a = ${1} AND b = ${2}`;
    const q = sql`SELECT 1 WHERE x = ${0} AND ${filter} AND c = ${3}`;
    expect(q.text).toBe('SELECT 1 WHERE x = $1 AND a = $2 AND b = $3 AND c = $4');
    expect(q.values).toEqual([0, 1, 2, 3]);
  });

  it('joins fragments', () => {
    const q = sql`SELECT 1 WHERE ${joinSql([sql`a = ${1}`, sql`b = ${2}`], sql` AND `)}`;
    expect(q.text).toBe('SELECT 1 WHERE a = $1 AND b = $2');
    expect(joinSql([], sql`,`).text).toBe('');
  });

  it('only recognizes queries created by the tag', () => {
    expect(isSqlQuery(sql`SELECT 1`)).toBe(true);
    expect(isSqlQuery({ text: 'SELECT 1', values: [] })).toBe(false);
  });

  it('produces frozen queries', () => {
    const q = sql`SELECT ${1}`;
    expect(Object.isFrozen(q)).toBe(true);
    expect(Object.isFrozen(q.values)).toBe(true);
  });
});

describe('assertTenantSafeStatement', () => {
  it.each([
    sql`SELECT 1`,
    sql`  -- comment\n SELECT 1`,
    sql`WITH x AS (SELECT 1) SELECT * FROM x`,
    sql`INSERT INTO t (a) VALUES (${1})`,
    sql`UPDATE t SET a = ${1}`,
    sql`DELETE FROM t WHERE a = ${1}`,
  ])('allows ordinary DML: %s', (q) => {
    expect(() => assertTenantSafeStatement(q)).not.toThrow();
  });

  it.each([
    sql`BEGIN`, sql`commit`, sql`ROLLBACK`, sql`SAVEPOINT s`, sql`SET ROLE x`, sql`set local x = 1`,
    sql`RESET ALL`, sql`DISCARD ALL`, sql`/* hi */ DROP TABLE t`, sql`ALTER TABLE t DISABLE ROW LEVEL SECURITY`,
    sql`GRANT ALL ON t TO x`, sql`COPY t TO STDOUT`, sql`DO $$ BEGIN END $$`, sql``,
  ])('rejects transaction control, session state and DDL: %s', (q) => {
    expect(() => assertTenantSafeStatement(q)).toThrow(/not allowed/);
  });

  it('rejects changing tenant context and multi-statement text', () => {
    expect(() => assertTenantSafeStatement(sql`SELECT set_config('tenentis.tenant_id', ${'x'}, true)`)).toThrow(
      /tenant context/,
    );
    expect(() => assertTenantSafeStatement(sql`SELECT current_setting('tenentis.subject_id')`)).toThrow(/tenant context/);
    expect(() => assertTenantSafeStatement(sql`SELECT 1; SELECT 2`)).toThrow(/multiple statements/);
  });

  it('rejects objects not created by the tag', () => {
    expect(() => assertTenantSafeStatement({ text: 'SELECT 1', values: [] })).toThrow(/tagged template/);
  });
});
