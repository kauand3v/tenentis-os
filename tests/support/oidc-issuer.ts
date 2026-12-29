import { createServer, type RequestListener, type Server } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey, type JWK, type JWTPayload } from 'jose';

export const AUDIENCE = 'https://api.test.tenentis.local';

interface SigningKey {
  readonly kid: string;
  readonly alg: string;
  readonly privateKey: CryptoKey;
  readonly publicJwk: JWK;
}

export async function signingKey(kid: string, alg = 'RS256'): Promise<SigningKey> {
  const { privateKey, publicKey } = await generateKeyPair(alg, { extractable: true });
  return { kid, alg, privateKey, publicJwk: { ...(await exportJWK(publicKey)), kid, alg, use: 'sig' } };
}

export interface TokenOverrides {
  /** Merged over valid claims; a value of undefined removes the claim. */
  claims?: Record<string, unknown>;
  header?: Record<string, unknown>;
  key?: SigningKey;
}

/** Serves the issuer over https under `hostname`, which the client must resolve to loopback. */
export interface IssuerTls {
  readonly key: string;
  readonly cert: string;
  readonly hostname: string;
}

/**
 * A real OIDC issuer on loopback: serves discovery and JWKS over HTTP(S) and signs
 * tokens with real keys. Only the login pages are missing. The mutable fields
 * let a test rotate keys or break an endpoint.
 */
export class LocalIssuer {
  readonly #server: Server;
  readonly #origin: string;
  key: SigningKey;
  published: SigningKey[];
  /** Merged over the valid discovery document. */
  discovery: Record<string, unknown> = {};
  discoveryStatus = 200;
  jwksStatus = 200;
  jwksRequests = 0;

  private constructor(server: Server, key: SigningKey, origin: string) {
    this.#server = server;
    this.#origin = origin;
    this.key = key;
    this.published = [key];
  }

  static async start(tls?: IssuerTls): Promise<LocalIssuer> {
    let issuer: LocalIssuer;
    const listener: RequestListener = (req, res) => {
      const json = (status: number, body: unknown): void => {
        res.writeHead(status, { 'content-type': 'application/json', location: `${issuer.url}/elsewhere` });
        res.end(JSON.stringify(body));
      };
      if (req.url === '/.well-known/openid-configuration') {
        return json(issuer.discoveryStatus, { issuer: issuer.url, jwks_uri: `${issuer.url}/jwks`, ...issuer.discovery });
      }
      if (req.url === '/jwks') {
        issuer.jwksRequests += 1;
        return json(issuer.jwksStatus, { keys: issuer.published.map((k) => k.publicJwk) });
      }
      return json(404, {});
    };
    const server = tls ? createTlsServer({ key: tls.key, cert: tls.cert }, listener) : createServer(listener);
    issuer = new LocalIssuer(server, await signingKey('key-1'), tls ? `https://${tls.hostname}` : 'http://127.0.0.1');
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return issuer;
  }

  get url(): string {
    return `${this.#origin}:${(this.#server.address() as AddressInfo).port}`;
  }

  async token(subject: string, overrides: TokenOverrides = {}): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    const key = overrides.key ?? this.key;
    const claims = { iss: this.url, aud: AUDIENCE, sub: subject, iat: now, exp: now + 300, ...overrides.claims };
    const present = Object.fromEntries(Object.entries(claims).filter(([, v]) => v !== undefined)) as JWTPayload;
    return new SignJWT(present).setProtectedHeader({ alg: key.alg, kid: key.kid, ...overrides.header }).sign(key.privateKey);
  }

  async stop(): Promise<void> {
    this.#server.closeAllConnections();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }
}
