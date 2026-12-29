import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { TenentisClient } from '../../src/client/index.ts';
import { bundledRoutes, openApiDocument } from '../../src/http/openapi.ts';

const TENANT = '11111111-1111-4111-8111-111111111111';

describe('OpenAPI document', () => {
  const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
  const doc = JSON.parse(JSON.stringify(openApiDocument(bundledRoutes, version)));

  it('docs/openapi.json is current (run `pnpm openapi`)', () => {
    expect(JSON.parse(readFileSync('docs/openapi.json', 'utf8'))).toEqual(doc);
  });

  it('is consistent: unique operation ids, resolvable references, declared path parameters', () => {
    const operations = Object.entries(doc.paths).flatMap(([path, methods]) => Object.values(methods as Record<string, any>).map((o) => ({ path, ...o })));
    expect(new Set(operations.map((o) => o.operationId)).size).toBe(operations.length);
    for (const [, target] of JSON.stringify(doc).matchAll(/"\$ref":"#\/([^"]+)"/g)) expect(target!.split('/').reduce((at: any, k) => at?.[k], doc), target).toBeDefined();
    for (const o of operations) {
      const declared = o.parameters.filter((p: any) => p.in === 'path').map((p: any) => p.name);
      expect(declared, o.path).toEqual([...o.path.matchAll(/\{(\w+)\}/g)].map((m: any) => m[1]));
    }
  });

  it('refuses a route without a description', () => {
    expect(() => openApiDocument([{ ...bundledRoutes[0]!, docs: undefined as never }], '1.0.0')).toThrow(/has no docs/);
  });
});

describe('client', () => {
  /** Answers with the given responses in turn and records the requests. */
  function api(answers: (Response | Error)[], options = {}) {
    const calls: { url: string; init: RequestInit & { headers: Record<string, string> } }[] = [];
    const fake = (async (url: string, init: never) => {
      calls.push({ url, init });
      const next = answers.shift()!;
      if (next instanceof Error) throw next;
      return next;
    }) as unknown as typeof fetch;
    const client = new TenentisClient({ baseUrl: 'https://api.example.test/', token: () => `t${calls.length}`, fetch: fake, ...options });
    return { tenant: client.tenant(TENANT), calls };
  }
  const json = (status: number, body: unknown, headers = {}) => new Response(JSON.stringify(body), { status, headers });
  const contact = { data: { id: 'c1' } };

  it('repeats a write with the same key and a fresh token after a lost connection and a 503', async () => {
    const { tenant, calls } = api([new TypeError('fetch failed'), json(503, { error: 'database_unavailable' }), json(201, contact)]);
    expect(await tenant.contacts.create({ displayName: 'x' })).toEqual({ id: 'c1' });
    expect(calls.map((c) => c.init.headers.authorization)).toEqual(['Bearer t0', 'Bearer t1', 'Bearer t2']);
    expect(new Set(calls.map((c) => c.init.headers['idempotency-key'])).size).toBe(1);
    expect(calls[0]!.init.redirect).toBe('error');
  });

  it('does not repeat a write that has no key, unless it was refused before any work', async () => {
    const lost = api([new TypeError('fetch failed')]);
    await expect(lost.tenant.invitations.create({ role: 'viewer' })).rejects.toThrow('fetch failed');
    expect(lost.calls).toHaveLength(1);
    const limited = api([json(429, { error: 'rate_limited' }), json(201, contact)]);
    await limited.tenant.invitations.create({ role: 'viewer' });
    expect(limited.calls).toHaveLength(2);
  });

  it('gives up after the last attempt, and at once when the wait is long or the error is final', async () => {
    const down = api([1, 2, 3].map(() => json(503, { error: 'try_again', message: 'm' })));
    await expect(down.tenant.contacts.get('x')).rejects.toMatchObject({ status: 503, code: 'try_again' });
    expect(down.calls).toHaveLength(3);
    const long = api([json(429, {}, { 'retry-after': '3600' })]);
    await expect(long.tenant.contacts.get('x')).rejects.toMatchObject({ status: 429, code: 'rate_limited' });
    const final = api([json(404, { error: 'not_found' })]);
    await expect(final.tenant.contacts.get('x')).rejects.toMatchObject({ code: 'not_found' });
    expect(long.calls.length + final.calls.length).toBe(2);
  });

  it('escapes ids, and refuses to send a token without TLS', async () => {
    const { tenant, calls } = api([json(200, contact)]);
    await tenant.contacts.get('../../other?x=1');
    expect(calls[0]!.url).toBe(`https://api.example.test/v1/tenants/${TENANT}/contacts/..%2F..%2Fother%3Fx%3D1`);
    expect(() => new TenentisClient({ baseUrl: 'http://api.example.test', token: () => '' })).toThrow(/https/);
    expect(() => new TenentisClient({ baseUrl: 'http://127.0.0.1:3000', token: () => '' })).not.toThrow();
  });
});
