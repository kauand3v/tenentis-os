# HTTP API reference

The reference API (`src/http/server.ts`, started by `pnpm dev:serve` or the
compose `api` service) exists to exercise the tenant boundary end to end. It
uses development tokens by default and is not a production API.

## Conventions

- Base path `/v1/tenants/:tenantId/...`. The tenant id in the route is a
  selector only: access requires an active membership of the authenticated
  subject in an active tenant. Headers such as `X-Tenant-Id` are never read.
- Authentication: `Authorization: Bearer <token>`. By default
  tokens come from `TENENTIS_DEV_TOKENS`; with `TENENTIS_AUTH=oidc` they are access
  tokens of your identity provider (see `authentication.md`).
- Request bodies: `content-type: application/json`, a JSON object, at most
  64 KiB. Bodies are read only after authentication and authorization, and the
  request is authorized again once the body has arrived.
- Responses: JSON, `cache-control: no-store`, `x-content-type-options: nosniff`.
  Successful responses wrap results in `{"data": ...}`; `204` has no body.

## Errors

```json
{ "error": "validation_failed", "message": "validation failed: ...", "issues": ["..."] }
```

| Status | `error` | When |
|---|---|---|
| 400 | `bad_request` | malformed percent-encoding in the path |
| 400 | `invalid_tenant_context` | tenant context missing or malformed inside a transaction (defensive; not reachable through the routes) |
| 401 | `unauthenticated` | missing or invalid credentials |
| 403 | `forbidden` | tenant id not a UUID, no active membership, inactive tenant or subject, or missing permission (uniform message) |
| 404 | `not_found` | unknown route, or a record not visible in this tenant |
| 405 | `method_not_allowed` | known path, wrong method |
| 413 | `payload_too_large` | body over 64 KiB |
| 415 | `unsupported_media_type` | body without `application/json` |
| 422 | `validation_failed` | invalid input, including extension fields |
| 500 | `internal_error` | unexpected error; details go to the server log only |
| 503 | `identity_provider_unavailable` | the OIDC signing keys cannot be fetched |

## Endpoints

| Method | Path | Permission | Minimum role |
|---|---|---|---|
| GET | `/healthz` | none | none |
| GET | `/v1/tenants/:tenantId/contacts` | `contacts.read` | viewer |
| POST | `/v1/tenants/:tenantId/contacts` | `contacts.write` | member |
| GET | `/v1/tenants/:tenantId/contacts/:id` | `contacts.read` | viewer |
| PATCH | `/v1/tenants/:tenantId/contacts/:id` | `contacts.write` | member |
| DELETE | `/v1/tenants/:tenantId/contacts/:id` | `contacts.delete` | admin |
| POST | `/v1/tenants/:tenantId/contacts/:id/notes` | `contacts.write` | member |
| GET | `/v1/tenants/:tenantId/fields/:entityType` | `core.fields.read` | viewer |
| POST | `/v1/tenants/:tenantId/fields/:entityType` | `core.fields.manage` | admin |
| GET | `/v1/tenants/:tenantId/audit-events` | `core.audit.read` | admin |

### Contacts

- `GET .../contacts?limit=50` lists contacts. Filter by an extension field with
  `?field=<key>&value=<JSON scalar>`, for example `?field=tier&value="gold"`.
- `POST .../contacts` body: `{"displayName": string, "email"?: string, "customFields"?: object}`.
- `PATCH .../contacts/:id` accepts any of the same fields.
- `POST .../contacts/:id/notes` body: `{"body": string}`.

A contact id that belongs to another tenant returns `404`, the same as an id
that does not exist.

### Extension fields

`POST .../fields/contact` body:

```json
{ "key": "tier", "label": "Tier", "dataType": "enum", "required": false, "options": { "choices": ["gold", "silver"] } }
```

`dataType` is one of `text`, `number`, `boolean`, `date`, `enum`. Limits: 50
fields per entity type, text up to 2000 characters (`options.maxLength`), up to
100 enum choices, serialized custom fields up to 16 KiB. Only flat objects are
accepted; values are validated against the definitions on every write.

### Audit events

`GET .../audit-events` returns the tenant's append-only events (newest first).

## Example session

```bash
set -a; . ./.env; set +a
TOKEN_ALICE=$(echo "$TENENTIS_DEV_TOKENS" | cut -d, -f1 | cut -d: -f1)
ACME=<acme id printed by dev:seed>
BASE=http://127.0.0.1:3000/v1/tenants/$ACME

curl -s -X POST -H "authorization: Bearer $TOKEN_ALICE" -H 'content-type: application/json' \
  -d '{"key":"tier","label":"Tier","dataType":"enum","options":{"choices":["gold","silver"]}}' $BASE/fields/contact
curl -s -X POST -H "authorization: Bearer $TOKEN_ALICE" -H 'content-type: application/json' \
  -d '{"displayName":"Ada","customFields":{"tier":"gold"}}' $BASE/contacts
curl -s -H "authorization: Bearer $TOKEN_ALICE" "$BASE/contacts?field=tier&value=%22gold%22"
curl -s -H "authorization: Bearer $TOKEN_ALICE" $BASE/audit-events
```

In the dev seed, alice is the `owner` of acme and bob the `owner` of globex.

## Using the boundary from another framework

```ts
const ctx = await boundary.authorize({ headers: req.headers, requestedTenantId: req.params.tenantId }, permission);
const body = await readBody(req);                       // after authorization, outside the transaction
const fresh = await boundary.authorize({ headers: req.headers, requestedTenantId: req.params.tenantId }, permission);
const result = await boundary.execute(fresh, (scope) => handler(scope, body));   // never act on a pre-upload ctx
```
