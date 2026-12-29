import { isProduction } from '../../config/runtime-mode.ts';
import type { PrincipalVerifier } from '../principal.ts';
import { OidcTokenVerifier } from './oidc-token-verifier.ts';
import { StaticTokenVerifier } from './static-token-verifier.ts';

/**
 * Builds the server's one verifier from the environment. TENENTIS_AUTH selects
 * it explicitly ("static", the default outside production, or "oidc"; production
 * has no default and accepts only "oidc"). The two are never active together,
 * and OIDC settings without TENENTIS_AUTH=oidc are an error rather than a
 * silent fallback to development tokens. Empty values count as unset.
 */
export async function verifierFromEnv(env: NodeJS.ProcessEnv = process.env): Promise<PrincipalVerifier> {
  const mode = env.TENENTIS_AUTH || 'static';

  if (mode === 'oidc') {
    const required = (name: string): string => {
      const value = env[name];
      if (!value) throw new Error(`${name} is required when TENENTIS_AUTH=oidc`);
      return value;
    };
    const jwksUri = env.TENENTIS_OIDC_JWKS_URI;
    const algorithms = env.TENENTIS_OIDC_ALGORITHMS;
    const tokenType = env.TENENTIS_OIDC_TOKEN_TYPE;
    return OidcTokenVerifier.connect(
      {
        issuer: required('TENENTIS_OIDC_ISSUER'),
        audience: required('TENENTIS_OIDC_AUDIENCE'),
        ...(jwksUri ? { jwksUri } : {}),
        ...(algorithms ? { algorithms: algorithms.split(',').map((a) => a.trim()) } : {}),
        ...(tokenType ? { tokenType } : {}),
      },
      env,
    );
  }

  if (isProduction(env)) throw new Error('TENENTIS_AUTH must be "oidc" in production (an unset NODE_ENV means production)');
  if (mode !== 'static') throw new Error('TENENTIS_AUTH must be "static" or "oidc"');
  const stray = Object.keys(env).find((name) => name.startsWith('TENENTIS_OIDC_') && env[name]);
  if (stray) throw new Error(`${stray} is set but TENENTIS_AUTH is not "oidc"`);
  return new StaticTokenVerifier(parseDevTokens(env.TENENTIS_DEV_TOKENS ?? ''), env);
}

/** "token:issuer:subject" entries separated by commas. */
function parseDevTokens(raw: string): { token: string; issuer: string; subject: string }[] {
  return raw
    .split(',')
    .filter(Boolean)
    .map((entry) => {
      const [token, ...rest] = entry.split(':');
      const subject = rest.pop();
      const issuer = rest.join(':');
      if (!token || !issuer || !subject) throw new Error('TENENTIS_DEV_TOKENS entries must be token:issuer:subject');
      return { token, issuer, subject };
    });
}
