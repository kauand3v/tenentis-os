import { readFileSync } from 'node:fs';
import { InsecureConfigurationError } from './startup-gate.ts';

/**
 * Secrets from files: NAME_FILE=/run/secrets/x sets NAME to the content of that
 * file. Environment variables of a container are shown by `docker inspect` and
 * inherited by child processes; a mounted file is not.
 *
 * Only for variables that hold secrets. Setting both is an error, because it is
 * unclear which one is meant.
 */
const SECRET = /^TENENTIS_([A-Z]+_DATABASE_URL|[A-Z]+_PASSWORD|JOB_SIGNING_KEYS)$/;

export function loadSecretFiles(env: NodeJS.ProcessEnv = process.env): void {
  const problems: string[] = [];
  for (const [fileVariable, path] of Object.entries(env)) {
    const name = fileVariable.slice(0, -'_FILE'.length);
    if (!path || !fileVariable.endsWith('_FILE') || !SECRET.test(name)) continue;
    if (env[name]) {
      problems.push(`${name} and ${fileVariable} are both set`);
      continue;
    }
    let value: string;
    try {
      value = readFileSync(path, 'utf8').trim();
    } catch (error) {
      problems.push(`${fileVariable} names a file that cannot be read (${(error as NodeJS.ErrnoException).code ?? 'unknown error'})`);
      continue;
    }
    if (value === '') problems.push(`${fileVariable} names an empty file`);
    else if (/[\r\n]/.test(value)) problems.push(`${fileVariable} names a file with more than one line`);
    else env[name] = value;
  }
  if (problems.length > 0) throw new InsecureConfigurationError(problems);
}
