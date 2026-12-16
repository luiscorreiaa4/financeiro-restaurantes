# F10c — Código de indicação e aviso de 80% da cota Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Painel interno de operação (RF38) com acesso da equipe por senha + TOTP, leitura de contas, custo de IA e saúde do processamento, alertas de custo, ações de suporte registradas, acesso de suporte autorizado pelo dono, código de indicação e aviso de 80% da cota.

**Architecture:** Papel Postgres novo `app_internal` com GRANT por coluna e RLS (o banco recusa conteúdo); rotas `/api/internal/*` atrás de `requireInternalStaff` (lista em env + `sessions.second_factor_at` < 12 h); regras puras em `packages/core/src/internal`; telas em `apps/web/app/(internal)/interno`. Alerta de custo nasce no worker depois de `markProcessed`.

**Tech Stack:** TypeScript strict, Fastify + Zod, Drizzle + drizzle-kit, Postgres 16 com RLS, Better Auth 1.7.18 (plugin `twoFactor`, já instalado), pg-boss, Next.js App Router, TanStack Query, Vitest, Testcontainers, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-16-f10-painel-interno-design.md` (decisões C1 a C25).

## Global Constraints

- Equipe: "senha forte e segundo fator obrigatório, a partir de lista de e-mails autorizados" (RF38.Obs1). Lista em `INTERNAL_STAFF_EMAILS` (C1). Sessão interna: `second_factor_at` há menos de **12 h** (C6).
- "A equipe vê apenas metadados das mensagens (horário, tipo, situação, erro), nunca o texto, a transcrição, o áudio ou a imagem" (RF38.R2).
- "Toda ação do painel interno é registrada (quem, quando, o quê, em qual empresa)" (RF38.Obs2) → `internal_audit` (C9).
- Acesso ao conteúdo: autorização do dono por **24 horas** (RF38.R3), revogável, motivo obrigatório, sem categoria sensível, trilha visível ao dono (C14, C15).
- Alerta de custo: "O cliente não é bloqueado automaticamente por custo" (RF21.R4). Padrões **US$ 5/mês** e **US$ 0,015/mensagem**, mínimo de **30** mensagens para o alerta por mensagem, `[PROVISÓRIO – P20]` (C4, C5).
- "O custo total de IA da empresa é a soma dos registros individuais" (RNF08.CA01). Custo em micro-dólar inteiro (`cost_usd_micros`); nunca `float`.
- Cota de consultas: padrão `WHATSAPP_QUERIES_PER_MONTH = 300` (`packages/core/src/media/limits.ts:49`); aviso ao dono "ao atingir 80%" (RF21.R3); "o Dono vê apenas a cota de consultas" (RF21.Obs1).
- Código de indicação: "Código inexistente é recusado com mensagem, sem bloquear o cadastro se o campo for apagado" (RF01.R14).
- Troca de e-mail do dono: código de 6 dígitos ao e-mail novo, 15 min, 3 tentativas; sessões do usuário caem; aviso aos dois endereços (RF03.Obs2, Obs3; C12, C19).
- Mês de negócio em `America/Sao_Paulo`. Textos ao usuário em pt-BR; identificadores em inglês. Sem dependência nova.

## Review Focus

1. Usuário da lista que entrou por **código no e-mail** chama `/api/internal/*` → 403 `internal_second_factor_required` (teste na Task A7).
2. Empresa **sem mensagem** no mês → custo 0, `averageCostPerMessage` `null` (tela "—"), nenhum alerta, sem divisão por zero (Task A2).
3. Autorização do suporte **expira** entre duas páginas da lista → segunda página 403 e, direto no banco, `app_internal` lê 0 linhas (Task B7 e B1).
4. Código de indicação com espaço e minúsculas (`" contabilx "`) é aceito como `CONTABILX`; código **inativo** → 422 igual ao inexistente (Task C2).
5. Alerta do mesmo tipo no **mesmo mês** disparado por dois processamentos concorrentes → uma linha e um e-mail só (Task A8, `Promise.all` de dois ganchos).

## Desvios do desenho aprovado

Nenhum.

## Classes (fonte: `.claude/skills/executar-plano/classes-e-modelos.md`; toda CRÍTICA tem revisor Opus)

| Subetapa | HAIKU | NATIVA | CRÍTICA |
|---|---|---|---|
| F10a | 0 | 4 (A1, A12, A13, A14) | 10 (A2 a A11) |
| F10b | 0 | 4 (B8 a B11) | 7 (B1 a B7) |
| F10c | 0 | 3 (C4 a C6) | 3 (C1 a C3) |
| **Total** | **0** | **11** | **20** |

Nenhuma tarefa é HAIKU: quase todas tocam permissão, RLS ou autenticação, e as de tela dependem de regra de papel.

---


Depende da F10a (B não é pré-requisito, mas a cota efetiva da B3 é usada se já existir; sem ela, padrão).

### Task C1: Migration 0035 (códigos de indicação) — CRÍTICA

**Files:** Create `packages/db/schema/referral.ts` (`referralCodes`); Modify `packages/db/schema/tenant-base.ts:78-127` (`referralCodeId`); Create `packages/db/migrations/0035_f10_referral.sql`; Modify `fixtures.ts`, `schema.test.ts` (38 → 39, ou 34 → 35 se a F10b não estiver feita: conferir); Test `packages/db/src/referral.int.test.ts`.

`referral_codes` (`id`, `code` único, `partner_name`, `partner_kind` `accountant|other`, `active`, `created_at`, `created_by`): RLS forçada; `app_auth` SELECT(`id`, `code`, `active`) com `USING (true)`; `app_internal` SELECT/INSERT/UPDATE(`partner_name`, `active`). `tenants.referral_code_id` FK nula; `app_auth` INSERT já cobre (conferir a lista de colunas do INSERT na 0014); `app_internal` SELECT da coluna.

- [ ] **Step 1:** Testes: `app_auth` lê o código e não altera; `app` (tenant) não lê `referral_codes`; código duplicado → violação única. **Step 2:** FAIL. **Step 3:** Implementar. **Step 4:** `pnpm --filter @app/db exec vitest run referral` e `test:int` → PASS.
- [ ] **Step 5:** Pendência: `pnpm db:migrate` (0035). Sugerir commit `feat(db): códigos de indicação`.

### Task C2: Código no cadastro e cadastro de códigos no `/interno` — CRÍTICA

**Files:** Modify `packages/core/src/signup/signup-rules.ts` (`normalizeReferralCode(raw: string): string | null` — trim, maiúsculas, vazio → null, só `[A-Z0-9-]{3,32}`), o contrato do cadastro, `apps/api/src/http/signup/signup-routes.ts:96-124`, o caminho de `deps.createAccount`, `internal-routes.ts` (`GET/POST /api/internal/referral-codes`, `PATCH /api/internal/referral-codes/:id`, `accounts?referralCodeId=`); Tests `signup-rules.test.ts`, `signup-routes.int.test.ts` (casos novos), `referral-codes.int.test.ts`.

- [ ] **Step 1:** Testes: `" contabilx "` → `CONTABILX` e cadastro grava `referral_code_id` (Review Focus 4); inexistente → 422 `referral_code_not_found` sem criar nada; inativo → mesmo 422; campo ausente ou vazio → cadastro normal; "Criar outra empresa" ignora o campo (C16); internas gravam `internal_audit`; lista mostra contas vindas por código (contagem do servidor).
- [ ] **Step 2:** FAIL. **Step 3:** Implementar. **Step 4:** Rodar os arquivos → PASS. **Step 5:** Sugerir commit `feat: código de indicação no cadastro`.

### Task C3: Cota de consultas para o dono — CRÍTICA

**Files:** Create `packages/core/src/usage/query-quota.ts` (`queryQuotaStatus(used: number, quota: number): { used; quota; ratioPermille: number; warn: boolean }`, `warn` = `used * 1000 >= quota * 800`), `packages/core/src/contracts/usage.ts`, `apps/api/src/http/usage/usage-routes.ts` (`GET /api/usage/queries`, guarda `usage:view`); Tests ao lado.

- [ ] **Step 1:** Testes: 239/300 → `warn` false; 240/300 → true; 300/300 → `ratioPermille` 1000; só dono 200 (matriz); cota efetiva da sobreposição quando existir; mês de São Paulo.
- [ ] **Step 2:** FAIL. **Step 3:** Implementar. **Step 4:** Rodar → PASS. **Step 5:** Sugerir commit `feat: cota de consultas visível ao dono`.

### Task C4: Telas: campo no cadastro, códigos no `/interno` e faixa no dashboard — NATIVA

**Files:** Modify `apps/web/features/signup/signup-flow.tsx` (campo opcional "Código de indicação"; 422 mostra "Código não encontrado. Confira ou apague o campo para continuar."), `apps/web/features/dashboard/dashboard-screen.tsx:29-54` (faixa antes de `IndicatorCards`, só com `warn`); Create `apps/web/app/(internal)/interno/indicacoes/page.tsx`, `apps/web/features/internal/referral-codes-screen.tsx`, `apps/web/features/dashboard/query-quota-banner.tsx`; Tests ao lado.

Texto da faixa: "Você usou {used} de {quota} consultas pelo WhatsApp neste mês. No painel não há limite." A tela não calcula o percentual.

- [ ] **Step 1:** Testes: apagar o campo depois do 422 deixa enviar; faixa some com `warn` false; gerente não chama a rota. **Step 2:** FAIL. **Step 3:** Implementar. **Step 4:** `pnpm --filter @app/web test signup dashboard internal` → PASS. **Step 5:** Sugerir commit `feat(web): indicação e aviso de cota`.

### Task C5: Fusos herdados da F1b (F1b-9 e F1b-13) — NATIVA

**Files:** o mapa `timezoneForUf` do cadastro e o cálculo de `tax_settings.valid_from` (localizar com Grep); Tests ao lado.

- [ ] **Step 1:** Ler RF04.R4 (Grep `^### RF04`) e comparar com o mapa; teste por UF que diverge. Teste: unidade em `America/Manaus` cadastrada às 23:30 de Manaus grava `valid_from` do dia local.
- [ ] **Step 2:** FAIL. **Step 3:** Corrigir. **Step 4:** Rodar → PASS. Se a correção pedir migration ou passar de uma hora de trabalho, parar e devolver ao `andamento.md`.
- [ ] **Step 5:** Sugerir commit `fix: fuso da unidade no cadastro`.

### Task C6: E2E e fechamento da F10 — NATIVA

- [ ] E2E: cadastro com código válido, inválido e apagado; tela de indicações; faixa de 80% para o dono e ausente para o gerente; desktop e celular; axe.
- [ ] Nível 3 completo; revisão final Opus sobre C1 a C3.
- [ ] `painel.md`: F10 "Feita"; `escopo-por-fase.md` (RF38 e RF21 marcados); `andamento.md` e `pendencias.md`: saem E12a-4, F1b-9 e F1b-13; entram as da 0035 e o roteiro; `CLAUDE.md` de módulo do web: regra "chaves `["internal", ...]` nunca levam `tenantKey`" e a linha do `/interno` na tabela de rotas; roteiro parte C em `f10-roteiro.md`.
- [ ] Sugerir commit `docs(planos): F10 feita`.

---

## Verificação (fim da etapa)

- Nível 3 em cada fechamento (A14, B11, C6), com `pnpm test:int` e o E2E inteiro.
- Prova do antiobjetivo: testes de banco das A4 e B1 conectados como `app_internal` (`permission denied` no conteúdo; 0 linhas sem autorização).
- À mão (`f10-roteiro.md`, não bloqueia): ativar 2FA com o app do celular, login em dois passos, `/interno` recusado após login por código, custo do mês com mensagens do `pnpm dev:chat`, alerta ao forçar limite baixo, autorizar/revogar como dono.
