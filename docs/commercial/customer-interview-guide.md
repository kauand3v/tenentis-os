# Customer interview guide

Goal: find out whether this person has the problem now, has paid to solve
similar problems, and would pay for this one, **without pitching**. Talk about
their past and present, not about hypothetical futures. 30 minutes. Ask
permission to take notes. Never ask "would you use/buy this?" or "is this a
good idea?".

Roteiro em português abaixo de cada bloco onde a formulação muda.

## 0. Opening (2 min)

"I'm researching how small SaaS teams on Node and Postgres keep one customer's
data separate from another's. I'm not selling anything in this call. Can you
walk me through how it works in your product today?"

PT: "Estou pesquisando como times pequenos de SaaS com Node e Postgres mantêm os
dados de um cliente separados dos outros. Não estou vendendo nada nesta
conversa. Você pode me mostrar como isso funciona hoje no seu produto?"

## 1. Current architecture (6 min)

1. How many business customers share the same database today? How many will in 12 months?
2. Where does the "which customer is this" decision happen in a request? Show me one endpoint.
3. Do you use RLS? Which role does the app connect as? Who owns the tables?
4. Do you use a pooler (PgBouncer, RDS Proxy, Supabase pooler)? Which mode?
5. What else touches tenant data outside the API: jobs, reports, integrations, AI features, admin tools?

## 2. Problems, incidents and near misses (7 min)

6. Tell me about the last time a customer saw, or almost saw, data that wasn't theirs. What happened next?
   PT: "Me conta a última vez em que um cliente viu, ou quase viu, um dado que não era dele."
7. When was the last bug where a query was missing the tenant filter? How was it found?
8. What part of the code are you least confident about regarding isolation? Why?
9. Has a customer, investor or partner asked you to prove isolation? What did you send them?

## 3. Current solution and maintenance burden (5 min)

10. How do you check isolation today: code review, tests, nothing? Show me a test if one exists.
11. How much time did isolation-related work take in the last quarter? Who did it?
12. What happens when a new developer adds a table or endpoint?

## 4. Triggers, migration barriers and procurement (6 min)

13. Is there a date coming up where this matters: launch, big customer, questionnaire, LGPD/DPA review, funding?
14. What would stop you from changing roles or adding RLS: risk, time, ORM, Supabase setup, fear of breaking prod?
15. Last time you paid for something security-related (pentest, review, tool, consultant): what was it, how much, who approved, how long from first call to payment?
    PT: "Da última vez que vocês pagaram por algo de segurança (pentest, revisão, ferramenta, consultoria): o que foi, quanto custou, quem aprovou e quanto tempo levou do primeiro contato ao pagamento?"
16. Who else would need to agree to bring in someone external to touch the database layer?

## 5. Budget and what would justify buying (4 min)

17. If this were solved, what would be different for you? What is it worth to the business, for example the deal it unblocks?
18. What would make you pay someone instead of doing it internally?
19. What proof would you need before letting an outsider change your roles and policies: a demo on synthetic data, references, a test suite you can run yourself, a staging-only engagement?

## 6. Close (no pitch unless asked)

- "Can I show you a 5-minute demo of how we test this on synthetic data, and you tell me what's missing for your case?" (only if they showed real pain)
- "Who else do you know who deals with this?"
- If strong signal: "Would it make sense to look at your staging schema together next week?" A concrete next step on their calendar is the only real buying signal.

## Scoring after each call (fill within 1 hour)

| Signal | 0 | 1 | 2 |
|---|---|---|---|
| Pain now | none | vague | concrete incident/near miss or trigger with a date |
| Fit | no PG / DB-per-tenant | PG, unclear | Node/TS + shared PG |
| Authority | influencer | recommends | decides |
| Money | no past spend | past spend unrelated | paid for similar work, can name amount |
| Next step | none | "send me something" | meeting/scoping on calendar |

8+ = pilot candidate. 5-7 = nurture. Below 5 = thank and move on.
Record verbatim quotes; they become outreach language later. Do not record
customer data, credentials or screenshots of production systems.
