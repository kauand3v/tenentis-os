/**
 * pnpm db:bootstrap
 *
 * One-time, privileged setup of database roles, grants and the tenentis schema.
 * Required environment:
 *   TENENTIS_BOOTSTRAP_DATABASE_URL  privileged connection to the target database
 *   TENENTIS_MIGRATOR_PASSWORD, TENENTIS_APP_PASSWORD,
 *   TENENTIS_AUTHZ_PASSWORD, TENENTIS_ADMIN_PASSWORD  (>= 16 chars each)
 *
 * In production (also when NODE_ENV is unset) the URL must use sslmode=verify-full.
 *
 * Run it from an operator workstation or a one-off deployment job, never from
 * the application process.
 */
import { assertSecureDatabaseConfig, describeStartupFailure } from '../config/startup-gate.ts';
import { runBootstrap } from '../db/bootstrap.ts';

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`${name} is not set`);
    process.exit(2);
  }
  return value;
}

try {
  assertSecureDatabaseConfig(['TENENTIS_BOOTSTRAP_DATABASE_URL']);
} catch (error) {
  console.error(`db:bootstrap refused to run: ${describeStartupFailure(error)}`);
  process.exit(1);
}
await runBootstrap(required('TENENTIS_BOOTSTRAP_DATABASE_URL'), {
  migrator: required('TENENTIS_MIGRATOR_PASSWORD'),
  app: required('TENENTIS_APP_PASSWORD'),
  authz: required('TENENTIS_AUTHZ_PASSWORD'),
  admin: required('TENENTIS_ADMIN_PASSWORD'),
});
console.log('bootstrap complete: roles, grants and schema "tenentis" are in place');
