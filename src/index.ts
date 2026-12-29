/**
 * Public API of the Tenentis OS foundation.
 */
export * from './errors.ts';
export { runtimeMode, isProduction, type RuntimeMode } from './config/runtime-mode.ts';
export { assertSecureServerConfig, InsecureConfigurationError } from './config/startup-gate.ts';
export { sql, joinSql, type SqlQuery } from './db/sql.ts';
export { withTenantTransaction, type TenantDb, type TenantScope } from './db/tenant-transaction.ts';
export { createPool, assertPoolRole, assertEncryptedSession, databaseUrlFromEnv, type DatabaseRole } from './db/pools.ts';
export { runMigrations, loadMigrations } from './db/migrate.ts';
export { runBootstrap } from './db/bootstrap.ts';
export {
  createTrustedPrincipal,
  isTrustedPrincipal,
  type PrincipalVerifier,
  type RequestCredentials,
  type TrustedPrincipal,
} from './identity/principal.ts';
export { OidcTokenVerifier, type OidcVerifierOptions } from './identity/adapters/oidc-token-verifier.ts';
export { MembershipAuthorizer, type SubjectAuthorizer, type TenantAuthorizer } from './identity/authorizer.ts';
export {
  CorePermissions,
  definePermission,
  roleGrants,
  MEMBERSHIP_ROLES,
  type MembershipRole,
  type PermissionDefinition,
} from './identity/roles.ts';
export { type AuthorizedTenantContext } from './tenancy/context.ts';
export { TenantProvisioning, type Tenant, type Subject, type TenantStatus } from './tenancy/provisioning.ts';
export { recordAuditEvent, listAuditEvents, type AuditEventInput } from './audit/audit.ts';
export * from './extensions/fields.ts';
export { defineField, deprecateField, listFieldDefinitions, customFieldContainment } from './extensions/repository.ts';
export { defineModule, ModuleRegistry, requirePermission, type ModuleDefinition } from './modules/contract.ts';
export { TenantBoundary, type TenantRequest } from './http/boundary.ts';
export { createTenentisServer, type RequestRecord } from './http/server.ts';
export { JobRejectedError, sealTenantJob, TenantJobRunner, type JobHandler } from './jobs/tenant-job.ts';
