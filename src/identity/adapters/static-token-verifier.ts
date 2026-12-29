import { timingSafeEqual } from 'node:crypto';
import { isProduction } from '../../config/runtime-mode.ts';
import { createTrustedPrincipal, type PrincipalVerifier, type RequestCredentials, type TrustedPrincipal } from '../principal.ts';

/**
 * DEVELOPMENT AND TEST ONLY.
 *
 * Maps opaque bearer tokens to identities held in memory. It exists so the
 * vertical slice and its tests can exercise the full request boundary without
 * an identity provider. It refuses to construct in production, which is also what
 * an unset NODE_ENV means.
 *
 * A production deployment must use a real adapter (e.g. an OIDC verifier that
 * checks issuer, audience, algorithm, signature and expiry) that implements the
 * same PrincipalVerifier interface.
 */
export class StaticTokenVerifier implements PrincipalVerifier {
  readonly name = 'static-token (development only)';
  readonly #tokens: ReadonlyArray<{ token: Buffer; issuer: string; subject: string }>;

  constructor(tokens: ReadonlyArray<{ token: string; issuer: string; subject: string }>, env = process.env) {
    if (isProduction(env)) {
      throw new Error('StaticTokenVerifier must not be used in production (an unset NODE_ENV means production)');
    }
    for (const t of tokens) {
      if (t.token.length < 24) throw new Error('static tokens must be at least 24 characters');
    }
    this.#tokens = tokens.map((t) => ({ token: Buffer.from(t.token), issuer: t.issuer, subject: t.subject }));
  }

  async verify(request: RequestCredentials): Promise<TrustedPrincipal | null> {
    const header = request.headers['authorization'];
    if (typeof header !== 'string') return null;
    const match = /^Bearer ([A-Za-z0-9._~+/=-]{24,512})$/.exec(header);
    if (!match) return null;
    const presented = Buffer.from(match[1]!);
    for (const entry of this.#tokens) {
      if (entry.token.length === presented.length && timingSafeEqual(entry.token, presented)) {
        return createTrustedPrincipal({ issuer: entry.issuer, subject: entry.subject, verifiedBy: this.name });
      }
    }
    return null;
  }
}
