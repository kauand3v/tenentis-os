# Ideal customer profile

Date: 2026-12-17. Scores are judgments (1 = poor, 5 = strong) from the evidence
in `market-research.md`; they are hypotheses to be tested in interviews.

## Segments compared

| Segment | Frequency | Severity | Tech fit (Node/TS + PG) | Authority | Budget | Adoption difficulty (5 = easy) | Sales cycle (5 = short) | Integration effort (5 = low) | Needs |
|---|---|---|---|---|---|---|---|---|---|
| A. Founder building a new B2B SaaS | 3 | 2 (no customers yet) | 4 | 5 | 1 | 3 | 5 | 4 | Product (template) |
| B. Small SaaS team (2-15 eng) with paying business customers on a shared PG database | 4 | 4 | 4 | 5 (CTO/founder) | 3 | 3 | 4 | 2 | Pilot first, product later |
| C. Software agencies building multi-tenant apps for clients | 4 | 3 (risk sits with their client) | 3 (mixed stacks) | 3 | 3 | 3 | 3 | 3 | Product + reuse license |
| D. Startups migrating single-tenant to multi-tenant | 2 | 4 | 3 | 4 | 3 | 2 | 3 | 1 | Pilot (large custom work) |
| E. Existing Node/PG systems (any size) | 3 | 3 | 5 | 3 | 3 | 2 | 2 | 2 | Pilot |
| F. Engineering leads responsible for tenant security (mid-size) | 3 | 4 | 3 | 2 (must escalate) | 4 | 2 | 1 | 2 | Assessment + evidence |
| G. Teams that must prove isolation to a customer (questionnaire, DPA, LGPD, pen test) | 2 (event-driven) | 5 at the moment it happens | 3 | 4 | 4 | 4 | 4 | 3 | Evidence pack |

Reading the table: segment A has authority but no budget and low pain until
they have customers. D and E imply large custom engagements (the owner wants to
avoid endless custom work). F has budget but long cycles. C is attractive later
for licensing but the risk and budget belong to the agency's client.

## Selected primary segment

**Brazilian B2B SaaS companies with 2 to 15 engineers, running Node.js/TypeScript
on a shared PostgreSQL database (self-managed, RDS, Neon or Supabase), that
already have paying business customers or are about to sign one, and face a
trigger: a customer security questionnaire or DPA/LGPD review, a launch from a
prototype or AI app builder to production, a new data path (integration, AI
agent/MCP, reporting, background jobs), or a near miss.**
Buyer: founder or CTO. User: the backend lead.

This is the intersection of segments B and G.

### Why this segment for the first paid engagement

1. **Evidence of active need in public**: the Workana posts in
   `market-research.md` (2025-10 to 2026-05) are written by this persona and
   ask for exactly multi-tenant isolation design or external review.
2. **The founder decides alone**: no procurement, short cycle, BRL invoice.
3. **Trigger-driven pain**: the questionnaire or launch date creates a
   deadline, which makes a fixed-scope engagement easy to justify.
4. **Stack match**: Tenentis is Node/TS + PostgreSQL 16; its harness can be
   pointed at their database with modest adaptation.
5. **Low custom-work risk if scoped to assessment + tests + a bounded
   hardening slice**, rather than rebuilding their app.
6. **Language and network**: the owner can sell and deliver in Portuguese; the
   same offer translates to USD later.

### Disqualifiers

- Database-per-tenant or schema-per-tenant already in place and working (the
  problem is different).
- No PostgreSQL (MySQL, MongoDB, Firebase): Tenentis evidence does not apply.
- No paying business customers and no date: low pain; offer the free demo, not a pilot.
- Wants a full rebuild or ongoing feature development (that is a dev contract,
  not this offer).
- Regulated workloads needing certification claims (Tenentis is not audited or certified).

### Signals to look for

"multi-tenant", "isolamento entre empresas/clientes", "RLS", "Supabase em
produção", "migrar do Lovable/Bubble/Base44", "questionário de segurança",
"LGPD", "auditoria de backend", "revisão externa de código", a public status or
changelog mentioning SSO or enterprise plans.

## Secondary segment (later)

Software agencies (C) that build several multi-tenant client apps per year:
the buyer for a reusable source license once the assessment harness is
productized. Do not pursue before 2-3 completed pilots.
