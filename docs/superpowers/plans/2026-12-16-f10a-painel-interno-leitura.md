# F10a — Painel interno: acesso da equipe e leitura Implementation Plan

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


### Task A1: Decisões e requisitos da F10 — NATIVA

**Files:** Modify `docs/decisoes.md` (DD-54), `docs/requisitos.md` (topo → 1.32; RF38.R3, RF38.Obs1, RF21.R4, RNF08.R2, RF01.R14, RF03.Obs2, matriz 2.3, §5 P20), `docs/arquitetura.md` (Divergências, linhas 146, 172, 173, 188), `docs/planos/pendencias.md` (linha P20).

- [ ] **Step 1:** DD-54 com os itens C1 a C25 do desenho em uma linha cada (formato das DD vizinhas: data 16/12/2026, decisão, porquê, referências RF38, RF21, RNF08, RF01.R14, RF03, DN-03; F10).
- [ ] **Step 2:** `requisitos.md` 1.32: RF38.R3 ganha "revogável pelo Dono a qualquer momento; a equipe informa o motivo; categoria sensível nunca aparece; o Dono vê a lista de acessos (quem, quando, motivo)"; RF38.Obs1 ganha "segundo fator por app autenticador (TOTP), login por senha; sessão interna de 12 h"; RF21.R4 e RNF08.R2 ganham os valores com `[PROVISÓRIO – P20]`; RF01.R14 ganha "os códigos são cadastrados pela equipe no painel interno"; RF03.Obs2 aponta para o código no e-mail novo; matriz 2.3 ganha "Autorizar acesso do suporte" e "Ver cota de consultas" (só Dono); §5 ganha P20 ("Limites de custo de IA: US$ 5/mês e US$ 0,015/mensagem, mínimo de 30 mensagens; estudo de custo real antes de fixar", dono Luís, RF21, RNF08, RF38).
- [ ] **Step 3:** `arquitetura.md`: tabelas novas e papel `app_internal` nas Divergências; `pendencias.md`: linha P20 em "Negócio".
- [ ] **Step 4:** Conferência: `Grep "P20"` acha `requisitos.md`, `decisoes.md` e `pendencias.md`.
- [ ] **Step 5:** Sugerir commit `docs(f10): DD-54 e requisitos 1.32`.

### Task A2: Regras puras e contrato do painel interno — CRÍTICA

**Files:** Create `packages/core/src/internal/cost-limits.ts`, `packages/core/src/internal/staff.ts`, `packages/core/src/contracts/internal.ts`; Modify `packages/core/src/format/*` (onde está `formatBRL`) e o `index` de exports; Test `packages/core/src/internal/cost-limits.test.ts`, `staff.test.ts`, `contracts/internal.test.ts`.

**Interfaces — Produces:**
- `AI_COST_DEFAULTS: CostLimits = { monthlyLimitUsdMicros: 5_000_000, perMessageRefUsdMicros: 15_000, perMessageMinMessages: 30 }` com comentário `[PROVISÓRIO – P20]`.
- `type CostLimits = { monthlyLimitUsdMicros: number; perMessageRefUsdMicros: number; perMessageMinMessages: number }`
- `type CostAlertKind = "monthly_cost" | "cost_per_message"`
- `averageCostPerMessage(costUsdMicros: number, processed: number): number | null` (null se `processed === 0`; `Math.round`).
- `evaluateCostAlerts(i: { costUsdMicros: number; processed: number; limits: CostLimits }): { kind: CostAlertKind; valueUsdMicros: number; thresholdUsdMicros: number }[]` (mensal se custo **>** limite; por mensagem se `processed >= min` e média **>** referência).
- `parseStaffEmails(raw: string | undefined): ReadonlySet<string>` (trim, minúsculas, sem vazios); `isInternalStaff(email: string, staff: ReadonlySet<string>): boolean`; `INTERNAL_SESSION_MAX_AGE_MS = 43_200_000`; `hasFreshSecondFactor(at: Date | null, now: Date): boolean`.
- `formatUsdMicros(micros: number, decimals: 2 | 4): string` → `"US$ 5,00"`, `"US$ 0,0150"`.
- Contrato `.strict()`: `internalMeSchema`, `internalAccountListSchema`, `internalAccountDetailSchema`, `internalUsageSchema`, `internalHealthSchema`, `internalAlertListSchema`, `internalErrorCodeSchema` (`forbidden`, `internal_second_factor_required`), com os campos do desenho §6.3; dinheiro como `number` inteiro de micro-dólar; médias `number | null`.

