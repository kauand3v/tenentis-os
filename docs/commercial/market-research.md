# Market research

Research performed: 2026-12-17. Sources are listed at the end with their
publication or update dates where the page gave one. Labels used throughout:
**Fact** (stated by a cited source or observed in the repository),
**Hypothesis** (plausible, needs validation), **Assumption** (taken as given
to make progress), **Recommendation**.

No market size, sales figure or demand number below is invented. Where there is
no evidence, this document says so.

## 1. What exact problem does Tenentis solve?

**Fact (repository).** Tenentis enforces that a request can only read or change
rows of a tenant in which its verified subject holds an active membership, and
it adds the database as a second enforcement layer: least-privilege roles,
`ENABLE` + `FORCE` RLS, transaction-local context, pooled-connection leak
detection, composite foreign keys, and append-only audit. It also proves those
properties with tests against real PostgreSQL (`pnpm test:tenant`, now also
`pnpm demo:isolation`).

Stated as a customer problem: *"One missing `WHERE tenant_id = ...` in a new
endpoint, a new integration, or a misconfigured RLS policy exposes one business
customer's data to another, and we have no way to prove to ourselves or to our
customers that it can't happen."*

## 2. Who experiences this problem frequently?

**Fact.** Cross-tenant exposures happen at well-funded companies through
ordinary code paths:

- Asana's MCP server (launched 2025-05-01) resolved records by id without
  rechecking tenant ownership; about 1,000 customers were notified; the server
  was offline 2025-06-05 to 2025-06-17. Root cause per the source: a separate
  code path that skipped the tenant check enforced by the main APIs. [S6]
- Vanta disclosed that a product code change exposed data of fewer than 4% of
  its customers to other customers (identified 2025-05-26, remediated by
  2025-06-04). [S5]
- CVE-2025-48757: Lovable-generated Supabase apps shipped with missing or
  insufficient RLS; a researcher found 303 exposed endpoints across 170+
  projects (reported 2025-03-21, published 2025-05-29). [S3][S4]

**Fact.** Brazilian freelance marketplaces show small companies explicitly
asking for multi-tenant isolation work and reviews (company-level public posts,
no budgets shown):

- 2026-03-16: external code review of a pre-launch Node/React/TypeScript
  UCaaS/CCaaS SaaS, "multi-tenant security" listed as the top priority. [S12]
- 2025-11-21: senior backend for a B2B supply-chain SaaS whose frontend was
  built in Lovable, requiring "total isolation" between client companies via
  RLS. [S13]
- 2026-05-18: senior backend for an omnichannel SaaS requiring complete client
  isolation on a shared database (RLS or schemas). [S11]
- 2025-10-08: move a Base44 prototype to a standalone subscription SaaS with
  isolated accounts. [S14]
- A NestJS multi-tenant "security and scalability" audit listing also exists
  (search result only; the page could not be retrieved). [S15]

**Hypothesis.** The problem is *frequent* for teams that (a) started on a
prototype or AI app builder and now have paying business customers, or (b) add
new data paths (integrations, AI agents/MCP, background jobs, reporting)
without a central tenant boundary. Evidence is qualitative: individual public
posts and incidents, not a survey.

## 3. Who has authority and budget?

**Hypothesis.** In companies with 2 to 15 engineers, the founder/CTO decides and
pays from the engineering or "launch readiness" budget. The trigger is a
concrete event: first enterprise/regulated customer, a security questionnaire,
an LGPD/DPA review, an incident or near miss, or a launch date. The Workana
posts above are written by exactly this persona. Larger companies have
security teams and longer procurement; they are not the first buyer.

No evidence was found of budget size. Pricing in `pricing-hypotheses.md` is
labeled as assumption.

## 4. Consequences of getting tenant isolation wrong

