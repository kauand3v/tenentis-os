# ADR 005: OIDC access token verification with jose

Status: accepted

## Context

The only `PrincipalVerifier` was the development token verifier, which blocks
any use with real users. No identity provider has been chosen.

## Decision

- Add `OidcTokenVerifier` behind the existing `PrincipalVerifier`. The
  authorizer, tenant context and RLS layers do not change.
- The API is an OAuth resource server: it verifies JWT access tokens and does
  not run the login flow or hold sessions. This works with any standards-based
  provider and any kind of client, and adds no secret to the API process.
- Add one runtime dependency, `jose` 6.3.1 (MIT, no transitive dependencies).
  Hand-written signature and claim checks are a known source of vulnerabilities;
  `node:crypto` alone has no JWKS caching, key selection or claim validation.
- The principal is `iss` + `sub`. Tenant, role and scope claims are ignored:
  membership in the database stays the only source of tenant access.
- One explicit mode per process (`TENENTIS_AUTH`), with no fallback.
- Failure to read signing keys is 503, not 401, so an outage is visible and
  clients do not discard good tokens.

## Alternatives not adopted

| Alternative | Reason |
|---|---|
| Server-side login with session cookies | needs a frontend, session storage and CSRF protection; nothing consumes it yet |
| Token introspection (RFC 7662) | a provider call per request; can be another adapter if immediate token revocation is needed |
| A provider SDK | ties the core to one vendor |
| Tenant or role from token claims | a second source of truth for authorization, outside the audited memberships |
