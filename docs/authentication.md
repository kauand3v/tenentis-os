# Authentication

The server authenticates callers with exactly one `PrincipalVerifier`, chosen by
`TENENTIS_AUTH`:

| `TENENTIS_AUTH` | Verifier | Use |
|---|---|---|
| unset or `static` | `StaticTokenVerifier`: opaque tokens from `TENENTIS_DEV_TOKENS` | development and tests; refused in production, which is also what an unset `NODE_ENV` means |
| `oidc` | `OidcTokenVerifier`: JWT access tokens of one OpenID Connect provider | real users |

In production the server starts only with `oidc`, an https issuer and an audience
([configuration.md](configuration.md#runtime-mode-and-production-requirements)).
There is no fallback between them. Setting a `TENENTIS_OIDC_*` variable without
`TENENTIS_AUTH=oidc` stops the server.

## How a login reaches the API

```mermaid
sequenceDiagram
  participant U as Client application
  participant P as OIDC provider
  participant T as Tenentis API
  U->>P: login (authorization code + PKCE)
  P-->>U: access token (JWT, aud = this API)
  U->>T: Authorization: Bearer <access token>
  T->>P: signing keys (cached 10 minutes)
  T->>T: verify token, then membership, then permission
  T-->>U: response
```

Tenentis verifies tokens; it does not perform the login. Redirects, PKCE, token
refresh, logout and browser sessions belong to the client application, using the
provider's own SDK or any OIDC client library.

## Configuration

| Variable | Required | Purpose |
|---|---|---|
| `TENENTIS_OIDC_ISSUER` | yes | exact `iss` value, as in the provider's discovery document (a trailing slash matters) |
| `TENENTIS_OIDC_AUDIENCE` | yes | the `aud` value that identifies this API |
| `TENENTIS_OIDC_JWKS_URI` | no | signing keys URL; when unset it is read at startup from `<issuer>/.well-known/openid-configuration` |
| `TENENTIS_OIDC_ALGORITHMS` | no | comma-separated allow-list, default `RS256,ES256`; asymmetric algorithms only |
| `TENENTIS_OIDC_TOKEN_TYPE` | no | required `typ` header, e.g. `at+jwt` |

At the provider:

1. Register this API (often called an "API" or "resource server") so that access
   tokens are **JWTs** whose `aud` is this API. Opaque access tokens are rejected.
2. Do not use a login client id as the audience. ID tokens carry the client id as
   `aud`, so that would make ID tokens valid API credentials.
3. If the provider sets `typ: at+jwt` (RFC 9068), set
   `TENENTIS_OIDC_TOKEN_TYPE=at+jwt` to reject every other token type.

URLs must use https. Plain http is accepted only for a loopback host outside
production, for local testing with `pnpm dev:serve`. Inside the compose `api`
container, loopback is the container itself, so an issuer on the host is not
reachable that way.

## Giving a user access to a tenant

A valid token proves who the caller is. It grants nothing by itself: a user with
no membership gets 403. Tenant, organization, role and scope claims in the token
are ignored. An operator links the provider's subject (`sub`) to a tenant with
`TenantProvisioning` and the admin URL (never in the API process):

```bash
set -a; . ./.env; set +a
export TENANT_ID=<tenant uuid> SUB=<the user's sub claim> TENENTIS_OIDC_ISSUER=<issuer>
node --input-type=module -e "
import { createPool, databaseUrlFromEnv, TenantProvisioning } from './src/index.ts';
const pool = createPool('admin', { connectionString: databaseUrlFromEnv('admin') });
const provisioning = new TenantProvisioning(pool, 'operator: your-name');
const subject = await provisioning.ensureSubject({ issuer: process.env.TENENTIS_OIDC_ISSUER, externalId: process.env.SUB });
await provisioning.grantMembership({ tenantId: process.env.TENANT_ID, subjectId: subject.id, role: 'member' });
await pool.end();
"
```

Identities are keyed by issuer and subject, never by email, which can change or
be reassigned. Users seeded under `https://dev.local` are different identities
from the same people at your provider.

## What is checked

- Signature, with a key published by the provider. Keys or key URLs inside the
  token (`jwk`, `jku`) are never used.
- `alg` against the allow-list. `none` and HMAC algorithms cannot be configured.
- `iss` exactly, `aud` contains this API, `exp` present and not passed, `nbf` if
  present. Clock tolerance is 30 seconds.
- `sub` is a non-empty string of at most 512 characters; the token is at most 8 KiB.

| Situation | Response |
|---|---|
| missing, malformed, expired or otherwise invalid token | 401 `unauthenticated` |
| valid token, no active membership or missing permission | 403 `forbidden` |
| signing keys are needed and cannot be fetched | 503 `identity_provider_unavailable`; the cause goes to `onError` |

## Operational behavior and limits

- **Key rotation** needs no restart. Keys are cached for 10 minutes; an unknown
  key id triggers a refetch at most every 30 seconds. A key withdrawn by the
  provider can stay accepted until the cache expires.
- **Provider outage.** Requests keep working while keys are cached, then get 503.
  Without `TENENTIS_OIDC_JWKS_URI` the server also needs the provider to start.
- **Revocation.** A token stays valid until `exp`; there is no introspection or
  back-channel logout. Revoking the membership or disabling the subject in
  Tenentis takes effect on the next request. Keep access tokens short-lived.
- One provider per process. No automatic user creation, no SCIM, no scopes.
- When several published keys match a token without a `kid`, it is rejected.

## Verification status

Tested locally against a loopback issuer with real keys
(`tests/unit/oidc-verifier.test.ts`, `tests/unit/verifier-from-env.test.ts`,
`tests/integration/oidc.test.ts`), and once by hand with an authorization code +
PKCE login at the independent `oidc-provider` 9.16.2 implementation. **Not
tested with any hosted provider** (Auth0, Entra ID, Keycloak, Okta, ...), because
none has been chosen; test yours before relying on it.

Decision record: [adr/005-oidc-verifier.md](adr/005-oidc-verifier.md).