- [ ] **Step 1:** Testes: `averageCostPerMessage(0, 0) === null`; `(45_000, 3) === 15_000`; `evaluateCostAlerts` com custo 5_000_000 → `[]` (igual não passa), 5_000_001 → `monthly_cost`; 29 mensagens com média 20_000 → sem `cost_per_message`; 30 → com; `parseStaffEmails(" A@x.com, ,b@x.com ")` tem `a@x.com` e `b@x.com`; `hasFreshSecondFactor(null, now) === false`, 11h59 → true, 12h01 → false; `formatUsdMicros(15_000, 4) === "US$ 0,0150"`; schema recusa campo extra e recusa `text` numa falha.
- [ ] **Step 2:** `pnpm --filter @app/core test internal` → FAIL.
- [ ] **Step 3:** Implementar.
- [ ] **Step 4:** `pnpm --filter @app/core test internal` e `pnpm --filter "...@app/core" typecheck` → PASS.
- [ ] **Step 5:** Sugerir commit `feat(core): regras e contrato do painel interno`.

### Task A3: Papel `app_internal`, variáveis e pool — CRÍTICA

**Files:** Modify `docker/postgres/init.sql:13-26`, `packages/config/src/env.ts` (`baseSchema`, `requiredInProduction`), `packages/config/src/env.test.ts`, `packages/db/test/database.ts:36-83` (pool `internal`, `urls.internal`, `end()`), `packages/db/src/isolation.int.test.ts:171-183` (lista de papéis), `apps/api/src/composition.ts` (pool da API).

**Interfaces — Produces:** `env.INTERNAL_STAFF_EMAILS: string | undefined`, `env.DATABASE_INTERNAL_URL: string` (obrigatória em produção); `TestDatabase.internal` (Drizzle sob `app_internal`); `internalDb` na composição da API.

- [ ] **Step 1:** Testes: `env.test.ts` recusa produção sem `DATABASE_INTERNAL_URL`; `isolation.int.test.ts` espera `["app","app_auth","app_ingest","app_internal"]` e `app_internal` com `NOBYPASSRLS`.
- [ ] **Step 2:** Rodar → FAIL.
- [ ] **Step 3:** `init.sql`: `CREATE ROLE app_internal LOGIN PASSWORD ... NOSUPERUSER NOBYPASSRLS` + `GRANT CONNECT`/`USAGE` (sem default privileges). Env e pool.
- [ ] **Step 4:** `pnpm --filter @app/config test` e `pnpm --filter @app/db exec vitest run isolation` → PASS (Docker aberto).
- [ ] **Step 5:** Sugerir commit `feat(db): papel app_internal`.

### Task A4: Migration 0033 (2FA, trilha interna, alertas, GRANTs) — CRÍTICA

**Files:** Modify `packages/db/schema/auth.ts` (`users.twoFactorEnabled`, `sessions.secondFactorAt`, tabela `twoFactors`), Create `packages/db/schema/internal.ts` (`internalAudit`, `internalAlerts`); Create `packages/db/migrations/0033_f10_internal.sql` (gerada com `drizzle-kit generate --name f10_internal` + SQL à mão); Modify `packages/db/test/fixtures.ts` (`TABLES`, `insertsFor`, `createTenant`), `packages/db/src/schema.test.ts` (31 → 34); Test `packages/db/src/internal-grants.int.test.ts`.