**Fact.** Customer notification of hundreds to ~1,000 organizations, taking a
product offline for days, public CVEs and press coverage [S3]–[S6]. Exposed
data in the Lovable case included emails, phone numbers, payment status and
API keys [S4]. **Hypothesis.** For a small B2B SaaS, one incident with a
flagship customer can end the relationship; under LGPD it can be a reportable
incident. (Legal consequences not researched in depth; do not claim specifics.)

## 5. What do developers use instead?

**Fact.**
- Application-level `WHERE tenant_id` filters (most common pattern in
  tutorials; the failure mode in the Asana and Vanta incidents [S5][S6]).
- Supabase RLS with `auth.uid()`/JWT claims. RLS must be enabled per table;
  `service_role` has `BYPASSRLS`; new `public` tables get grants to `anon`,
  `authenticated` and `service_role` that policies do not remove. [S8]
- ORM support: Drizzle can declare policies and roles (`pgPolicy`, `pgRole`,
  `withRLS`) but does not set tenant context itself; its docs show a
  third-party transaction-local wrapper. [S9] Prisma RLS via community
  extensions and guides. [S10]
- Managed multi-tenant Postgres: Nile (tenant-aware Postgres, plans Free, $15,
  $350/month, Enterprise). [S2]
- Auth/organization platforms: WorkOS (AuthKit free to 1M MAU, SSO $125 per
  connection per month for the first 15) [S16]; Clerk (Organizations add-on
  free to 100 monthly retained orgs; Enhanced $100/month; extra SSO connections
  $75/month) [S17]. These model *who belongs to which organization*; they do not
  enforce row isolation in your database.
- SaaS starter kits: MakerKit (Supabase kit uses RLS with `account_id`;
  $226.85 to $421.85 one-time on the page at retrieval), supastarter ($299 to
  $1,499 one-time). [S18] Django has a dedicated RLS library that documents the
  PgBouncer transaction-pooling leak and offers a transaction-local mode. [S19]
- Guidance: AWS Prescriptive Guidance recommends RLS with a runtime tenant
  variable for the pooled model [S7]; recent articles list the same pitfalls
  Tenentis already handles (owner bypass, session `SET` in pools, missing
  `WITH CHECK`). [S20]

## 6. Why would they choose Tenentis?

**Hypothesis.** Not as a framework to rebuild on: existing teams will not
replace their stack. They would pay for **the outcome Tenentis already
demonstrates**: a reviewed role model, RLS and context handling that survive
pooling, and an adversarial test suite that produces evidence they can rerun in
CI and show to a customer. Tenentis is the reusable reference and harness
behind that service, and later a source-licensed foundation for new builds.

## 7. Genuinely differentiated capabilities (relative to the alternatives above)

**Fact (repository) / Hypothesis (that buyers value it):**
1. A separate SELECT-only authorization role, so membership checks cannot be
   done with the runtime role by mistake.
2. Pooled-connection leak *detection and destruction*, not only `SET LOCAL`.
3. Unforgeable in-process context objects: a raw tenant id cannot become a
   database context without passing the authorizer.
4. Composite foreign keys enforced as a rule (FK checks bypass RLS).
5. Append-only audit enforced by triggers, written in the same transaction.
6. Executable, buyer-readable evidence (`pnpm demo:isolation`, 13 properties)
   plus a 169-test gate on real PostgreSQL 16 with the real roles.

## 8. Table stakes (not differentiators)

RLS policies themselves, `tenant_id` columns, organizations/memberships/roles,
parameterized SQL, JSONB custom fields, a module registry, a REST example.
Every starter kit and Supabase tutorial claims some version of these.

## 9. Is the problem painful enough to pay for?

**Assessment: plausible for a narrow, event-triggered service; unproven for a
self-serve developer product.** The incidents show the cost of failure is high,
and public Brazilian posts show small companies seeking exactly this help. But
no source shows anyone paying for a *tenant isolation library*; the paid
products in adjacent space sell auth (WorkOS, Clerk), managed databases (Nile)
or whole starter kits (MakerKit, supastarter). Open-source and free
alternatives cover the basics.

## 10. Evidence quality

