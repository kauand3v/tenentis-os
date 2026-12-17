/**
 * pnpm lint
 *
 * Dependency-free repository checks: text hygiene (format) and the security
 * rules from AGENTS.md section 3 that can be checked statically. A finding can
 * be accepted only with an explicit `lint-allow: <reason>` comment on the same
 * line, which keeps every exception visible in review.
 *
 * It is not a full linter or formatter; TypeScript strict mode (`pnpm
 * typecheck`) and the security gate (`pnpm test:tenant`) remain the main checks.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const TEXT = /\.(ts|js|sql|md|ya?ml|json|sh)$|(^|\/)(Dockerfile|\.gitignore|\.dockerignore|\.env\.example)$/;

const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8' })
  .split('\n')
  .filter((f) => f && TEXT.test(f) && f !== 'pnpm-lock.yaml');

interface Finding {
  file: string;
  line: number;
  rule: string;
  text: string;
}
const findings: Finding[] = [];
const report = (file: string, line: number, rule: string, text: string): void => {
  findings.push({ file, line, rule, text: text.trim().slice(0, 140) });
};

interface LineRule {
  readonly id: string;
  readonly applies: (file: string) => boolean;
  readonly pattern: RegExp;
}

const inSrc = (f: string) => f.startsWith('src/') && f.endsWith('.ts');
const inMigrations = (f: string) => f.startsWith('db/migrations/') && f.endsWith('.sql');

const LINE_RULES: readonly LineRule[] = [
  // Rule 1: tenant identity never comes from client headers.
  { id: 'tenant-from-header', applies: inSrc, pattern: /headers\s*\[\s*['"]x-(tenant|org|organization)[-_a-z]*['"]\s*\]/i },
  // Rule 3: tenant context is transaction-local; no session SET of tenant state.
  { id: 'session-tenant-set', applies: (f) => inSrc(f) || inMigrations(f), pattern: /\bSET\s+(SESSION\s+)?(app|tenentis)\.(current_)?tenant/i },
  { id: 'session-set-config', applies: inSrc, pattern: /set_config\([^)]*,\s*false\s*\)/i },
  // Rule 4: never interpolate runtime values into SQL text.
  { id: 'sql-interpolation', applies: inSrc, pattern: /\.query(<[^>]*>)?\(\s*`[^`]*\$\{/ },
  { id: 'sql-concatenation', applies: inSrc, pattern: /\.query(<[^>]*>)?\(\s*['"][^'"]*['"]\s*\+/ },
  // Rule 6: privileges never widened in migrations.
  { id: 'bypassrls', applies: inMigrations, pattern: /\bBYPASSRLS\b/i },
  { id: 'grant-to-public', applies: inMigrations, pattern: /\bGRANT\b[^;]*\bTO\s+PUBLIC\b/i },
  { id: 'security-definer', applies: inMigrations, pattern: /\bSECURITY\s+DEFINER\b/i },
  { id: 'rls-disabled', applies: inMigrations, pattern: /\b(DISABLE|NO\s+FORCE)\s+ROW\s+LEVEL\s+SECURITY\b/i },
  // Tests: a focused test silently disables the rest of the suite.
  { id: 'focused-test', applies: (f) => f.startsWith('tests/') && f.endsWith('.ts'), pattern: /\b(it|describe|test)\.only\(/ },
];

for (const file of files) {
  const text = readFileSync(`${root}${file}`, 'utf8');
  if (text.length === 0) continue; // empty legacy placeholders (docs/repository-inventory.md)
  if (text.includes('\r')) report(file, 1, 'format/crlf', 'CRLF line endings');
  if (!text.endsWith('\n')) report(file, text.split('\n').length, 'format/final-newline', 'missing final newline');
  const lines = text.split('\n');
  lines.forEach((line, i) => {
    const n = i + 1;
    const allowed = /lint-allow:\s*\S/.test(line);
    if (/[ \t]+$/.test(line) && !file.endsWith('.md')) report(file, n, 'format/trailing-whitespace', line);
    if (/\t/.test(line) && !file.endsWith('.md') && !/(^|\/)Makefile$/.test(file)) report(file, n, 'format/tab', line);
    if (allowed) return;
    for (const rule of LINE_RULES) {
      if (rule.applies(file) && rule.pattern.test(line)) report(file, n, `security/${rule.id}`, line);
    }
  });

  // Rule 7: every table created by a migration gets RLS (via the helper or explicitly).
  if (inMigrations(file)) {
    const created = [...text.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(tenentis\.[a-z_][a-z0-9_]*)/gi)].map((m) => m[1]!);
    for (const table of created) {
      const helper = new RegExp(`apply_tenant_isolation\\(\\s*'${table.replace('.', '\\.')}'`, 'i').test(text);
      const name = table.replace('.', '\\.');
      const explicit =
        new RegExp(`ALTER\\s+TABLE\\s+${name}\\s+ENABLE\\s+ROW\\s+LEVEL\\s+SECURITY`, 'i').test(text) &&
        new RegExp(`ALTER\\s+TABLE\\s+${name}\\s+FORCE\\s+ROW\\s+LEVEL\\s+SECURITY`, 'i').test(text);
      if (!helper && !explicit) report(file, 1, 'security/table-without-rls', `${table} has no ENABLE + FORCE RLS in this migration`);
    }
  }
}

if (findings.length > 0) {
  for (const f of findings) console.error(`${f.file}:${f.line}  ${f.rule}  ${f.text}`);
  console.error(`\nlint: ${findings.length} finding(s) in ${files.length} files`);
  process.exit(1);
}
console.log(`lint: ${files.length} files checked, 0 findings`);
