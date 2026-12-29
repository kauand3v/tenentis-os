import { randomBytes, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { assertSecureServerConfig, InsecureConfigurationError } from '../config/startup-gate.ts';
import { createPool } from '../db/pools.ts';
import { TenantBoundary } from '../http/boundary.ts';
import type { TenantRoute } from '../http/router.ts';
import { coreRoutes, jobRoutes, memberRoutes } from '../http/routes.ts';
import { createTenentisServer } from '../http/server.ts';
import { StaticTokenVerifier } from '../identity/adapters/static-token-verifier.ts';
import { MembershipAuthorizer } from '../identity/authorizer.ts';
import { MEMBERSHIP_ROLES, roleRank, type MembershipRole } from '../identity/roles.ts';
import { JobQueue } from '../jobs/queue.ts';
import { InvitationAcceptance } from '../tenancy/invitation-acceptance.ts';
import { TenantProvisioning } from '../tenancy/provisioning.ts';
import { assertLocalTarget } from './attack-simulator.ts';
import { syntheticPrincipal, type DisposableDatabase, type SyntheticWorld } from './disposable.ts';
import { held, inconclusive, notTested, scenario, violated, type Observation, type ScenarioResult } from './scenario.ts';

/**
 * Asks every tenant route of the real server without credentials, as a member
 * of another tenant, and with every role below the required one. It also asks
 * once with the required role: without that, a server that refuses everybody
 * would look perfect.
 */
export async function auditRouteAccess(
  db: Pick<DisposableDatabase, 'app' | 'authz' | 'admin' | 'members'>, world: SyntheticWorld, extraRoutes: readonly TenantRoute[] = [],
  required: (route: TenantRoute) => MembershipRole = (route) => route.permission.minimumRole,
): Promise<ScenarioResult[]> {
  assertLocalTarget(db.app);
  const app = createPool('app', { connectionString: db.app, max: 3 });
  const authz = createPool('authz', { connectionString: db.authz, max: 2 });
  const admin = createPool('admin', { connectionString: db.admin, max: 1 });
  const members = createPool('members', { connectionString: db.members, max: 1 });
  const tenantId = world.a.tenantId;
  try {
    const provisioning = new TenantProvisioning(admin, 'isolation-assurance');
    const run = randomBytes(4).toString('hex');
    const stranger = { token: randomBytes(24).toString('hex'), issuer: world.b.principal.issuer, subject: world.b.principal.subject };
    const accounts = new Map<MembershipRole, typeof stranger & { id: string }>();
    for (const role of MEMBERSHIP_ROLES) {
      const { issuer, subject } = syntheticPrincipal(`access-${role}-${run}`);
      const { id } = await provisioning.ensureSubject({ issuer, externalId: subject });
      await provisioning.grantMembership({ tenantId, subjectId: id, role });
      accounts.set(role, { token: randomBytes(24).toString('hex'), issuer, subject, id });
    }
    const queue = new JobQueue([randomBytes(32).toString('hex')]);
    const verifier = new StaticTokenVerifier([stranger, ...accounts.values()], { NODE_ENV: 'development' }); // synthetic identities on a local server
    const server = createTenentisServer({
      boundary: new TenantBoundary({ verifier, authorizer: new MembershipAuthorizer(authz), appPool: app, membersPool: members }),
      invitations: new InvitationAcceptance({ membersPool: members, authzPool: authz }), jobs: queue, routes: extraRoutes,
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const ask = async (route: TenantRoute, token?: string, ownId: string = randomUUID()): Promise<number> => {
      const path = route.path.replace(':tenantId', tenantId).replace(':subjectId', ownId).replace(/:[a-zA-Z]+/g, () => randomUUID());
      const res = await fetch(base + path, {
        method: route.method,
        headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(route.method === 'GET' ? {} : { 'content-type': 'application/json' }) },
        ...(route.method === 'GET' ? {} : { body: '{}' }),
      });
      await res.arrayBuffer();
      return res.status;
    };
    const expect = (status: number, wanted: number): Observation =>
      status === wanted ? held(String(status)) : status < 500 ? violated(`status ${status}, expected ${wanted}`) : inconclusive(`status ${status}`);
    try {
      const results: ScenarioResult[] = [];
      for (const route of [...coreRoutes, ...memberRoutes, ...jobRoutes(queue), ...extraRoutes]) {
        const object = `${route.method} ${route.path}`;
        const check = async (name: string, title: string, fn: () => Promise<Observation>): Promise<void> =>
          void results.push(await scenario({ id: `route-access:${object}:${name}`, family: 'route-access', object, title }, fn));
        const needed = required(route);
        await check('anonymous', 'Call the route without credentials', async () => expect(await ask(route), 401));
        await check('stranger', 'Call the route as owner of another tenant', async () => expect(await ask(route, stranger.token), 403));
        await check('lower-role', `Call the route with every role below ${needed}`, async () => {
          const lower = MEMBERSHIP_ROLES.filter((r) => roleRank(r) < roleRank(needed));
          for (const role of lower) {
            const seen = expect(await ask(route, accounts.get(role)!.token), 403);
            if (seen.status !== 'held') return { ...seen, observed: `${role}: ${seen.observed}` };
          }
          return held(lower.length > 0 ? `403 for ${lower.join(', ')}` : 'every member may use it; there is no lower role');
        });
        await check('allowed', `Call the route as ${needed}`, async () => {
          // Aimed at the caller's own membership: everybody may leave, but not remove others.
          const { token, id } = accounts.get(needed)!;
          const status = await ask(route, token, id);
          await provisioning.grantMembership({ tenantId, subjectId: id, role: needed }); // in case it just left
          return status === 401 || status === 403 || status >= 500 ? inconclusive(`status ${status}: the refusals above say nothing if nobody gets in`) : held(`let in (${status})`);
        });
      }
      return results;
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    await Promise.all([app.end(), authz.end(), admin.end(), members.end()]);
  }
}

/** Not a real address or credential: `.invalid` never resolves. */
const url = (user: string, query = '?sslmode=verify-full'): string => `postgres://${user}:synthetic@db.tenentis.invalid/tenentis${query}`;
const SAFE: Readonly<Record<string, string>> = {
  NODE_ENV: 'production', TENENTIS_AUTH: 'oidc', TENENTIS_OIDC_ISSUER: 'https://idp.tenentis.invalid', TENENTIS_OIDC_AUDIENCE: 'tenentis-api',
  TENENTIS_APP_DATABASE_URL: url('tenentis_app'), TENENTIS_AUTHZ_DATABASE_URL: url('tenentis_authz'),
};
const UNSAFE: readonly { name: string; title: string; env: Readonly<Record<string, string | undefined>> }[] = [
  { name: 'dev-auth', title: 'development login in production', env: { TENENTIS_AUTH: 'dev' } },
  { name: 'dev-tokens', title: 'development tokens in production', env: { TENENTIS_DEV_TOKENS: '[]' } },
  { name: 'unknown-mode', title: 'an unknown environment name', env: { NODE_ENV: 'prod' } },
  { name: 'no-database-tls', title: 'a database connection without TLS', env: { TENENTIS_APP_DATABASE_URL: url('tenentis_app', '') } },
  { name: 'unverified-database-tls', title: 'database TLS without certificate checks', env: { TENENTIS_AUTHZ_DATABASE_URL: url('tenentis_authz', '?sslmode=no-verify') } },
  { name: 'node-tls-off', title: 'certificate checks switched off in Node.js', env: { NODE_TLS_REJECT_UNAUTHORIZED: '0' } },
  { name: 'http-issuer', title: 'an identity provider without https', env: { TENENTIS_OIDC_ISSUER: 'http://idp.tenentis.invalid' } },
  { name: 'no-audience', title: 'tokens for any audience', env: { TENENTIS_OIDC_AUDIENCE: undefined } },
  { name: 'migrator-url', title: 'the table owner\'s login in the API', env: { TENENTIS_MIGRATOR_DATABASE_URL: url('tenentis_migrator') } },
  { name: 'admin-url', title: 'the platform login in the API', env: { TENENTIS_ADMIN_DATABASE_URL: url('tenentis_admin') } },
  { name: 'short-job-key', title: 'a job signing key that can be guessed', env: { TENENTIS_JOB_SIGNING_KEYS: 'short' } },
  { name: 'rate-limit-typo', title: 'a rate limit that cannot be read', env: { TENENTIS_RATE_LIMIT_ADDRESS: 'lots' } },
];

type Gate = (env: NodeJS.ProcessEnv) => unknown;

/** Offers the start-up check one unsafe setting at a time. The safe settings must pass, or the refusals prove nothing. */
export async function auditProductionConfig(gate: Gate = assertSecureServerConfig): Promise<ScenarioResult[]> {
  const problem = (env: NodeJS.ProcessEnv): string | null => {
    try {
      gate(env);
      return null;
    } catch (error) {
      if (error instanceof InsecureConfigurationError) return error.message;
      throw error;
    }
  };
  const check = (name: string, title: string, fn: () => Observation) =>
    scenario({ id: `production-config:${name}`, family: 'production-config', object: 'start-up check', title }, async () => fn());
  const baseline = problem({ ...SAFE });
  return Promise.all([
    check('baseline', 'Start in production with safe settings', () => (baseline === null ? held('accepted') : inconclusive('safe settings were refused, so a refusal proves nothing'))),
    ...UNSAFE.map(({ name, title, env }) => check(name, `Start in production with ${title}`, () => {
      if (baseline !== null) return notTested('needs a baseline that is accepted');
      const merged = Object.fromEntries(Object.entries({ ...SAFE, ...env }).filter(([, v]) => v !== undefined));
      return problem(merged) === null ? violated('the server would start') : held('refused');
    })),
  ]);
}
