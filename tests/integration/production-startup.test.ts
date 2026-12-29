/**
 * Starts the real server command as its own process. Everything on the secure
 * path is real: certificates, host name checks, PostgreSQL over TLS, and an
 * https identity provider that signs tokens.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createTwoTenantWorld, ISSUER, openPools, urls, type Pools, type TwoTenantWorld } from '../support/fixtures.ts';
import { AUDIENCE, LocalIssuer } from '../support/oidc-issuer.ts';
import { setServerTls, TestAuthority } from '../support/tls.ts';

const PRELOAD = new URL('../support/resolve-test-hosts.ts', import.meta.url).href;
const cli = (name: string) => fileURLToPath(new URL(`../../src/cli/${name}.ts`, import.meta.url));

let pools: Pools;
let world: TwoTenantWorld;
let authority: TestAuthority;
let stranger: TestAuthority;
let issuer: LocalIssuer;
let running: ChildProcess[] = [];

beforeAll(async () => {
  pools = openPools();
  world = await createTwoTenantWorld(pools);
  authority = new TestAuthority();
  stranger = new TestAuthority();
  issuer = await LocalIssuer.start({ ...authority.issue('idp.tenentis.test'), hostname: 'idp.tenentis.test' });
  await setServerTls(urls().privileged, authority.issue('db.tenentis.test'));
});

afterEach(async () => {
  for (const child of running) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    child.kill('SIGKILL');
    await once(child, 'exit');
  }
  running = [];
});

afterAll(async () => {
  await setServerTls(urls().privileged, 'reset');
  await issuer?.stop();
  authority?.remove();
  stranger?.remove();
  await pools?.end();
});

/** The role's URL on the direct server (never the pooler), under a name the certificate may or may not cover. */
function databaseUrl(role: 'app' | 'authz' | 'migrator', query = '?sslmode=verify-full', host = 'db.tenentis.test'): string {
  const url = new URL(urls()[role]);
  url.hostname = host;
  url.port = new URL(urls().privileged).port || '5432';
  return url.href + query;
}

const secureEnv = (): Record<string, string> => ({
  NODE_ENV: 'production',
  TENENTIS_AUTH: 'oidc',
  TENENTIS_OIDC_ISSUER: issuer.url,
  TENENTIS_OIDC_AUDIENCE: AUDIENCE,
  TENENTIS_APP_DATABASE_URL: databaseUrl('app'),
  TENENTIS_AUTHZ_DATABASE_URL: databaseUrl('authz'),
  NODE_EXTRA_CA_CERTS: authority.caFile,
  PORT: '0',
});

interface Outcome {
  readonly code: number | null;
  readonly output: string;
  /** Set when the server announced that it accepts requests. */
  readonly base: string | null;
}

