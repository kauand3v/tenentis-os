/**
 * Error taxonomy for the security boundary. Each error carries a stable `code`
 * and an HTTP status so transports can map them without leaking detail.
 */
export class TenentisError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, status: number, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
    this.code = code;
    this.status = status;
  }
}

/** No verified principal: the caller is not authenticated. */
export class AuthenticationError extends TenentisError {
  constructor(message = 'authentication required') {
    super('unauthenticated', 401, message);
  }
}

/**
 * The identity provider's signing keys cannot be read, so credentials can be
 * neither accepted nor rejected. Fails closed as 503, not 401: the caller's
 * token may be fine. `cause` is for server logs only.
 */
export class IdentityProviderUnavailableError extends TenentisError {
  constructor(cause: unknown) {
    super('identity_provider_unavailable', 503, 'authentication is temporarily unavailable', { cause });
  }
}

/**
 * PostgreSQL could not be reached before any tenant work began, so nothing was
 * changed and the caller may try again. A connection lost later is not reported
 * this way, because the outcome of a COMMIT may then be unknown. `cause` is for
 * server logs only.
 */
export class DatabaseUnavailableError extends TenentisError {
  constructor(cause: unknown) {
    super('database_unavailable', 503, 'the service is temporarily unavailable', { cause });
  }
}

/**
 * The principal may not act in the requested tenant (no membership, inactive
 * membership, suspended tenant, disabled subject, missing permission). The
 * public message is deliberately uniform so callers cannot probe which tenants
 * exist or which memberships a subject holds. `reason` is for server logs only.
 */
export class AuthorizationError extends TenentisError {
  readonly reason: string;
  constructor(reason: string) {
    super('forbidden', 403, 'access to this tenant is not permitted');
    this.reason = reason;
  }
}

/** Tenant context is missing or malformed. Always fatal for the operation. */
export class TenantContextError extends TenentisError {
  constructor(message: string) {
    super('invalid_tenant_context', 400, message);
  }
}

/** Input failed validation (including tenant-defined field validation). */
export class ValidationError extends TenentisError {
  readonly issues: readonly string[];
  constructor(issues: readonly string[]) {
    super('validation_failed', 422, `validation failed: ${issues.join('; ')}`);
    this.issues = issues;
  }
}

export class NotFoundError extends TenentisError {
  constructor(message = 'not found') {
    super('not_found', 404, message);
  }
}
