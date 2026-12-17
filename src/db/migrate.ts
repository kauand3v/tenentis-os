import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

/**
 * SQL migration runner.
 *
 *  - Migrations are plain SQL files named NNNN_description.sql in db/migrations.
 *  - Each file runs in its own transaction as tenentis_migrator; a failure
 *    rolls that file back completely.
 *  - Applied files are recorded with a SHA-256 checksum. Editing an applied
 *    migration is detected and refused: write a new migration instead.
 *  - Before anything is applied, the recorded history is checked against the
 *    files: an applied migration missing from disk, an edited applied file, or
 *    a new file numbered below the latest applied version is refused.
 *  - A transaction-scoped advisory lock serializes concurrent runners.
 *  - The runner refuses to run as any role other than tenentis_migrator, so the
 *    application's credentials can never be used to change the schema.
 */
export const MIGRATIONS_DIR = fileURLToPath(new URL('../../db/migrations/', import.meta.url));
const FILE_PATTERN = /^(\d{4})_[a-z0-9_]+\.sql$/;
const LOCK_KEY = 7_420_113_001;

export interface MigrationFile {
  readonly version: string;
  readonly name: string;
  readonly sql: string;
  readonly checksum: string;
}

export async function loadMigrations(dir = MIGRATIONS_DIR): Promise<MigrationFile[]> {
  const names = (await readdir(dir)).filter((n) => n.endsWith('.sql')).sort();
  const files: MigrationFile[] = [];
  for (const name of names) {
    const m = FILE_PATTERN.exec(name);
    if (!m) throw new Error(`migration file "${name}" does not match NNNN_description.sql`);
    const sql = await readFile(join(dir, name), 'utf8');
    files.push({ version: m[1]!, name, sql, checksum: createHash('sha256').update(sql).digest('hex') });
  }
  const versions = new Set<string>();
  for (const f of files) {
    if (versions.has(f.version)) throw new Error(`duplicate migration version ${f.version}`);
    versions.add(f.version);
  }
  return files;
}

export interface MigrationResult {
  readonly applied: string[];
  readonly skipped: string[];
}

export async function runMigrations(connectionString: string, dir = MIGRATIONS_DIR): Promise<MigrationResult> {
  const files = await loadMigrations(dir);
  const client = new pg.Client({ connectionString, application_name: 'tenentis-migrator' });
  await client.connect();
  try {
    const who = await client.query<{ current_user: string; rolsuper: boolean }>(
      'SELECT current_user, rolsuper FROM pg_roles WHERE rolname = current_user',
    );
    if (who.rows[0]?.current_user !== 'tenentis_migrator') {
      throw new Error(`migrations must run as tenentis_migrator, not ${who.rows[0]?.current_user ?? 'unknown'}`);
    }
    if (who.rows[0].rolsuper) throw new Error('tenentis_migrator must not be a superuser');

    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [LOCK_KEY]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS tenentis.schema_migrations (
        version     text PRIMARY KEY,
        name        text NOT NULL,
        checksum    text NOT NULL,
        applied_at  timestamptz NOT NULL DEFAULT now()
      )`);
    await client.query('REVOKE ALL ON tenentis.schema_migrations FROM PUBLIC');
    // Validate the whole history before applying anything: a missing,
    // edited or out-of-order file means the database and the code disagree,
    // and guessing would risk applying schema changes in the wrong order.
    const history = await client.query<{ version: string; name: string; checksum: string }>(
      'SELECT version, name, checksum FROM tenentis.schema_migrations ORDER BY version',
    );
    assertHistoryMatches(files, history.rows);
    await client.query('COMMIT');

    const applied: string[] = [];
    const skipped: string[] = [];
    for (const file of files) {
      await client.query('BEGIN');
      try {
        await client.query('SELECT pg_advisory_xact_lock($1)', [LOCK_KEY]);
        const existing = await client.query<{ checksum: string }>(
          'SELECT checksum FROM tenentis.schema_migrations WHERE version = $1',
          [file.version],
        );
        if (existing.rows[0]) {
          if (existing.rows[0].checksum !== file.checksum) {
            throw new Error(`migration ${file.name} was modified after being applied; add a new migration instead`);
          }
          await client.query('COMMIT');
          skipped.push(file.name);
          continue;
        }
        // Simple-protocol multi-statement execution of a trusted, versioned file.
        await client.query(file.sql);
        await client.query('INSERT INTO tenentis.schema_migrations (version, name, checksum) VALUES ($1, $2, $3)', [
          file.version,
          file.name,
          file.checksum,
        ]);
        await client.query('COMMIT');
        applied.push(file.name);
      } catch (error) {
        await client.query('ROLLBACK');
        throw new Error(`migration ${file.name} failed: ${(error as Error).message}`, { cause: error });
      }
    }
    return { applied, skipped };
  } finally {
    await client.end();
  }
}

/** @internal exported for tests. Throws when files and recorded history disagree. */
export function assertHistoryMatches(
  files: readonly MigrationFile[],
  history: readonly { version: string; name: string; checksum: string }[],
): void {
  const byVersion = new Map(files.map((f) => [f.version, f]));
  for (const row of history) {
    const file = byVersion.get(row.version);
    if (!file) {
      throw new Error(`applied migration ${row.name} is missing from the migrations directory; restore it (never delete applied migrations)`);
    }
    if (file.checksum !== row.checksum) {
      throw new Error(`migration ${file.name} was modified after being applied; add a new migration instead`);
    }
  }
  const latest = history.reduce((max, r) => (r.version > max ? r.version : max), '');
  const appliedVersions = new Set(history.map((r) => r.version));
  const outOfOrder = files.filter((f) => !appliedVersions.has(f.version) && f.version < latest);
  if (outOfOrder.length > 0) {
    throw new Error(
      `migration ${outOfOrder.map((f) => f.name).join(', ')} is numbered below the latest applied version ${latest}; ` +
        'renumber it after the latest applied migration',
    );
  }
}