**Interfaces — Produces:** tabelas `two_factors` (`id`, `user_id`, `secret`, `backup_codes`, `verified`, `failed_verification_count`, `locked_until`), `internal_audit` (`id` uuid v7, `actor_user_id`, `action`, `tenant_id` nulo, `target`, `metadata` jsonb, `created_at`), `internal_alerts` (`id`, `tenant_id`, `kind`, `month` date, `value_usd_micros`, `threshold_usd_micros`, `created_at`, único `(tenant_id, kind, month)`).

SQL à mão: `DO $$ ... CREATE ROLE app_internal NOLOGIN ... $$` se não existir; `FORCE RLS` em tudo; `two_factors` só `app_auth`; `internal_audit` INSERT/SELECT `app_internal`, `REVOKE UPDATE, DELETE`; `internal_alerts` INSERT `app` com `WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid)`, SELECT `app_internal`; GRANT SELECT por coluna para `app_internal` e política `FOR SELECT TO app_internal USING (true)` em `tenants(id, name, cnpj, plan, status, trial_started_at, trial_ends_at, created_at)`, `units(id, tenant_id, name, status)`, `memberships(tenant_id, user_id, role, status)`, `users(id, name, email, phone_e164)`, `ai_usage` (todas), `inbound_messages(id, tenant_id, type, status, error, received_at, updated_at)`, `whatsapp_status_events(tenant_id, status, error_code, error_title, created_at)`, `whatsapp_queries(tenant_id, created_at)`. Nomes de coluna conferidos no schema antes de escrever.

**`entries` não recebe GRANT nem política nesta migration.** Políticas permissivas do mesmo papel se somam com OU: um `USING (true)` aqui abriria todas as empresas quando a B1 der colunas de conteúdo. O "último lançamento" vem da função `internal_last_entry_at() RETURNS TABLE (tenant_id uuid, last_entry_at timestamptz)`, `SECURITY DEFINER`, dona o admin, `SET search_path = public`, só `max(created_at)` de lançamentos fora da lixeira por empresa; `REVOKE EXECUTE ... FROM PUBLIC`, `GRANT EXECUTE ... TO app_internal`.

- [ ] **Step 1:** Testes de integração (`internal-grants.int.test.ts`, conectando como `app_internal`): lê as colunas de metadado de duas empresas; `SELECT text FROM inbound_messages` → `permission denied`; idem `transcription`, `media_key`, `raw`; `SELECT tenant_id FROM entries` → `permission denied`; `internal_last_entry_at()` devolve o último lançamento de duas empresas e ignora o da lixeira; `app` não executa a função; `UPDATE internal_audit` → `permission denied`; `app` sob empresa A não insere alerta da empresa B; `app` insere alerta duas vezes com `ON CONFLICT DO NOTHING` → uma linha. **⚠️** confirmar que `INSERT ... ON CONFLICT DO NOTHING` funciona para `app` sem política de SELECT; plano B: política de SELECT para `app` só na própria empresa.
- [ ] **Step 2:** `pnpm --filter @app/db exec vitest run internal-grants` → FAIL.
- [ ] **Step 3:** Schema, migration, fixtures e contagem.
- [ ] **Step 4:** `pnpm --filter @app/db exec vitest run internal-grants`, depois nível 3 do banco: `pnpm --filter @app/db test` e `pnpm --filter @app/db test:int` → PASS.
- [ ] **Step 5:** Pendência para o Luís: `export DATABASE_ADMIN_URL=...; pnpm db:migrate`; `ALTER ROLE app_internal LOGIN PASSWORD '<senha>';` no banco dev; `DATABASE_INTERNAL_URL` e `INTERNAL_STAFF_EMAILS` no `.env`.
- [ ] **Step 6:** Sugerir commit `feat(db): migration 0033 do painel interno`.

### Task A5: Segundo fator no Better Auth e marca na sessão — CRÍTICA

