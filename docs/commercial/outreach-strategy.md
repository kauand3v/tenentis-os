# Outreach strategy

Date: 2026-12-17. Nothing here has been sent. No contact has been made. The
owner decides who to contact and sends every message personally.

## Goal for the first 30 days

10 conversations with the selected segment, 3 scoping calls, 1 paid Isolation
Check or Pilot. Measure conversations, not messages sent.

## Channels, in order of expected signal

1. **Warm network (first).** People the owner already knows who run or work at
   B2B SaaS companies on Node/PG in Brazil: ex-colleagues, classmates,
   meetup contacts. Ask for a 20-minute conversation, not a sale.
2. **Public requests for help.** Marketplaces (Workana, 99Freelas) regularly
   carry company-level posts asking for multi-tenant backend work or external
   reviews (examples dated 2025-10 to 2026-05 in `market-research.md`). Reply
   through the platform's own proposal mechanism, following its rules, with a
   scoped Isolation Check proposal. These are buyers who already decided to
   pay someone.
3. **Communities where the problem is discussed.** Supabase, Node.js and
   PostgreSQL communities in Portuguese (Discord/Telegram groups, TabNews,
   dev.to PT). Contribute a useful write-up first (e.g. "5 ways RLS fails
   with a connection pool, with tests"), then invite DMs. No cold mass
   messages, no scraped lists.
4. **Content with proof.** One public post or short video running
   `pnpm demo:isolation`, showing the negative control (RLS disabled -> FAILs).
   The demo is the credibility asset.
5. **Agencies (secondary).** Small software houses that build SaaS for clients:
   offer to run the check on one of their client projects as a paid
   subcontract.

## Prospect qualification (company-level, public information only)

Look for, in public pages: B2B product with team/organization features;
Node/TypeScript and PostgreSQL/Supabase in job posts or engineering blog;
"enterprise", "SSO", "LGPD", "segurança" pages; recent launch or funding;
2-15 engineers. Record the company, the public URL that shows the fit, and the
reason. Do **not** collect personal emails or phone numbers from scraping; use
the company's public contact channel, LinkedIn InMail you write yourself, or a
warm introduction.

## Public demand signals (company-level, from marketplaces)

| Date posted | What the company asked for | Why it fits | Source |
|---|---|---|---|
| 2026-03-16 | External review of a pre-launch Node/React/TS UCaaS/CCaaS SaaS, multi-tenant security first | Exact offer match (assessment) | Workana [S12] |
| 2025-11-21 | Senior backend for B2B supply-chain SaaS (Lovable frontend), total isolation via RLS | Supabase/RLS hardening | Workana [S13] |
| 2026-05-18 | Senior backend for omnichannel SaaS, complete client isolation on shared DB | Design + tests | Workana [S11] |

These posts may be closed or filled. They are evidence that the persona
exists and how they describe the need, not leads to pester. Reply only to
open posts, through the platform.

## Sequence for a warm or community contact

1. Message 1: short, about them, asks for a conversation (drafts in `outreach-drafts.md`).
2. If no reply in 5 business days: one follow-up adding a useful artifact (the write-up or demo link).
3. Stop after that. No third message.

## Weekly rhythm (about 4 hours/week, compatible with other projects)

- 1 h: identify 10 qualified companies or people; note public fit reason.
- 1 h: send 5-8 personal messages; 1 community contribution.
- 2 h: interviews (2 x 30 min) and same-day scoring.

## Stop/continue rule

After 10 real conversations: if fewer than 3 score 8+ on the interview
scorecard, stop selling the pilot and run the narrower pivots in
`commercial-roadmap.md`.
