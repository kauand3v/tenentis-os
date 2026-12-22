# Outreach drafts

Drafts only. Nothing has been sent. Replace every `<...>`; delete a draft
rather than send it if you can't fill the specific line truthfully. Keep them
short; never claim customers, audits or certifications that don't exist.

## 1. Warm contact (PT-BR)

> Oi <nome>, tudo bem? Estou estudando como times de SaaS B2B com Node e
> Postgres garantem que um cliente nunca veja dado de outro (RLS, pool de
> conexões, jobs, esse tipo de coisa). Lembrei de você por causa do <produto>.
> Topa uma conversa de 20 minutos na semana que vem para eu entender como
> vocês resolvem isso hoje? Não é venda, quero aprender com quem vive o problema.

## 1. Warm contact (EN)

> Hi <name>, hope you're well. I'm looking into how B2B SaaS teams on Node and
> Postgres make sure one customer can never see another's data (RLS, connection
> pools, background jobs). <Product> came to mind. Would you have 20 minutes next
> week to tell me how you handle it today? Not a sales call; I want to learn
> from people who deal with it.

## 2. Reply to a public request for a multi-tenant review (PT-BR, via the platform)

> Olá! Li que a prioridade da revisão é a segurança multi-tenant. É
> exatamente o que eu faço: verifico papéis do banco, cobertura de RLS,
> contexto do tenant com pool de conexões e caminhos que contornam o
> isolamento (jobs, integrações, IA), e deixo testes automatizados de
> acesso entre tenants rodando no CI de vocês.
> Proposta inicial: diagnóstico de 2 a 3 dias em ambiente de staging, com
> relatório por severidade e correção sugerida para cada achado. Posso mostrar
> em 5 minutos um teste desses rodando em dados sintéticos antes de vocês
> decidirem. Preço e prazo na proposta anexa.

## 2. Reply to a public request (EN)

> Hi! I saw multi-tenant security is the top priority for this review. That's
> my focus: database roles, RLS coverage, tenant context under connection
> pooling, and code paths that bypass isolation (jobs, integrations, AI
> features). I leave automated cross-tenant tests running in your CI.
> Starting point: a 2-3 day assessment on staging with a findings report by
> severity and a fix for each. Happy to show a 5-minute run of these tests on
> synthetic data before you decide. Price and timeline in the attached proposal.

## 3. Follow-up with a useful artifact (PT-BR)

> Oi <nome>, só para fechar o loop: escrevi um resumo de <N> formas comuns de o
> RLS falhar em produção (dono da tabela, SET de sessão no pool, FK sem
> tenant_id), com os testes que pegam cada uma: <link>. Se fizer sentido
> conversar, estou por aqui. Se não, sem problema.

## 3. Follow-up (EN)

> Hi <name>, closing the loop: I wrote up <N> common ways RLS fails in
> production (table owner, session SET in the pool, FKs without tenant_id), with
> the tests that catch each one: <link>. Happy to talk if useful; no worries if not.

## 4. Agency (PT-BR)

> Oi <nome>, vi que a <agência> entrega SaaS multi-tenant para clientes
> (<exemplo público>). Eu faço um diagnóstico de isolamento entre tenants em
> Postgres e deixo testes automatizados no CI. Pode funcionar como serviço
> terceirizado de vocês antes de uma entrega. Topa 20 minutos para eu entender
> como vocês tratam isso hoje?

## 5. After an interview with a strong signal (PT-BR)

> Obrigado pela conversa, <nome>. Pelo que entendi, o ponto crítico é <frase
> dele/dela>, antes de <evento/data>. Proposta de próximo passo: uma sessão de
> 1 hora olhando o schema de staging (sem dados reais) para eu dizer se cabe no
> diagnóstico de 2 a 3 dias ou no piloto de 2 semanas. Funciona <dia/hora>?