**Files:** Modify `apps/api/src/infra/auth/create-auth.ts` (plugin, schema do adapter na linha 114, `databaseHooks.session.create.before` 209-232, hooks `before` 251+), `apps/api/src/http/auth/auth-routes.ts:21-26` (`ALLOWED_PATHS`); Test `apps/api/src/infra/auth/two-factor.int.test.ts`.

**Interfaces — Consumes:** `parseStaffEmails`, `isInternalStaff` (A2); tabelas da A4. **Produces:** sessão com `secondFactorAt: Date | null`; `ALLOWED_PATHS` com `/api/auth/two-factor/enable`, `/verify-totp`, `/verify-backup-code` (e só o que o `enable` realmente usa).

- [ ] **Step 1 (⚠️):** Conferir em `node_modules/.pnpm/better-auth@1.7.18*/.../dist/plugins/two-factor/verify-two-factor.mjs` e no hook de sessão se `ctx.path` chega ao `session.create.before` como `/two-factor/verify-totp` e `/two-factor/verify-backup-code`. Plano B: hook `after` nesses paths grava `second_factor_at` na sessão recém-criada pelo token do cookie.
- [ ] **Step 2:** Testes: usuário da lista ativa 2FA (enable + verify) → login por senha devolve `twoFactorRedirect`; verify-totp abre sessão com `second_factor_at` preenchido; login por código no e-mail abre sessão com `second_factor_at` nulo; usuário fora da lista chama `enable` → 403; usuário da lista **sem vínculo** abre sessão (C7); usuário fora da lista sem vínculo continua recusado (comportamento atual); `trustDevice: true` é ignorado (sem cookie de aparelho confiável).
- [ ] **Step 3:** `pnpm --filter @app/api exec vitest run two-factor` → FAIL.
- [ ] **Step 4:** Implementar (plugin com `issuer: "Financeiro Restaurantes"`, `twoFactorTable` mapeada, `trustDeviceMaxAge` sem uso; bloqueio de `enable` no hook `before`; exceção da lista no `session.create.before`).
- [ ] **Step 5:** Rodar o arquivo e os testes de login existentes (`pnpm --filter @app/api exec vitest run auth`) → PASS.
- [ ] **Step 6:** Sugerir commit `feat(api): segundo fator da equipe interna`.

### Task A6: Leitores do painel interno e loja de custo — CRÍTICA

**Files:** Create `packages/db/src/internal-reader.ts`, `internal-audit-store.ts`, `month-cost-store.ts`, `internal-alert-store.ts`; Test `packages/db/src/internal-reader.int.test.ts`, `month-cost-store.int.test.ts`.

**Interfaces — Produces:**
- `createInternalReader(db)`: `listAccounts(p: { q?: string; cursor?: string; limit: number })`, `getAccount(tenantId: string)`, `usageByMonth(month: string /* YYYY-MM */)`, `health(now: Date)`, `listAlerts(month: string)` — formas iguais aos schemas da A2.
- `createInternalAuditStore(db).record(e: { actorUserId: string; action: string; tenantId?: string | null; target?: string; metadata?: Record<string, unknown> }): Promise<void>`
- `createMonthCostStore(appDb).monthCost(tenantId: string, month: string): Promise<{ costUsdMicros: number; processed: number }>` (sob `withTenant`).
- `createInternalAlertStore(appDb).insertOnce(tenantId: string, a: { kind: CostAlertKind; month: string; valueUsdMicros: number; thresholdUsdMicros: number }): Promise<boolean>`

Último lançamento por `internal_last_entry_at()` (A4), nunca lendo `entries`. Busca: `q` casa nome (ILIKE), CNPJ só dígitos, ou final (4+ dígitos) do `phone_e164` de vínculo `owner`. Uso: soma separada por provedor (LLM × transcrição), processadas = `inbound_messages` `processed` no mês, consultas = `whatsapp_queries` no mês, cota = padrão (sobreposição chega na B3). Mês por `America/Sao_Paulo` (reusar o cálculo de início de mês de `query-handlers.ts:261-265`, exportando-o do core se não estiver exportado).

