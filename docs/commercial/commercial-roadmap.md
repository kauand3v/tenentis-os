# Commercial roadmap

Each phase starts only when the previous gate is met. Dates are relative.

## Phase 0: validate (weeks 1-4)

- 10 interviews with the ICP (`customer-interview-guide.md`), 3 scoping calls.
- Owner decisions: license, contract template, invoicing.
- Engineering: none required beyond rehearsing the demo. Optional: one public
  write-up of RLS/pooling pitfalls with the demo as proof.
- **Gate:** at least 3 interviews scoring 8+ and 1 paid Isolation Check.

## Phase 1: first pilots (weeks 4-12)

- Deliver 1-3 Isolation Checks / Pilots.
- Engineering (only what pilots demand): a generic "probe" that takes a list of
  tables and runs the cross-tenant checks against any PostgreSQL schema; one ORM
  context adapter matching the first customer (Prisma or Drizzle).
- **Gate:** 2 paid engagements, hours logged, at least 1 referenceable result.

## Phase 2: productize (after 2-3 pilots)

- Package the probe + docs as a source-licensed kit for agencies; maintenance
  retainer for pilot customers.
- Clean README, remove the empty scaffold files (separate reviewed commit),
  add lint/format to CI.
- OIDC/JWT `PrincipalVerifier` adapter only if a buyer is building on Tenentis.
- **Gate:** 1 license sold or 2 retainers.

## Narrower pivots if Phase 0 fails

1. **Supabase RLS checker for AI-built apps** (Lovable/Bolt/Base44 migrations):
   narrower audience with a public CVE behind it; same probes, Supabase-specific.
2. **Content + consulting only**: publish the harness as open source to build
   reputation, sell hourly reviews.
3. **Internal foundation only**: stop selling Tenentis; use it as InstallPass's
   tenant layer and sell InstallPass instead.

## Explicitly not building now

Admin UI or dashboard, cloud/hosted service, billing, background workers and
brokers, AI/RAG platform, Kubernetes/Terraform, CRM or other business modules,
OIDC (until a buyer needs it), multi-database/sharding, a public npm package.
