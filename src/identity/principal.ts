/**
 * Trusted principal boundary.
 *
 * Authentication is NOT done by the core. An authentication adapter (OIDC,
 * session cookie, mTLS, a test double, ...) verifies credentials and returns a
 * TrustedPrincipal. The core only accepts principals produced through
 * `createTrustedPrincipal`, which adapters call after verification succeeds.
 *
 * A principal identifies WHO the caller is. It never says which tenant they
 * may act in: that is decided by membership authorization (authorizer.ts).
 * Tenant or organization identifiers supplied by the client are a selection,
 * never proof of membership.
 */

const PRINCIPAL_BRAND: unique symbol = Symbol('tenentis.trustedPrincipal');

export interface TrustedPrincipal {
  readonly [PRINCIPAL_BRAND]: true;
  /** Identity issuer, e.g. the OIDC `iss`. */
  readonly issuer: string;
  /** Issuer-scoped subject identifier, e.g. the OIDC `sub`. */
  readonly subject: string;
  /** Name of the adapter that verified this principal (for audit/logs). */
  readonly verifiedBy: string;
}

const issued = new WeakSet<object>();

export function createTrustedPrincipal(input: {
  issuer: string;
  subject: string;
  verifiedBy: string;
}): TrustedPrincipal {
  for (const [field, value] of Object.entries(input)) {
    if (typeof value !== 'string' || value.length === 0 || value.length > 512) {
      throw new Error(`trusted principal field "${field}" must be a non-empty string (max 512)`);
    }
  }
  const principal: TrustedPrincipal = Object.freeze({
    [PRINCIPAL_BRAND]: true as const,
    issuer: input.issuer,
    subject: input.subject,
    verifiedBy: input.verifiedBy,
  });
  issued.add(principal);
  return principal;
}

/** True only for objects created by createTrustedPrincipal in this process. */
export function isTrustedPrincipal(value: unknown): value is TrustedPrincipal {
  return typeof value === 'object' && value !== null && issued.has(value);
}

/**
 * A subject and tenant that were authorized before and named by a source that
 * proved it, such as a signed job envelope. It is not an authorization: the
 * membership is checked again. Deliberately not exported from src/index.ts.
 */
export interface VerifiedSubject {
  readonly subjectId: string;
  readonly tenantId: string;
}

const verifiedSubjects = new WeakSet<object>();

/** Call only after verifying the source. The source audit reports other callers. */
export function createVerifiedSubject(input: VerifiedSubject): VerifiedSubject {
  const subject: VerifiedSubject = Object.freeze({ subjectId: input.subjectId, tenantId: input.tenantId });
  verifiedSubjects.add(subject);
  return subject;
}

/** True only for objects created by createVerifiedSubject in this process. */
export function isVerifiedSubject(value: unknown): value is VerifiedSubject {
  return typeof value === 'object' && value !== null && verifiedSubjects.has(value);
}

/** Minimal, transport-neutral view of an incoming request's credentials. */
export interface RequestCredentials {
  readonly headers: Readonly<Record<string, string | readonly string[] | undefined>>;
}

/**
 * Authentication adapter contract. Return null when the request carries no
 * valid credentials; never throw for "not authenticated". Throw only when the
 * credentials cannot be checked (IdentityProviderUnavailableError). Adapters must not
 * read tenant identifiers.
 */
export interface PrincipalVerifier {
  readonly name: string;
  verify(request: RequestCredentials): Promise<TrustedPrincipal | null>;
}