- [ ] **Step 1:** Testes: soma do mês = soma dos registros individuais, inclusive o do dia 1 às 00:30 de São Paulo e excluindo o do mês anterior às 23:30 (RNF08.CA01); empresa sem mensagem aparece com 0; busca por "1234" acha o dono `+5511999991234`; `health` conta `received`+`processing` e lista `failed` com código e sem nenhum campo de conteúdo; `insertOnce` duas vezes → `true`, `false`.
- [ ] **Step 2:** Rodar → FAIL. **Step 3:** Implementar. **Step 4:** `pnpm --filter @app/db exec vitest run internal-reader month-cost` → PASS.
- [ ] **Step 5:** Sugerir commit `feat(db): leitores do painel interno`.

### Task A7: Guarda e rotas `/api/internal/*` — CRÍTICA

**Files:** Create `apps/api/src/http/internal/internal-guard.ts`, `internal-routes.ts`; Modify `apps/api/src/app.ts:83-104`, `apps/api/src/composition.ts`, a rota de `/api/me` (campo `internalStaff` e estado `internal` para quem é da lista e não tem empresa); Test `apps/api/src/http/internal/internal-routes.int.test.ts`.

**Interfaces — Consumes:** A2, A5, A6. **Produces:** `requireInternalStaff(deps): preHandler` que põe `request.internalActor = { userId, email }`; rotas `GET /api/internal/me`, `/accounts?q&cursor&limit`, `/accounts/:id` (grava `internal_audit` `account.view`), `/usage?month=YYYY-MM`, `/health`, `/alerts?month=`; `/api/me` com `internalStaff: boolean`.

- [ ] **Step 1:** Testes: matriz — sem sessão 401; fora da lista 403 `forbidden`; da lista com sessão por código no e-mail 403 `internal_second_factor_required` (Review Focus 1); com `second_factor_at` de 13 h atrás 403 `internal_second_factor_required`; válido 200. CA01: falha mostra horário, tipo e código, e o JSON não tem `text`, `transcription`, `mediaKey`. Resposta valida no schema `.strict()`. `GET /accounts/:id` grava uma linha em `internal_audit`. Rota não usa `fr_ctx` (cookie ausente não muda nada).
- [ ] **Step 2:** FAIL. **Step 3:** Implementar. **Step 4:** `pnpm --filter @app/api exec vitest run internal-routes` → PASS.
- [ ] **Step 5:** Sugerir commit `feat(api): rotas de leitura do painel interno`.

### Task A8: Alerta de custo depois do processamento — CRÍTICA

**Files:** Modify `packages/core/src/ports/ports.ts:125-133` (`sendInternalAlert(to: string[], alert: { tenantName: string; kind: CostAlertKind; month: string; valueUsdMicros: number; thresholdUsdMicros: number }): Promise<void>`), `apps/api/src/infra/email/file-email-sender.ts`, `memory-email-sender.ts`, `apps/api/src/modules/inbound/process-inbound.ts:43-86` (dep opcional `afterProcessed(message)` chamada entre 68 e 85 com `.catch(() => undefined)`), `apps/api/src/composition.ts` (`composeWorker` monta o sender e o gancho); Create `apps/api/src/modules/internal/check-cost-alerts.ts`; Test `apps/api/src/modules/internal/check-cost-alerts.int.test.ts`.

**Interfaces — Produces:** `createCheckCostAlerts(deps: { monthCost; alerts; email; staffEmails: ReadonlySet<string>; tenantName(tenantId): Promise<string>; limitsFor(tenantId): Promise<CostLimits>; now: () => Date }): (tenantId: string) => Promise<void>` (na F10a, `limitsFor` devolve `AI_COST_DEFAULTS`; a B3 troca pela sobreposição).

