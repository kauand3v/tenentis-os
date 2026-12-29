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
 * PostgreSQL ended the transaction because of a deadlock or a timeout. Everything
 * was rolled back, so the caller may try again. `cause` is for server logs only.
 */
export class TransactionRefusedError extends TenentisError {
  constructor(cause: unknown) {
    super('try_again', 503, 'the operation could not be completed now; nothing was changed', { cause });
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

/** The request is valid but contradicts the current state, e.g. removing the last owner. */
export class ConflictError extends TenentisError {
  constructor(message: string, code = 'conflict') {
    super(code, 409, message);
  }
}

/** A rate limit was reached. `limitName` is for logs; the client learns only when to come back. */
export class RateLimitedError extends TenentisError {
  readonly limitName: string;
  readonly retryAfterMs: number;
  constructor(limitName: string, retryAfterMs: number) {
    super('rate_limited', 429, 'too many requests; try again later');
    this.limitName = limitName;
    this.retryAfterMs = retryAfterMs;
  }
}

/** This process already handles as many requests as it accepts. Nothing was changed. */
export class OverloadedError extends TenentisError {
  constructor() {
    super('overloaded', 503, 'the service is temporarily unavailable');
  }
}
