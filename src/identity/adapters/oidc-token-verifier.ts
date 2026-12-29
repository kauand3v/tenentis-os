import { createRemoteJWKSet, errors, jwtVerify, type JWTVerifyGetKey, type JWTVerifyOptions } from 'jose';
import { isProduction } from '../../config/runtime-mode.ts';
import { IdentityProviderUnavailableError } from '../../errors.ts';
import { createTrustedPrincipal, type PrincipalVerifier, type RequestCredentials, type TrustedPrincipal } from '../principal.ts';

/**
 * Verifies JWT access tokens issued by one OpenID Connect provider, presented
 * as `Authorization: Bearer <token>`. Provider-neutral: it uses only standard
 * discovery, JWKS and registered claims.
 *
 * The adapter answers "who is calling" and nothing else. The principal is the
 * token's `iss` and `sub`; tenant, organization, role and scope claims are
 * ignored, because membership authorization decides tenant access.
 *
 * It does not run the login itself (redirects, PKCE, refresh, sessions): the
 * client application obtains the token from the provider.
 */
export interface OidcVerifierOptions {
  /** Exact `iss` value, as the provider publishes it (a trailing slash matters). */
  readonly issuer: string;
  /** The `aud` value that identifies THIS API at the provider, not a login client id. */
  readonly audience: string;
  /** Signing keys URL. When omitted it is read once, at startup, from the provider's discovery document. */
  readonly jwksUri?: string;
  /** Accepted signature algorithms, asymmetric only. Default RS256 and ES256. */
  readonly algorithms?: readonly string[];
  /** Required `typ` header, e.g. "at+jwt" (RFC 9068). Set it when the provider emits one. */
  readonly tokenType?: string;
}

const ASYMMETRIC = ['RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512', 'ES256', 'ES384', 'ES512', 'EdDSA', 'Ed25519'];
const CLOCK_TOLERANCE_SECONDS = 30;
const HTTP_TIMEOUT_MS = 5_000;
const MAX_TOKEN_LENGTH = 8_192;
const MAX_SUBJECT_LENGTH = 512; // tenentis.subjects.external_id

/** Verification failures caused by the presented token. Anything else is an outage or a bug, not a 401. */
const INVALID_TOKEN = new Set<string>([
  errors.JOSEAlgNotAllowed.code,
  errors.JOSENotSupported.code,
  errors.JWKSNoMatchingKey.code,
  errors.JWKSMultipleMatchingKeys.code,
  errors.JWSInvalid.code,
  errors.JWSSignatureVerificationFailed.code,
  errors.JWTClaimValidationFailed.code,
  errors.JWTExpired.code,
  errors.JWTInvalid.code,
]);

export class OidcTokenVerifier implements PrincipalVerifier {
  readonly name = 'oidc';
  readonly #keys: JWTVerifyGetKey;
  readonly #options: JWTVerifyOptions;

  private constructor(keys: JWTVerifyGetKey, options: JWTVerifyOptions) {
    this.#keys = keys;
    this.#options = options;
  }

  /** Validates the configuration and resolves the signing keys URL. Rejects instead of starting half-configured. */
  static async connect(options: OidcVerifierOptions, env: NodeJS.ProcessEnv = process.env): Promise<OidcTokenVerifier> {
    const { issuer, audience, tokenType, algorithms = ['RS256', 'ES256'] } = options;
    if (!audience) throw new Error('OIDC audience is required');
    if (algorithms.length === 0 || !algorithms.every((a) => ASYMMETRIC.includes(a))) {
      throw new Error(`OIDC algorithms must be a non-empty subset of ${ASYMMETRIC.join(', ')}`);
    }
    secureUrl(issuer, 'OIDC issuer', env);
    const jwksUri = secureUrl(options.jwksUri ?? (await discoverJwksUri(issuer)), 'OIDC jwks_uri', env);

    // jose caches keys for 10 minutes and refetches for an unknown `kid` at most
    // once per 30 seconds, so rotation works and made-up kids cannot flood the provider.
    return new OidcTokenVerifier(createRemoteJWKSet(jwksUri, { timeoutDuration: HTTP_TIMEOUT_MS }), {
      issuer,
      audience,
      algorithms: [...algorithms],
      clockTolerance: CLOCK_TOLERANCE_SECONDS,
      requiredClaims: ['sub', 'exp'], // jose does not require exp by default
      ...(tokenType ? { typ: tokenType } : {}),
    });
  }

  async verify(request: RequestCredentials): Promise<TrustedPrincipal | null> {
    const header = request.headers['authorization'];
    if (typeof header !== 'string') return null;
    const token = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i.exec(header)?.[1];
    if (!token || token.length > MAX_TOKEN_LENGTH) return null;

    try {
      const { payload } = await jwtVerify(token, this.#keys, this.#options);
      const { iss, sub } = payload;
      if (typeof iss !== 'string' || typeof sub !== 'string' || !sub || sub.length > MAX_SUBJECT_LENGTH) return null;
      return createTrustedPrincipal({ issuer: iss, subject: sub, verifiedBy: this.name });
    } catch (error) {
      if (error instanceof errors.JOSEError && INVALID_TOKEN.has(error.code)) return null;
      throw new IdentityProviderUnavailableError(error);
    }
  }
}

/** https only; plain http is accepted for a loopback issuer outside production. */
function secureUrl(value: string, label: string, env: NodeJS.ProcessEnv): URL {
  if (!URL.canParse(value)) throw new Error(`${label} is not a valid URL`);
  const url = new URL(value);
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.protocol === 'https:' || (url.protocol === 'http:' && loopback && !isProduction(env))) return url;
  throw new Error(`${label} must use https`);
}

/** OpenID Connect Discovery 1.0, section 4. */
async function discoverJwksUri(issuer: string): Promise<string> {
  const url = `${issuer.replace(/\/$/, '')}/.well-known/openid-configuration`;
  let document: { issuer?: unknown; jwks_uri?: unknown } | null;
  try {
    const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
    if (response.status !== 200) throw new Error(`status ${response.status}`);
    document = (await response.json()) as typeof document;
  } catch (cause) {
    throw new Error(`OIDC discovery failed: ${url}`, { cause });
  }
  if (document?.issuer !== issuer) throw new Error(`OIDC discovery document at ${url} names a different issuer`);
  if (typeof document.jwks_uri !== 'string') throw new Error(`OIDC discovery document at ${url} has no jwks_uri`);
  return document.jwks_uri;
}