- [ ] **Step 1:** Testes: CA03 — custo do mês passa de US$ 5 → linha em `internal_alerts` e um e-mail na caixa de memória; segundo processamento no mesmo mês → sem e-mail novo; dois ganchos em `Promise.all` → uma linha, um e-mail (Review Focus 5); erro na soma não falha o job (`process-inbound` devolve `"processed"`); mensagem sem `tenant_id` não chama o gancho; o e-mail não leva texto de mensagem.
- [ ] **Step 2:** FAIL. **Step 3:** Implementar (e-mail só quando `insertOnce` devolve `true`). **Step 4:** `pnpm --filter @app/api exec vitest run check-cost-alerts process-inbound` → PASS.
- [ ] **Step 5:** Sugerir commit `feat(api): alerta de custo de IA para a equipe`.

### Task A9: Script de convite da equipe — CRÍTICA

**Files:** Create `apps/api/src/scripts/internal-invite.ts`; Modify `package.json` da raiz (`"internal:invite"`); Test `apps/api/src/scripts/internal-invite.int.test.ts`.

**Interfaces — Produces:** `inviteInternalStaff(deps, { email, name }): Promise<"created" | "existing">` — recusa e-mail fora de `INTERNAL_STAFF_EMAILS`; cria o usuário sem vínculo se não existir (mesmo caminho de INSERT do `app_auth`); manda o link de definir senha do fluxo da F1c (DD-27). Recusa `NODE_ENV=production` sem `--confirm`.

- [ ] **Step 1:** Testes: e-mail fora da lista → erro; novo → `created` e um e-mail de link; existente → `existing`, sem duplicar usuário. **Step 2:** FAIL. **Step 3:** Implementar. **Step 4:** `pnpm --filter @app/api exec vitest run internal-invite` → PASS.
- [ ] **Step 5:** Sugerir commit `feat(api): script de convite da equipe interna`.

### Task A10: Login em dois passos e rota da equipe no web — CRÍTICA

**Files:** Modify `apps/web/features/auth/login-form.tsx` (136, 152), `apps/web/features/auth/auth-client.ts:32-36` (`verifyTotp`, `verifyBackupCode`), `apps/web/lib/navigation.ts` (link "Painel interno" condicionado a `internalStaff`), o redirecionamento de `/` (estado `internal` → `/interno`), `apps/web/proxy.ts` (`/interno` exige cookie), `apps/web/e2e/routes.ts` e a tabela de rotas do `apps/web/CLAUDE.md`; Test `apps/web/features/auth/login-form.test.tsx`.

- [ ] **Step 1:** Testes: resposta `{ twoFactorRedirect: true }` mostra o passo "Código do app autenticador" (6 caixas da F1) e "Usar código de reserva"; código errado mostra texto fixo e não mostra a mensagem bruta da API; sucesso segue `safeNext`. Login por código no e-mail não muda.
- [ ] **Step 2:** FAIL. **Step 3:** Implementar. **Step 4:** `pnpm --filter @app/web test login-form` → PASS.
- [ ] **Step 5:** Sugerir commit `feat(web): segundo passo do login`.

### Task A11: Casca do `/interno` e ativação do segundo fator — CRÍTICA

**Files:** Create `apps/web/app/(internal)/interno/layout.tsx`, `apps/web/app/(internal)/interno/ativar/page.tsx`, `apps/web/features/internal/internal-api.ts`, `use-internal.ts`, `activate-two-factor.tsx`; Test `apps/web/features/internal/activate-two-factor.test.tsx`.

**Interfaces — Consumes:** schemas da A2. **Produces:** `createInternalApi(api)` com `me()`, `accounts(p)`, `account(id)`, `usage(month)`, `health()`, `alerts(month)`; chaves de query `["internal", ...]` (não é dado de um tenant; nunca `tenantKey`).

Casca: menu Contas, Custos, Saúde, Alertas (Indicações na F10c); `me()` 403 `internal_second_factor_required` → tela "Entre com senha e app autenticador" com link para sair e entrar de novo; `forbidden` → 404 visual. Ativar: senha → QR (componente do `/bem-vindo`) + chave em texto → código → códigos de reserva com "Copiar" → "Sair e entrar de novo" (C22).

