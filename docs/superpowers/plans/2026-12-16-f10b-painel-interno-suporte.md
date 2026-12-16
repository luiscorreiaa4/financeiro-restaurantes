# F10b — Painel interno: ações de suporte Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Painel interno de operação (RF38) com acesso da equipe por senha + TOTP, leitura de contas, custo de IA e saúde do processamento, alertas de custo, ações de suporte registradas, acesso de suporte autorizado pelo dono, código de indicação e aviso de 80% da cota.

**Architecture:** Papel Postgres novo `app_internal` com GRANT por coluna e RLS (o banco recusa conteúdo); rotas `/api/internal/*` atrás de `requireInternalStaff` (lista em env + `sessions.second_factor_at` < 12 h); regras puras em `packages/core/src/internal`; telas em `apps/web/app/(internal)/interno`. Alerta de custo nasce no worker depois de `markProcessed`.

**Tech Stack:** TypeScript strict, Fastify + Zod, Drizzle + drizzle-kit, Postgres 16 com RLS, Better Auth 1.7.18 (plugin `twoFactor`, já instalado), pg-boss, Next.js App Router, TanStack Query, Vitest, Testcontainers, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-16-f10-painel-interno-design.md` (decisões C1 a C25).

## Herdado da F10a (pendência F10a-4; incluir ao executar)

- **B4:** `internalHealthSchema.failures` não tem o id da mensagem; o "Reprocessar" precisa acrescentá-lo (contrato, leitor e tela).
- **B5:** `members` do detalhe da conta não leva celular; acrescentar só se a tela de troca de e-mail precisar.
- **Sem tarefa ainda:** script que zera o segundo fator (apagar `two_factors`, `users.two_factor_enabled = false` e as sessões); ativação e código errado do segundo fator em `auth_audit`; convite gravado em `internal_audit`. Na execução, perguntar ao Luís se entram na F10b.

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


Depende da F10a.

### Task B1: Migration 0034 (limites, acesso do suporte, troca de e-mail) — CRÍTICA

**Files:** Create `packages/db/schema/support.ts` (`tenantLimitOverrides`, `supportAccessGrants`, `supportAccessViews`, `ownerEmailChanges`); Create `packages/db/migrations/0034_f10_support.sql`; Modify `fixtures.ts`, `schema.test.ts` (34 → 38); Test `packages/db/src/support-access.int.test.ts`.

Tabelas: `tenant_limit_overrides` (`tenant_id` PK, `ai_cost_limit_usd_micros`, `cost_per_message_ref_usd_micros`, `whatsapp_queries_per_month`, todos nulos; `updated_at`, `updated_by`) — SELECT `app` na própria empresa, SELECT/INSERT/UPDATE `app_internal`. `support_access_grants` (`id`, `tenant_id`, `granted_by`, `created_at`, `expires_at`, `revoked_at`, `revoked_by`) — `app` SELECT/INSERT/UPDATE(`revoked_at`, `revoked_by`, `expires_at`) na própria empresa, `app_internal` SELECT. `support_access_views` (`id`, `tenant_id`, `grant_id`, `staff_user_id`, `staff_name` (cópia do nome, porque o `app` não lê o usuário da equipe), `reason`, `month`, `viewed_at`) — `app_internal` INSERT, `app` SELECT na própria empresa, sem UPDATE/DELETE. `owner_email_changes` (`id`, `tenant_id`, `user_id`, `new_email`, `code_hash`, `identity_method`, `identity_note`, `attempts`, `expires_at`, `confirmed_at`, `requested_by`, `created_at`) — só `app_internal`. `tenants`: GRANT UPDATE(`trial_ends_at`) a `app_internal` com política de UPDATE. `entries` e `categories`: GRANT SELECT por coluna a `app_internal` (só as do C14) e política `FOR SELECT TO app_internal USING (EXISTS (SELECT 1 FROM support_access_grants g WHERE g.tenant_id = entries.tenant_id AND g.revoked_at IS NULL AND g.expires_at > now()) AND NOT <categoria sensível>)` (o predicado de sensível segue a coluna usada hoje em `sensivel-falha-fechado`). É a **única** política de `entries` para `app_internal` (a A4 não criou nenhuma); `categories` recebe política equivalente (categoria do sistema, `tenant_id` nulo, ou da empresa autorizada; nunca sensível).

- [ ] **Step 1:** Testes como `app_internal`: `pg_policies` mostra uma só política de `entries` para `app_internal`; sem autorização → 0 lançamentos; autorização vigente da empresa A → lançamentos de A sem folha e nenhum de B; revogada → 0; vencida (`expires_at` no passado) → 0 (Review Focus 3); colunas fora do C14 → `permission denied`; `app` da empresa B não lê nem revoga autorização de A; `UPDATE support_access_views` → `permission denied`.
- [ ] **Step 2:** FAIL. **Step 3:** Implementar. **Step 4:** `pnpm --filter @app/db exec vitest run support-access` e `pnpm --filter @app/db test:int` → PASS.
- [ ] **Step 5:** Pendência para o Luís: `pnpm db:migrate` (0034). Sugerir commit `feat(db): migration 0034 do suporte`.

### Task B2: Regras de suporte, limites efetivos e permissões — CRÍTICA

**Files:** Create `packages/core/src/internal/support-access.ts`, `effective-limits.ts`, `email-change.ts`; Modify `packages/core/src/permissions/permissions.ts` (`support:grant`, `usage:view`, só `owner`), `packages/core/src/contracts/internal.ts` e `contracts/support-access.ts` (novo); Tests ao lado.

**Interfaces — Produces:** `SUPPORT_ACCESS_DURATION_MS = 86_400_000`; `isGrantActive(g: { expiresAt: Date; revokedAt: Date | null }, now: Date): boolean`; `nextGrantExpiry(now: Date): Date`; `effectiveLimits(o: Overrides | null): CostLimits & { queriesPerMonth: number }` (nulo cai no padrão: `AI_COST_DEFAULTS` e `WHATSAPP_QUERIES_PER_MONTH`); `EMAIL_CHANGE = { codeLength: 6, ttlMs: 900_000, maxAttempts: 3 }`; `IDENTITY_METHODS = ["video_call_document", "company_data_and_phone", "other"] as const`; `extendTrial(current: Date | null, now: Date, days: number): Date` (base = maior entre `current` e `now`; `days` de 1 a 90).

- [ ] **Step 1:** Testes: `isGrantActive` no instante exato do vencimento → false; revogada → false; `effectiveLimits(null)` = padrões; sobreposição parcial mantém os outros padrões; `extendTrial` com teste já vencido conta de hoje; 0 e 91 dias → erro de domínio; `can(owner, "support:grant")` true, manager/staff/accountant false (linha nova na matriz de testes de permissão).
- [ ] **Step 2:** FAIL. **Step 3:** Implementar. **Step 4:** `pnpm --filter @app/core test internal permissions` e `pnpm --filter "...@app/core" typecheck` → PASS.
- [ ] **Step 5:** Sugerir commit `feat(core): regras do suporte e limites efetivos`.

### Task B3: Ajustar limites e estender teste — CRÍTICA

**Files:** Create `packages/db/src/tenant-limits-store.ts`; Modify `internal-routes.ts` (`PUT /api/internal/accounts/:id/limits`, `POST /api/internal/accounts/:id/extend-trial` `{ days }`), `apps/api/src/composition.ts` (`limitsFor` real no gancho da A8), `apps/api/src/modules/queries/query-handlers.ts:261-265` (cota efetiva); Tests `tenant-limits.int.test.ts` e casos novos em `internal-routes.int.test.ts`, `check-cost-alerts.int.test.ts`, `query-handlers` (teste existente).

**Interfaces — Produces:** `createTenantLimitsStore(appDb).get(tenantId): Promise<Overrides | null>`; `createTenantLimitsAdmin(internalDb).set(tenantId, o: Overrides, actorUserId)`; ambas as ações gravam `internal_audit` com antes e depois.

- [ ] **Step 1:** Testes: limite próprio de US$ 2 dispara alerta com US$ 3; cota própria de 10 recusa a 11ª consulta; estender 30 dias move `trial_ends_at` e não muda `status`; valores negativos ou não inteiros → 422; auditoria tem antes e depois.
- [ ] **Step 2:** FAIL. **Step 3:** Implementar. **Step 4:** Rodar os arquivos tocados → PASS.
- [ ] **Step 5:** Sugerir commit `feat(api): limites por empresa e extensão do teste`.

### Task B4: Reprocessar mensagem com falha — CRÍTICA

**Files:** Modify `packages/db/src/inbound-processing-repo.ts` (`requeueFailed(id): Promise<"requeued" | "not_failed" | "has_entries">`), `internal-routes.ts` (`POST /api/internal/messages/:id/reprocess`); Test `apps/api/src/modules/internal/reprocess.int.test.ts`.

- [ ] **Step 1 (⚠️):** Ler `route` do `process-inbound` e confirmar se lançamento e `markProcessed` estão na mesma transação. Se não estiverem, o `has_entries` (lançamento com `inbound_message_id` igual) é a única barreira; registrar no relatório.
- [ ] **Step 2:** Testes: `failed` → `received`, `error` nulo, job enfileirado com `singletonKey = wa_message_id`, auditoria `message.reprocess`; dois cliques → um job; `processed` → 409 `not_failed`; com lançamento ligado → 409 `message_has_entries`; resposta sem conteúdo.
- [ ] **Step 3:** FAIL. **Step 4:** Implementar (UPDATE condicional `WHERE status = 'failed'`). **Step 5:** `pnpm --filter @app/api exec vitest run reprocess` → PASS.
- [ ] **Step 6:** Sugerir commit `feat(api): reprocessar mensagem com falha`.

### Task B5: Troca do e-mail do dono pelo suporte — CRÍTICA

**Files:** Create `apps/api/src/modules/internal/owner-email-change.ts`, `packages/db/src/owner-email-change-store.ts`; Modify `internal-routes.ts` (`POST /api/internal/accounts/:id/owner-email` `{ userId, newEmail, identityMethod, identityNote }` e `POST .../owner-email/confirm` `{ changeId, code }`), `ports.ts` se faltar método de código; Test `owner-email-change.int.test.ts`.

O pedido e o código ficam em `owner_email_changes` (`app_internal`); a troca de `users.email` e a remoção das sessões rodam pelo papel `app_auth`, pelo mesmo caminho que a F6b e a F13a usam para trocar e-mail de colaborador e encerrar sessões (conferir o GRANT antes; se faltar UPDATE de `users.email` ao `app_auth`, a migration 0034 acrescenta).

- [ ] **Step 1:** Testes: alvo precisa ter vínculo `owner` ativo na empresa (senão 422 `not_owner`); e-mail em uso por outro usuário → 409 `email_in_use` sem revelar quem; código vai ao e-mail novo; código certo troca `users.email`, **apaga todas as sessões** do usuário e manda `sendSecurityNotice` aos dois endereços; 3 erros → 429 `too_many_attempts` e o pedido morre; vencido (15 min) → 410 `expired`; código guardado só como hash; auditoria sem o código; senha continua valendo (C12).
- [ ] **Step 2:** FAIL. **Step 3:** Implementar. **Step 4:** `pnpm --filter @app/api exec vitest run owner-email-change` → PASS.
- [ ] **Step 5:** Sugerir commit `feat(api): troca do e-mail do dono pelo suporte`.

### Task B6: Autorização do suporte pelo dono — CRÍTICA

**Files:** Create `apps/api/src/http/settings/support-access-routes.ts`, `packages/db/src/support-access-store.ts`; Modify `apps/api/src/app.ts`; Test `support-access-routes.int.test.ts`.

**Interfaces — Produces:** `GET /api/settings/support-access` → `{ grant: { expiresAt } | null, views: { staffName, reason, month, viewedAt }[] }`; `POST` → autoriza ou renova por 24 h; `DELETE` → revoga. Guarda `support:grant` + `requireWritable` no POST (a revogação vale mesmo em somente leitura). Cada ação grava `audit_log` da empresa.

- [ ] **Step 1:** Testes: matriz de papéis (só dono 2xx; gerente, lançador, contador 403); POST com vigente renova (uma linha vigente); DELETE marca `revoked_at`; dono da empresa B não vê nem revoga a de A; `views` mostra nome da pessoa da equipe e motivo.
- [ ] **Step 2:** FAIL. **Step 3:** Implementar (rota de tenant segue `.claude/rules/rota-de-tenant.md`). **Step 4:** `pnpm --filter @app/api exec vitest run support-access-routes` → PASS.
- [ ] **Step 5:** Sugerir commit `feat(api): autorização de acesso do suporte`.

### Task B7: Leitura de lançamentos pelo suporte — CRÍTICA

**Files:** Create `packages/db/src/support-entries-reader.ts`; Modify `internal-routes.ts` (`GET /api/internal/accounts/:id/entries?month=YYYY-MM&reason=...&cursor=`); Test `support-entries.int.test.ts`.

**Interfaces — Produces:** `createSupportEntriesReader(internalDb).list(tenantId, { month, cursor, limit, reason, staffUserId })` → `{ items, totals: { revenue, expense }, nextCursor }` em centavos; grava `support_access_views` na mesma transação.

- [ ] **Step 1:** Testes: CA02 — sem autorização 403 `support_access_required` e nenhuma view gravada; com autorização devolve lançamentos sem categoria sensível e totais sem folha; `reason` vazio ou com mais de 200 caracteres → 422; autorização vence entre a página 1 e a 2 → 403 (Review Focus 3); revogada no meio → 403 (Review Focus 3 bis); lixeira não aparece; cada página grava uma view.
- [ ] **Step 2:** FAIL. **Step 3:** Implementar. **Step 4:** `pnpm --filter @app/api exec vitest run support-entries` → PASS.
- [ ] **Step 5:** Sugerir commit `feat(api): leitura autorizada de lançamentos pelo suporte`.

### Task B8: Ações no `/interno` — NATIVA

**Files:** Modify `apps/web/features/internal/account-detail-screen.tsx`, `health-screen.tsx`, `internal-api.ts`; Create `limits-form.tsx`, `extend-trial-dialog.tsx`, `owner-email-dialog.tsx`, `support-entries-screen.tsx`, `apps/web/app/(internal)/interno/contas/[id]/lancamentos/page.tsx`; Tests ao lado.

Regras: trava síncrona contra duplo envio em todo botão; limites em US$ com `MoneyInput`-equivalente em micro-dólar (sem `float`); "Ver lançamentos" pede motivo antes de carregar; faixa "Acesso autorizado até HH:MM"; textos de erro por código.

- [ ] **Step 1:** Testes: clique duplo em "Reprocessar" faz um pedido; motivo vazio não chama a API; 403 `support_access_required` mostra "O dono não autorizou o acesso ou a autorização venceu"; totais do servidor.
- [ ] **Step 2:** FAIL. **Step 3:** Implementar. **Step 4:** `pnpm --filter @app/web test internal` → PASS. **Step 5:** Sugerir commit `feat(web): ações de suporte no painel interno`.

### Task B9: Tela "Acesso do suporte" do dono — NATIVA

**Files:** Create `apps/web/app/(app)/configuracoes/acesso-do-suporte/page.tsx`, `apps/web/features/settings/support-access-screen.tsx`; Modify `features/settings/settings-pages.tsx` (link perto da linha 57), `e2e/routes.ts` (`APP_ROUTES`); Test ao lado.

Texto fixo: explica o que o suporte vê (lançamentos e totais, nunca folha), por quanto tempo (24 h) e que dá para revogar. `PageGuard` com `support:grant`.

- [ ] **Step 1:** Testes: sem autorização mostra "Autorizar por 24 horas"; vigente mostra "Autorizado até …" e "Revogar"; lista de acessos com nome, data e motivo; gerente não vê o link.
- [ ] **Step 2:** FAIL. **Step 3:** Implementar. **Step 4:** `pnpm --filter @app/web test support-access` → PASS. **Step 5:** Sugerir commit `feat(web): acesso do suporte nas configurações`.

### Task B10: E2E das ações — NATIVA

**Files:** Modify `apps/web/e2e/fake-internal.mjs` (ações e leitura autorizada), API falsa de configurações; Create `apps/web/e2e/support-access.spec.ts`; Modify `internal.spec.ts`.

- [ ] Spec: dono autoriza → equipe vê lançamentos com motivo → dono vê o acesso na lista → dono revoga → equipe recebe 403; reprocessar; trocar e-mail com código; desktop e celular; axe. Comandos como na A13 → PASS. Sugerir commit `test(web): e2e das ações de suporte`.

### Task B11: Fechamento da F10b — NATIVA

- [ ] Nível 3 com `pnpm test:int`; revisão final Opus sobre B1 a B7 (foco: política de `entries` para `app_internal`, sessão que sobrevive à troca de e-mail, autorização que sobrevive à revogação).
- [ ] Tabelas, `andamento.md`, `pendencias.md` (migration 0034); roteiro parte B em `f10-roteiro.md`. Sugerir commit `docs(planos): F10b feita`.

## Verificação (fim da etapa)

- Nível 3 em cada fechamento (A14, B11, C6), com `pnpm test:int` e o E2E inteiro.
- Prova do antiobjetivo: testes de banco das A4 e B1 conectados como `app_internal` (`permission denied` no conteúdo; 0 linhas sem autorização).
- À mão (`f10-roteiro.md`, não bloqueia): ativar 2FA com o app do celular, login em dois passos, `/interno` recusado após login por código, custo do mês com mensagens do `pnpm dev:chat`, alerta ao forçar limite baixo, autorizar/revogar como dono.