Strong: incidents and their root causes [S3]–[S6]; competitor pricing pages
[S2][S16][S17][S18]. Medium: Workana posts show need but not willingness to pay
or budget [S11]–[S14]. Missing: any direct conversation with a buyer, any
budget data, any Brazilian security-review price data (two pricing pages
retrieved returned no figures or failed to load [S21]). **The next evidence must
come from interviews, not more desk research.**

## Sources (retrieved 2026-12-17 unless noted)

- [S1] Repository `kauand3v/tenentis-os`, main at `721c35b`, inspected and tested locally on 2026-12-17
- [S2] Nile pricing, https://thenile.dev/pricing (no page date; footer 2026)
- [S3] NVD, CVE-2025-48757, https://nvd.nist.gov/vuln/detail/CVE-2025-48757 (page content not retrievable by the tool; details from S4 and the CVE trackers listed in search)
- [S4] Superblocks, "Lovable Vulnerability Explained", https://www.superblocks.com/blog/lovable-rls-breach (2025-09-03)
- [S5] ComplyDog, "Vanta Data Leak", https://complydog.com/blog/vanta-data-leak (2025; root-cause details there are the author's inference)
- [S6] Safeguard, "Asana MCP Cross-Tenant Data Exposure", https://safeguard.sh/resources/blog/asana-mcp-cross-tenant-data-leak-2025 (2025; secondary source)
- [S7] AWS Prescriptive Guidance, RLS recommendations, https://docs.aws.amazon.com/prescriptive-guidance/latest/saas-multitenant-managed-postgresql/rls.html (undated)
- [S8] Supabase docs, Row Level Security, https://supabase.com/docs/guides/database/row-level-security (undated)
- [S9] Drizzle docs, RLS, https://orm.drizzle.team/docs/rls (undated)
- [S10] Atlas guide, Prisma RLS, https://atlasgo.io/guides/orms/prisma/row-level-security; prisma-rls README, https://unpkg.com/prisma-rls@0.5.6/README.md (search results; not read in full)
- [S11] Workana, omnichannel multi-tenant SaaS backend, https://www.workana.com/pt/job/desenvolvedor-back-end-senior-para-plataforma-saas-omnichannel-multi-tenant (posted 2026-05-18)
- [S12] Workana, external code review UCaaS/CCaaS SaaS, https://www.workana.com/job/revisao-externa-de-codigo-para-plataforma-saas-ucaas-ccaas-node-js-react-typescript (posted 2026-03-16)
- [S13] Workana, B2B supply-chain SaaS with Supabase/PostgreSQL, https://www.workana.com/job/dev-backend-senior-para-plataforma-saas-b2b-de-cadeia-de-suprimentos-com-supabase-e-postgresql (posted 2025-11-21)
- [S14] Workana, Base44 app to standalone SaaS, https://www.workana.com/job/transformar-app-criado-na-base44-em-saas-independente (posted 2025-10-08)
- [S15] Workana, NestJS multi-tenant audit, https://www.workana.com/pt/job/auditoria-tecnica-senior-de-backend-nestjs-para-saas-multi-tenant-seguranca-e-escalabilidade (search result only)
- [S16] WorkOS pricing, https://workos.com/pricing (no page date)
- [S17] Clerk pricing, https://clerk.com/pricing (no page date)
- [S18] MakerKit vs supastarter, https://makerkit.dev/makerkit-vs-supastarter (2026; published by MakerKit, may be biased; supastarter prices checked by MakerKit in 2026-09)
- [S19] django-rls-tenants, connection pooling guide, https://dvoraj75.github.io/django-rls-tenants/guides/connection-pooling (undated)
- [S20] Encore, "Postgres RLS for multi-tenant", https://encore.dev/articles/postgres-row-level-security-multi-tenant (2026-11-18, updated 2026-12-12)
- [S21] Startup Defense, "Quanto custa um pentest", https://www.startupdefense.io/pt-br/blog/quanto-custa-um-pentest (2026-07-16; gives no price figures)
