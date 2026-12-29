# Developer experience

## Start

```bash
pnpm install && pnpm env:init && docker compose --profile app up -d --build --wait
```

Details: [quickstart](../quickstart.md). `pnpm test` needs the disposable server from
`docker compose up -d`.

## Commands

| Command | Does |
|---|---|
| `pnpm db:bootstrap`, `pnpm db:migrate [--status \| --dry-run]`, `pnpm db:check` | Database |
| `pnpm dev:serve`, `pnpm worker` | API and job worker |
| `pnpm tenant <command>` | Tenants, members, erasure |
| `pnpm openapi` | Writes `docs/openapi.json` |
| `pnpm bench` | Measurements on a disposable server |
| `pnpm assurance <command>` | Isolation checks |

## Client

`src/client/index.ts` is typed and uses only `fetch` and Web Crypto.

```ts
const api = new TenentisClient({ baseUrl: 'https://api.example.com', token: () => getAccessToken() });
const contacts = api.tenant(tenantId).contacts;
await contacts.create({ displayName: 'Ada' });
for await (const c of contacts.all({ sort: '-created' })) console.log(c.display_name);
```

It repeats requests that are safe to repeat, honours `Retry-After`, refuses `http`
except on this machine, and never follows a redirect with the token. It is not
published as a package. Copy or import it from the repository.

## Your own module

`src/modules/contacts` is the complete example: module definition, repository, jobs,
migration `0003`. Routes are passed to the server:

```ts
const routes = [
  tenantRoute('POST', '/v1/tenants/:tenantId/invoices', P.write, async (scope, { body }) => ({
    status: 201, body: { data: await createInvoice(scope, asObject(body)) },
  }), { idempotent: true, docs: { summary: 'Create an invoice', successStatus: 201, response: null } }),
];
createTenentisServer({ boundary, routes });
```

`tenantRoute` refuses a path outside `/v1/tenants/:tenantId/`. For lists use
`readPage` and `parsePage`.

## In an existing server or framework

`createTenentisListener(options)` returns a plain Node.js `(req, res)` listener.
The contract tests run it inside a foreign `http.Server`. Frameworks that accept such a
listener can mount it; mount it before anything that reads the body. **No framework
is tested here**, and none is a dependency.

To write routes in the framework itself, use `TenantBoundary` directly
([example](../api.md#using-the-boundary-from-another-framework)). Rate limits,
idempotency and the request log belong to the bundled server, so they are then up to you.
