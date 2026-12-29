/**
 * Public API of the Tenentis OS foundation.
 */
export * from './errors.ts';
export { runtimeMode, isProduction, type RuntimeMode } from './config/runtime-mode.ts';
export { assertSecureServerConfig, assertSecureWorkerConfig, assertSecureDatabaseConfig, InsecureConfigurationError } from './config/startup-gate.ts';
export { sql, joinSql, type SqlQuery } from './db/sql.ts';
export { withTenantTransaction, type TenantDb, type TenantScope } from './db/tenant-transaction.ts';
export { createPool, assertPoolRole, assertEncryptedSession, databaseUrlFromEnv, type DatabaseRole } from './db/pools.ts';
export { readPage, type Page, type PageQuery, type PageRequest } from './db/page.ts';
export { checkDatabase, type DatabaseCheck } from './db/check.ts';
export { dryRunMigrations, loadMigrations, migrationStatus, runMigrations } from './db/migrate.ts';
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
export { createInvitation, listInvitations, listMembers, revokeInvitation, revokeMember, updateMember, type InvitationRow, type MemberRow } from './tenancy/members.ts';
export { InvitationAcceptance, InvitationInvalidError } from './tenancy/invitation-acceptance.ts';
export { TenantEraser, type ErasurePlan, type ErasureResult } from './tenancy/erasure.ts';
export { recordAuditEvent, listAuditEvents, pageAuditEvents, type AuditEventInput, type AuditFilter } from './audit/audit.ts';
export * from './extensions/fields.ts';
export { defineField, deprecateField, listFieldDefinitions, customFieldContainment } from './extensions/repository.ts';
export { defineModule, ModuleRegistry, requirePermission, type ModuleDefinition } from './modules/contract.ts';
export { TenantBoundary, type TenantRequest } from './http/boundary.ts';
export { createTenentisListener, createTenentisServer, type RequestRecord, type ServerOptions } from './http/server.ts';
export { asObject, optionalQuery, parseLimit, parsePage, tenantRoute, type JsonSchema, type RouteDocs, type RouteHandler, type TenantRoute } from './http/router.ts';
export { bundledRoutes, openApiDocument } from './http/openapi.ts';
export { createOpsServer, createReadiness, type Readiness } from './http/health.ts';
export { shutDown } from './http/lifecycle.ts';
export { RateLimits, type RateLimitRules } from './limits/policy.ts';
export { MemoryRateLimitStore, type RateLimitStore } from './limits/rate-limiter.ts';
export { createLogger, describeError, type Logger } from './observability/logger.ts';
export { MetricsRegistry } from './observability/metrics.ts';
export { TenentisMetrics } from './observability/instruments.ts';
export { type Tracing } from './observability/tracing.ts';
export { JobQueue, type EnqueueInput, type JobRow, type JobStatus } from './jobs/queue.ts';
export { defaultRetryDelayMs, JobWorker, type JobWorkerOptions } from './jobs/worker.ts';
export { JobRejectedError, sealTenantJob, TenantJobRunner, type JobHandler } from './jobs/tenant-job.ts';