- [ ] **Step 1:** Testes: fluxo de ativação mostra QR e chave, exige código, mostra os códigos de reserva uma vez e termina chamando sair; 403 de segundo fator mostra o texto e não monta o menu.
- [ ] **Step 2:** FAIL. **Step 3:** Implementar. **Step 4:** `pnpm --filter @app/web test activate-two-factor` → PASS.
- [ ] **Step 5:** Sugerir commit `feat(web): casca do painel interno e ativação do 2FA`.

### Task A12: Telas de contas, custos, saúde e alertas — NATIVA

**Files:** Create `apps/web/app/(internal)/interno/page.tsx`, `contas/[id]/page.tsx`, `custos/page.tsx`, `saude/page.tsx`, `alertas/page.tsx`, `apps/web/features/internal/{accounts,account-detail,usage,health,alerts}-screen.tsx`; Tests ao lado.

Regras: a tela só formata (`formatUsdMicros`, `formatInstant`, `formatPermille`); média `null` é "—"; totais do servidor; mês e busca na URL; tabela no computador e cartões no celular; texto de erro por código.

- [ ] **Step 1:** Testes: "os totais são os do servidor" (total ≠ soma das linhas); média nula mostra "—"; falha mostra horário, tipo, empresa, código; marcador de alerta na conta.
- [ ] **Step 2:** FAIL. **Step 3:** Implementar. **Step 4:** `pnpm --filter @app/web test internal` → PASS.
- [ ] **Step 5:** Sugerir commit `feat(web): telas de leitura do painel interno`.

### Task A13: API falsa e E2E do painel interno — NATIVA

**Files:** Create `apps/web/e2e/fake-internal.mjs`, `apps/web/e2e/internal.spec.ts`; Modify a composição da API falsa e `apps/web/e2e/routes.ts`. Personas: equipe com 2FA, equipe sem 2FA (403 `internal_second_factor_required`), usuário comum (403 `forbidden`).

- [ ] **Step 1:** Spec: login em dois passos; contas com busca; custos do mês com média "—"; saúde com falha sem conteúdo; celular sem rolagem horizontal; axe sem violação.
- [ ] **Step 2:** `pnpm --filter @app/web exec playwright test internal --project="Desktop Chrome"` e `--project="Mobile Chrome"` → PASS.
- [ ] **Step 3:** Sugerir commit `test(web): e2e do painel interno`.

### Task A14: Fechamento da F10a — NATIVA

- [ ] Nível 3 (houve migration, config e contrato): `pnpm typecheck && pnpm lint && pnpm test && pnpm test:int` e `CI=true pnpm --filter @app/web test:e2e`.
- [ ] Revisão final Opus sobre o diff das CRÍTICAS A2 a A11 (lista da `classes-e-modelos.md`, com foco em sessão sem 2FA e GRANT largo).
- [ ] `painel.md`: F10 "F10a feita"; `andamento.md` e `pendencias.md`: pendências novas (migration 0033, `ALTER ROLE`, variáveis, `pnpm internal:invite`, roteiro); propor regras/skills do que repetiu.
- [ ] Roteiro à mão em `docs/planos/f10-roteiro.md` (parte A: convite, ativar 2FA no celular, login em dois passos, login por código barrado no `/interno`, custos com dados do `dev:chat`). Não bloqueia.
- [ ] Sugerir commit `docs(planos): F10a feita`.

## Verificação (fim da etapa)

- Nível 3 em cada fechamento (A14, B11, C6), com `pnpm test:int` e o E2E inteiro.
- Prova do antiobjetivo: testes de banco das A4 e B1 conectados como `app_internal` (`permission denied` no conteúdo; 0 linhas sem autorização).
- À mão (`f10-roteiro.md`, não bloqueia): ativar 2FA com o app do celular, login em dois passos, `/interno` recusado após login por código, custo do mês com mensagens do `pnpm dev:chat`, alerta ao forçar limite baixo, autorizar/revogar como dono.
