# Competitor and alternative analysis

Date: 2026-12-17. Prices are as shown on the cited pages on that date (see
`market-research.md` for URLs). "Overlap" means the buyer might pick it instead
of paying for the Tenentis offer; most are complements, not direct competitors.

| Alternative | What it solves | Overlap with Tenentis offer | Where it does not solve the problem | Price signal |
|---|---|---|---|---|
| DIY `WHERE tenant_id` in app code | Basic scoping | High (default choice; free) | One forgotten filter or new code path leaks (Asana MCP, Vanta) | Engineering time |
| DIY PostgreSQL RLS (tutorials, AWS guidance) | DB-enforced filtering | High | Owner/`BYPASSRLS` bypass, session `SET` with pools, missing `WITH CHECK`, single-column FKs, no proof | Free |
| Supabase RLS | RLS + auth integrated | High for Supabase users | Off unless enabled per table; `service_role` bypasses; default grants to `anon`; CVE-2025-48757 shows misconfiguration at scale | Supabase plans (not researched) |
| Drizzle / Prisma RLS helpers | Declare policies/roles in code | Medium | Do not set tenant context or verify isolation; transaction-local context left to the user | Free (OSS) |
| Nile | Tenant-aware managed Postgres | Medium for new builds | Requires adopting their database service; existing apps must migrate | Free, $15, $350/month, Enterprise |
| WorkOS / Clerk organizations | Who belongs to which org; SSO, SCIM | Low (complement) | Do not enforce row isolation in your DB | WorkOS SSO $125/connection/month; Clerk Enhanced orgs $100/month |
| SaaS starter kits (MakerKit, supastarter) | Full app template incl. teams/orgs | Medium for new builds only | Not adoptable into an existing codebase; isolation evidence not their focus | $226.85-$421.85 (MakerKit) and $299-$1,499 (supastarter), one-time |
| django-rls-tenants (Python) | RLS tenancy for Django | Low (other stack) | Python only; shows the same pooling pitfall is real | Free (OSS) |
| General pentest / code review freelancers | Find bugs, incl. IDOR | High for the "prove it" trigger | Point-in-time; usually no reusable test suite left in CI; not specialized in RLS/pooling | No reliable BR figures found |

## Positioning statement (hypothesis)

For a Node/TS + PostgreSQL B2B SaaS that must be sure, and show, that one
customer can never see another customer's data, the Tenentis Isolation Pilot
delivers a tested role and RLS model plus an adversarial cross-tenant test
suite that runs in their CI. Unlike a pentest it leaves a regression gate
behind; unlike a starter kit it fits their existing codebase; unlike an auth
platform it enforces isolation in the database.

## Honest weaknesses

- No customers, no case study, no external audit.
- One-person company: buyers may worry about continuity (mitigation: they keep
  the tests and docs; no runtime dependency on K3V).
- No production authentication adapter; no deployment story (irrelevant for the
  assessment offer, relevant for a foundation license).
- The repository is proprietary (All Rights Reserved); terms for selling source must be defined before a source sale.
- Free alternatives are "good enough" for teams without a trigger.
