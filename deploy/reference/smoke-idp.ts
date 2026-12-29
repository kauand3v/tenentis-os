/** TEST ONLY: a minimal identity provider for smoke.sh. It gives a token to anyone who asks. */
import { readFileSync } from 'node:fs';
import { createServer as createHttp } from 'node:http';
import { createServer } from 'node:https';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

const issuer = process.env.ISSUER!;
const { privateKey, publicKey } = await generateKeyPair('RS256');
const jwk = { ...(await exportJWK(publicKey)), kid: 'smoke', alg: 'RS256', use: 'sig' };

createServer({ key: readFileSync('/tls/key.pem'), cert: readFileSync('/tls/cert.pem') }, (req, res) => {
  const body = req.url === '/jwks' ? { keys: [jwk] } : { issuer, jwks_uri: `${issuer}/jwks` };
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
}).listen(9443);

createHttp((req, res) => {
  const sub = new URL(req.url!, 'http://localhost').searchParams.get('sub') ?? '';
  void new SignJWT({}).setProtectedHeader({ alg: 'RS256', kid: 'smoke' }).setIssuer(issuer).setAudience(process.env.AUDIENCE!).setSubject(sub).setIssuedAt().setExpirationTime('10m').sign(privateKey).then((t) => res.end(t));
}).listen(9080, '127.0.0.1');