/** Runs a command until it exits or, for the server, until it listens. */
async function run(command: string, env: Record<string, string>): Promise<Outcome> {
  const child = spawn(process.execPath, ['--import', PRELOAD, cli(command)], {
    env: { TEST_DATABASE_ADDRESS: new URL(urls().privileged).hostname, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  running.push(child);
  let output = '';
  return new Promise((resolve) => {
    const collect = (chunk: Buffer): void => {
      output += chunk.toString();
      const base = /tenentis server on (http:\S+)/.exec(output)?.[1];
      if (base) resolve({ code: null, output, base });
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.on('close', (code) => resolve({ code, output, base: null }));
  });
}

async function expectRefused(env: Record<string, string>, reason: RegExp): Promise<void> {
  const { code, output, base } = await run('serve', env);
  expect(base, output).toBeNull();
  expect(code).toBe(1);
  expect(output).toMatch(/refused to start/);
  expect(output).toMatch(reason);
  expect(output).not.toMatch(/\n\s+at /); // no stack trace
  for (const role of ['app', 'authz'] as const) expect(output).not.toContain(new URL(urls()[role]).password);
  if (env.TENENTIS_DEV_TOKENS) expect(output).not.toContain(env.TENENTIS_DEV_TOKENS.split(':')[0]);
}

const status = async (base: string, tenantId: string, token: string): Promise<number> =>
  (await fetch(`${base}/v1/tenants/${tenantId}/contacts`, { headers: { authorization: `Bearer ${token}` } })).status;
const devTokens = () => `${world.alice.token}:${ISSUER}:${world.alice.externalId}`;
const without = (env: Record<string, string>, ...names: string[]) =>
  Object.fromEntries(Object.entries(env).filter(([name]) => !names.includes(name)));

describe('a secure production configuration', () => {
  it('starts, serves provider identities, and keeps tenants apart', async () => {
    const subject = await world.provisioning.ensureSubject({ issuer: issuer.url, externalId: 'prod-owner' });
    await world.provisioning.grantMembership({ tenantId: world.tenantA.id, subjectId: subject.id, role: 'owner' });

    const { base, output } = await run('serve', secureEnv());
    expect(output).toMatch(/mode: production, auth: oidc/);
    const token = await issuer.token('prod-owner');
    expect(await status(base!, world.tenantA.id, token)).toBe(200);
    expect(await status(base!, world.tenantB.id, token)).toBe(403);
    expect(await status(base!, world.tenantA.id, world.alice.token)).toBe(401); // a development token
    const expired = await issuer.token('prod-owner', { claims: { exp: Math.floor(Date.now() / 1000) - 60 } });
    const elsewhere = await issuer.token('prod-owner', { claims: { aud: 'https://another-api.example' } });
    for (const bad of [expired, elsewhere]) expect(await status(base!, world.tenantA.id, bad)).toBe(401);
  });

  it('is what an unset NODE_ENV gets too, and a private CA can come from the URL', async () => {
    const ca = `?sslmode=verify-full&sslrootcert=${authority.caFile}`;
    const env = { ...without(secureEnv(), 'NODE_ENV'), TENENTIS_APP_DATABASE_URL: databaseUrl('app', ca) };
    expect((await run('serve', env)).output).toMatch(/mode: production, auth: oidc/);
  });
});

describe('refused before any connection', () => {
  it('the configuration of the audit finding: public address, development tokens, no TLS, NODE_ENV forgotten', async () => {
    let connections = 0;
    const trap = createServer((socket) => {
      connections += 1;
      socket.destroy();
    });
    await new Promise<void>((resolve) => trap.listen(0, '127.0.0.1', resolve));
    const target = `postgres://tenentis_app:unused-password@127.0.0.1:${(trap.address() as AddressInfo).port}/x`;
    const env = { HOST: '0.0.0.0', PORT: '0', TENENTIS_DEV_TOKENS: devTokens(), TENENTIS_APP_DATABASE_URL: target, TENENTIS_AUTHZ_DATABASE_URL: target };
    try {
      await expectRefused(env, /TENENTIS_AUTH[\s\S]*TENENTIS_DEV_TOKENS[\s\S]*TENENTIS_OIDC_ISSUER[\s\S]*TENENTIS_APP_DATABASE_URL[^\n]*verify-full/);
      await expectRefused({ ...env, NODE_ENV: 'production' }, /TENENTIS_AUTH/);
      expect(connections).toBe(0);
    } finally {
      await new Promise<void>((resolve) => trap.close(() => resolve()));
    }
  });

  it('missing OIDC settings, development tokens next to OIDC, and disabled certificate checks', async () => {
    await expectRefused(without(secureEnv(), 'TENENTIS_OIDC_ISSUER'), /TENENTIS_OIDC_ISSUER is required/);
    await expectRefused({ ...secureEnv(), TENENTIS_DEV_TOKENS: devTokens() }, /TENENTIS_DEV_TOKENS must not be set/);
    await expectRefused({ ...secureEnv(), TENENTIS_APP_DATABASE_URL: databaseUrl('app', '?sslmode=no-verify') }, /TENENTIS_APP_DATABASE_URL/);
    await expectRefused({ ...secureEnv(), NODE_TLS_REJECT_UNAUTHORIZED: '0' }, /NODE_TLS_REJECT_UNAUTHORIZED/);
  });

  it('the migration command follows the same database rule', async () => {
    const refused = await run('migrate', { TENENTIS_MIGRATOR_DATABASE_URL: databaseUrl('migrator', '') });
    expect(refused.code).toBe(1);
    expect(refused.output).toMatch(/TENENTIS_MIGRATOR_DATABASE_URL[^\n]*verify-full/);
    expect(refused.output).not.toContain(new URL(urls().migrator).password);
    const env = { TENENTIS_MIGRATOR_DATABASE_URL: databaseUrl('migrator'), NODE_EXTRA_CA_CERTS: authority.caFile };
    const accepted = await run('migrate', env);
    expect(accepted.code, accepted.output).toBe(0);
  });
});

describe('refused while connecting', () => {
  it('a database certificate for another host name', async () => {
    const env = { ...secureEnv(), TENENTIS_AUTHZ_DATABASE_URL: databaseUrl('authz', undefined, 'other.tenentis.test') };
    await expectRefused(env, /altnames/);
  });

  it('a database certificate from an unknown authority', async () => {
    const env = { ...secureEnv(), TENENTIS_APP_DATABASE_URL: databaseUrl('app', `?sslmode=verify-full&sslrootcert=${stranger.caFile}`) };
    await expectRefused(env, /certificate/);
  });

  it('an identity provider that is unreachable, untrusted, or names another issuer', async () => {
    await expectRefused(without(secureEnv(), 'NODE_EXTRA_CA_CERTS'), /discovery[\s\S]*certificate/);
    issuer.discoveryStatus = 503;
    try {
      await expectRefused(secureEnv(), /discovery/);
      issuer.discoveryStatus = 200;
      issuer.discovery = { issuer: 'https://someone-else.example' };
      await expectRefused(secureEnv(), /issuer/);
    } finally {
      issuer.discoveryStatus = 200;
      issuer.discovery = {};
    }
  });

  it('a database server without TLS', async () => {
    await setServerTls(urls().privileged, 'off');
    try {
      await expectRefused(secureEnv(), /does not support SSL/);
    } finally {
      await setServerTls(urls().privileged, authority.issue('db.tenentis.test'));
    }
  });
});

it('development still starts with development tokens and no TLS, on this machine only', async () => {
  const env = {
    NODE_ENV: 'development',
    PORT: '0',
    TENENTIS_DEV_TOKENS: devTokens(),
    TENENTIS_APP_DATABASE_URL: urls().app,
    TENENTIS_AUTHZ_DATABASE_URL: urls().authz,
  };
  const { base, output } = await run('serve', env);
  expect(output).toMatch(/on http:\/\/127\.0\.0\.1:\d+ \(mode: development, auth: static/);
  expect(await status(base!, world.tenantA.id, world.alice.token)).toBe(200);
  expect(await status(base!, world.tenantB.id, world.alice.token)).toBe(403);
  await expectRefused({ ...env, HOST: '0.0.0.0' }, /TENENTIS_DEV_ALLOW_NON_LOOPBACK/);
});

it('a running server exposes readiness, keeps metrics on their own port, logs JSON, and stops cleanly', async () => {
  const env = {
    NODE_ENV: 'development', PORT: '0', TENENTIS_OPS_PORT: '0', TENENTIS_SHUTDOWN_DEADLINE_SECONDS: '5',
    TENENTIS_DEV_TOKENS: devTokens(), TENENTIS_APP_DATABASE_URL: urls().app, TENENTIS_AUTHZ_DATABASE_URL: urls().authz,
  };
  const { base, output } = await run('serve', env);
  const child = running.at(-1)!;
  let log = output;
  child.stdout!.on('data', (chunk: Buffer) => (log += chunk.toString()));
  const ops = /operations port on (http:[^"\s]+)/.exec(output)![1]!;
  expect((await fetch(`${base}/readyz`)).status).toBe(200);
  expect((await fetch(`${base}/metrics`)).status).toBe(404);
  expect(await status(base!, world.tenantA.id, world.alice.token)).toBe(200);
  const metrics = await (await fetch(`${ops}/metrics`)).text();
  expect(metrics).toContain('tenentis_http_requests_total{method="GET",route="/v1/tenants/:tenantId/contacts",status="200"} 1');
  expect(metrics).toMatch(/tenentis_db_pool_connections\{pool="app",state="open"\} [1-9]/);
  expect(metrics).toContain('tenentis_event_loop_delay_p99_seconds');
  expect(metrics).not.toContain(world.tenantA.id);

  child.kill('SIGTERM');
  const [code] = (await once(child, 'exit')) as [number];
  expect(code, log).toBe(0);
  const lines = log.trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
  expect(lines.filter((l) => l.message === 'shutdown').map((l) => l.phase)).toEqual(['draining', 'closing', 'stopped']);
  expect(lines.filter((l) => l.message === 'request').map((l) => l.route)).toEqual([null, '/v1/tenants/:tenantId/contacts']);
  expect(log).not.toContain(world.alice.token);
});
