# E12a: consultas pelo WhatsApp (RESUMO e MEUS_LANCAMENTOS) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** O colaborador pergunta pelo WhatsApp (atalho fixo ou pergunta livre, por texto ou áudio) e recebe RESUMO ou MEUS_LANCAMENTOS calculados pelo banco, no recorte do seu papel, dentro da cota mensal.

**Architecture:** Os atalhos viram uma rota nova de `decideRoute`, sem IA. A extração ganha a intenção `query`; quando ela aparece, um interpretador novo (`packages/ai`, tool use) devolve a consulta e os parâmetros simbólicos. O core resolve período, unidades e permissão e formata o texto; o banco soma por uma porta nova (`WhatsappQueryStore`), implementada em `packages/db` dentro de `withTenant`. O handler fica em `apps/api/src/modules/queries/`.

**Tech Stack:** TypeScript strict, Zod, Drizzle + drizzle-kit, Vitest + Testcontainers, `@anthropic-ai/sdk` (tool use), Biome.

**Spec:** `docs/superpowers/specs/2026-12-02-e12-consultas-whatsapp-design.md` (decisão DD-45; regras em `docs/requisitos.md` RF20, RF21.R3, RF06).

## Global Constraints

- Dinheiro em centavos inteiros; formatação só com `formatBRL` (RNF13). A IA nunca devolve número de valor nem data calculada (RF20.R1).
- Toda leitura e escrita de dado de empresa dentro de `withTenant`; tabela nova com `tenant_id`, RLS e teste de isolamento (RNF02).
- Sensível falha fechado: só `sensitiveExpression(...)` de `packages/db/src/entry-reader.ts` (`.claude/rules/sensivel-falha-fechado.md`).
- Nunca logar texto da mensagem, da pergunta nem valores.
- Cota: `WHATSAPP_QUERIES_PER_MONTH = 300`, comentário `[PROVISÓRIO – P03]`. Textos de resposta com `[PROVISÓRIO – P08]`.
- Semana de segunda a domingo; "hoje" no fuso da unidade atual (`CatalogUnit.timezone`, padrão `America/Sao_Paulo`); mês da cota pelo calendário de `America/Sao_Paulo`.
- Resposta com no máximo 12 linhas; primeira linha diz período (`dd/mm a dd/mm`) e unidade(s) (RF20.Obs1, Obs2).
- Textos fixos (copiar exatamente):
  - `NO_REPORT_ACCESS_TEXT = "Você não tem acesso a resumos pelo WhatsApp. Peça ao dono da conta, se precisar."`
  - `restrictedNotice = "Não inclui valores restritos."`
  - `quotaExceededText(link) = "As consultas pelo WhatsApp deste mês acabaram. Veja os números no painel: " + link + "."`
  - `MIXED_MESSAGE_HINT = "Para consultas, mande a pergunta numa mensagem separada."`
  - `UNIT_NOT_FOUND_TEXT = "Não encontrei essa unidade entre as suas. Diga o nome de uma delas ou mande \"geral\"."`
- Biome só nos arquivos tocados (`.claude/rules/biome-escopo.md`); testes direcionados (skill `testes-direcionados`).

## Review Focus

1. **Reprocessamento do job depois da resposta enviada:** não chama IA de novo, não responde duas vezes e não conta duas vezes na cota. Teste na Task 8 (`reprocessar a consulta não repete resposta nem cota`).
2. **Gerente sem VER_FOLHA com lançamento sem categoria e com categoria de outra empresa no período:** sem categoria entra no total; categoria que a junção não traz fica fora (falha fechado). Teste na Task 5 (`excludeSensitive trata categoria ausente como sensível`).
3. **"Mês até hoje" em 31/03 e em 29/02:** o trecho anterior termina no último dia de fevereiro, sem estourar a data. Teste na Task 1.
4. **Unidade citada que existe na empresa mas não é de acesso:** mesma resposta de unidade desconhecida, sem revelar que existe. Teste na Task 2.
5. **Lançador com CONSULTAR_RELATORIOS_WHATSAPP pedindo "geral":** soma só as unidades de acesso dele, e a resposta não oferece folha. Teste na Task 2 e na Task 8.

---

### Task 1: Período da consulta e comparação (core)

**Files:**
- Create: `packages/core/src/reports/query-period.ts`
- Test: `packages/core/src/reports/query-period.test.ts`
- Modify: `packages/core/src/reports/index.ts` (exportar)

**Interfaces:**
- Consumes: `Period`, `BusinessDate`, `comparisonPeriod` de `packages/core/src/contracts/period.ts`.
- Produces:
  - `type QueryPeriodRef = { kind: "today" | "yesterday" | "this_week" | "last_week" | "this_month" | "last_month" | "unspecified" } | { kind: "month"; month: number; year: number | null } | { kind: "range"; from: BusinessDate; to: BusinessDate }`
  - `QueryPeriodRefSchema` (Zod, mesma forma; `month` 1..12; `range` com `from <= to`)
  - `resolveQueryPeriod(ref: QueryPeriodRef, today: BusinessDate): { period: Period; comparison: Period } | { kind: "future" }`

- [ ] **Step 1: Write the failing tests** (`today` = `"2026-12-15"`, terça)
  - `today` → `{ period: 15/12..15/12, comparison: 14/12..14/12 }`
  - `this_week` → `14/12..15/12`, comparação `07/12..08/12`
  - `this_month` e `unspecified` → `01/12..15/12`, comparação `01/11..15/11`
  - `yesterday` → `14/12`, comparação `13/12`; `last_week` → `07/12..13/12`, comparação `30/11..06/12`; `last_month` → `01/11..30/11`, comparação `01/10..31/10`
  - `month` `{9, null}` → `2026-09-01..2026-09-30`; `month` `{12, null}` em 15/12 → dezembro de 2026 até 15/12 (mês corrente vira "até hoje"); `month` `{1, null}` em 15/12 → janeiro de 2026 (o mais recente não futuro); `month` `{1, 2027}` → `{ kind: "future" }`
  - `range` `01/10..10/10` → comparação `21/09..30/09` (`previous_period`); `range` com `to` depois de hoje é cortado em hoje; `from` depois de hoje → `future`
  - Fim de mês: em `"2027-03-31"`, `this_month` compara com `2027-02-01..2027-02-28`; em `"2028-03-31"`, com `..2028-02-29`; em `"2026-12-31"`, `this_month` compara com `01/11..30/11`
  - Semana que cruza o mês: em `"2026-12-02"` (quarta), `this_week` = `30/11..02/12`

- [ ] **Step 2: Run** `pnpm --filter @app/core exec vitest run src/reports/query-period.test.ts`. Expected: FAIL (módulo não existe).

- [ ] **Step 3: Implement `resolveQueryPeriod` in `query-period.ts`**
  "Mesmo trecho anterior" de um período até hoje: mesmo número de dias a partir do início do período anterior do mesmo tipo, com o fim limitado ao último dia daquele período. Use os auxiliares de data já existentes em `contracts/period.ts` (exporte de lá o que faltar, sem duplicar).

- [ ] **Step 4: Run the test.** Expected: PASS.

- [ ] **Step 5: Commit** `feat(core): período e comparação das consultas do WhatsApp`

---

### Task 2: Consulta escolhida, unidades e permissão (core)

**Files:**
- Create: `packages/core/src/reports/whatsapp-query.ts`
- Test: `packages/core/src/reports/whatsapp-query.test.ts`
- Modify: `packages/core/src/reports/index.ts`

**Interfaces:**
- Consumes: `QueryPeriodRefSchema` (Task 1); `can`, `Actor` (`permissions`); `senderToActor`, `accessibleUnitIds`, `SenderMembership` (`conversation/sender.ts`); `CatalogSnapshot`, `normalizeName` (`entry/catalog.ts`).
- Produces:
  - `type QueryUnitRef = { kind: "current" } | { kind: "all" } | { kind: "named"; name: string }`
  - `WhatsappQuerySchema` (Zod) e `type WhatsappQuery = { query: "summary" | "my_entries"; period: QueryPeriodRef; unit: QueryUnitRef }`
  - `type QueryUnits = { kind: "ok"; unitIds: readonly string[]; label: string } | { kind: "not_found" } | { kind: "ambiguous"; options: readonly string[] }`
  - `resolveQueryUnits(input: { ref: QueryUnitRef; catalog: CatalogSnapshot; currentUnitId: string | null; accessibleIds: readonly string[] }): QueryUnits`
  - `type QueryAccess = { kind: "allowed"; canSeePayroll: boolean } | { kind: "denied" }`
  - `whatsappQueryAccess(actor: Actor, query: WhatsappQuery["query"], unitIds: readonly string[]): QueryAccess`

- [ ] **Step 1: Write the failing tests**
  - `resolveQueryUnits`: `current` com unidade atual de acesso → `[atual]` e rótulo com o nome; `all` → todas de acesso e rótulo `"todas as unidades"` (com uma só de acesso, o nome dela); `named` casando nome ou apelido, sem acento e caixa → a unidade; nome de unidade da empresa **fora** do acesso → `not_found` (igual a nome inexistente); nome que casa duas de acesso → `ambiguous` com os dois nomes; unidade inativa de acesso continua consultável.
  - `whatsappQueryAccess`: dono `summary` → `allowed, canSeePayroll: true`; gerente sem VER_FOLHA → `allowed, false`; gerente com VER_FOLHA → `true`; lançador sem CONSULTAR_RELATORIOS_WHATSAPP `summary` → `denied`; lançador com a permissão em unidade de acesso → `allowed, false`; mesmo lançador com uma unidade fora → `denied`; `my_entries` → `allowed` para os três papéis.
  - `WhatsappQuerySchema` recusa `query` desconhecida e `month: 13`.

- [ ] **Step 2: Run** `pnpm --filter @app/core exec vitest run src/reports/whatsapp-query.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement** em `whatsapp-query.ts`. `summary` exige `can(actor, "report:whatsapp", { unitId })` em cada unidade; `canSeePayroll` = `can(actor, "entry:view", { categoryIsSensitive: true, isOwnEntry: true })` (a mesma conta de `reportScopeFor`). `my_entries` não exige `report:whatsapp`.

- [ ] **Step 4: Run the test.** Expected: PASS.

- [ ] **Step 5: Commit** `feat(core): unidades e permissão das consultas do WhatsApp`

---

### Task 3: Texto das respostas e cota (core)

**Files:**
- Create: `packages/core/src/reports/whatsapp-reply.ts`
- Test: `packages/core/src/reports/whatsapp-reply.test.ts`
- Modify: `packages/core/src/media/limits.ts` (constante da cota), `packages/core/src/reports/index.ts`

**Interfaces:**
- Consumes: `PeriodSums`, `computeIndicators`, `changeOf` (`reports/indicators.ts`); `formatBRL`; `Period`.
- Produces:
  - `WHATSAPP_QUERIES_PER_MONTH = 300` em `limits.ts`
  - `summaryText(input: { period: Period; comparison: Period; unitLabel: string; current: PeriodSums; previous: PeriodSums; restricted: boolean }): string`
  - `interface MyEntryLine { occurredOn: BusinessDate; description: string; type: "revenue" | "expense"; amountCents: number }`
  - `myEntriesText(input: { period: Period; unitLabel: string; lines: readonly MyEntryLine[]; totals: { count: number; revenueCents: number; expenseCents: number }; panelLink: string }): string`
  - as constantes de texto da seção Global Constraints e `quotaExceededText(link: string): string`
  - `MY_ENTRIES_MAX_LINES = 8`

- [ ] **Step 1: Write the failing tests**
  - `summaryText` com os números do exemplo do desenho (receita 4.821.000, deduções 293.040, despesas 3.100.415 centavos) produz exatamente as linhas do exemplo do desenho; com `restricted: false` não tem a linha de restritos; com `entryCount` 0 no atual → `"Nenhum lançamento de 01/12 a 15/12 no Restaurante Centro."`; período de um dia → `"Resumo de 15/12, …"`; anterior zero → variação omitida (sem "%" na linha do resultado); nunca mais de 12 linhas.
  - `myEntriesText`: com 3 lançamentos, 3 linhas mais totais e sem link; com 11, 8 linhas, totais dos 11 e `"e mais 3. Veja todos no painel: <link>"`; descrição longa cortada em 40 caracteres com "…".

- [ ] **Step 2: Run** `pnpm --filter @app/core exec vitest run src/reports/whatsapp-reply.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement.** Linhas do RESUMO: Receita = `grossRevenueCents`; Taxas e deduções; Despesas = operacionais; Resultado; todos de `computeIndicators` (não refaça conta). Variação do resultado por `changeOf`, em `x,y%` com sinal.

- [ ] **Step 4: Run the test.** Expected: PASS.

- [ ] **Step 5: Commit** `feat(core): textos das consultas do WhatsApp`

---

### Task 4: Atalhos, rota e intenção `query` (core)

**Files:**
- Modify: `packages/core/src/conversation/commands.ts`, `packages/core/src/conversation/routing.ts`, `packages/core/src/entry/extraction.ts`, `packages/core/src/entry/interpret.ts`, `packages/core/src/ports/ports.ts`
- Test: `commands.test.ts`, `routing.test.ts`, `extraction.test.ts`, `interpret.test.ts` (mesmas pastas)

**Interfaces:**
- Consumes: `WhatsappQuery`, `QueryPeriodRef` (Tasks 1 e 2); `PeriodSums`; `EntryScope`; `EntryListQuery`.
- Produces:
  - `parseSummaryShortcut(text: string): { period: "today" | "this_week" | "this_month"; all: boolean } | null`
  - `Route` ganha `{ kind: "summary_shortcut"; period: "today" | "this_week" | "this_month"; all: boolean }`, decidido logo depois de `parseCommand` e antes de correção e pergunta pendente
  - `OUTBOUND_PURPOSES` ganha `"report"`
  - `ExtractionResultSchema`: intenção `"query"` (sem lançamentos e sem pergunta) e campo obrigatório `also_asked_query: boolean` (só pode ser `true` com `register`)
  - `Interpretation` ganha `{ kind: "query" }`; a de `register` ganha `alsoAskedQuery: boolean`
  - Portas em `ports.ts`:
    - `interface QueryInterpreter { interpret(input: { text: string; units: readonly string[]; today: BusinessDate; onUsage?: (u: AiUsageRecord) => void }): Promise<Result<{ kind: "query"; query: WhatsappQuery } | { kind: "ask"; question: string }, ErrorOf<"ExtractionInvalid" | "LlmRefused">>> }`
    - `interface WhatsappQueryStore { periodSums(tenantId: string, input: { unitIds: readonly string[]; period: Period; excludeSensitive: boolean }): Promise<PeriodSums>; myEntries(tenantId: string, scope: EntryScope, query: EntryListQuery): Promise<{ rows: readonly MyEntryLine[]; totals: { count: number; revenueCents: number; expenseCents: number } }>; countSince(tenantId: string, since: Date): Promise<number>; record(input: { id: string; tenantId: string; userId: string; inboundMessageId: string; queryKind: "summary" | "my_entries" }): Promise<void> }`

- [ ] **Step 1: Write the failing tests**
  - `parseSummaryShortcut`: aceita "resumo de hoje", "Resumo hoje!", "resumo do dia", "resumo da semana", "resumo semana", "resumo do mês", "resumo mes", cada um com " geral" no fim (`all: true`); recusa "resumo", "resumo de ontem", "me manda o resumo de hoje".
  - `decideRoute`: atalho vira `summary_shortcut` mesmo com pergunta pendente aberta; comando (`ajuda`) continua ganhando; áudio nunca é atalho.
  - `ExtractionResultSchema`: `query` com `entries` vazio e `question` nulo passa; `query` com lançamento ou pergunta falha; `also_asked_query: true` com `out_of_scope` falha; sem o campo falha.
  - `interpretExtraction`: `query` → `{ kind: "query" }`; `register` com `also_asked_query: true` → `alsoAskedQuery: true`.

- [ ] **Step 2: Run** `pnpm --filter @app/core exec vitest run src/conversation src/entry`. Expected: FAIL nos casos novos.

- [ ] **Step 3: Implement.** Atualize os testes antigos que montam `ExtractionResult` para incluir `also_asked_query: false` (e os de `packages/ai` e `apps/api` que quebrarem no typecheck).

- [ ] **Step 4: Run** `pnpm --filter @app/core exec vitest run` e `pnpm --filter @app/core typecheck`. Expected: PASS.

- [ ] **Step 5: Commit** `feat(core): atalhos de resumo, intenção de consulta e portas`

---

### Task 5: Banco: tabela da cota, propósito `report` e somas sem sensível

**Files:**
- Modify: `packages/db/schema/messages.ts` (tabela `whatsappQueries`; índice único de `outbound_messages` passa a incluir `'report'`), `packages/db/src/report-reader.ts`
- Create: `packages/db/migrations/0026_whatsapp_queries.sql` (gerada), `packages/db/src/whatsapp-query-store.ts`
- Modify: `packages/db/src/index.ts`
- Test: `packages/db/test/whatsapp-query-store.int.test.ts`, `packages/db/test/report-reader.int.test.ts`, `packages/db/test/isolation.int.test.ts`

**Interfaces:**
- Consumes: porta `WhatsappQueryStore` (Task 4); `entryReader.list` e `entryReader.totals`; `sensitiveExpression`.
- Produces: `reportReader.periodSums(tx, scope, period, options?: { excludeSensitive?: boolean })`; `createWhatsappQueryStore(db: Database): WhatsappQueryStore`.
- Tabela `whatsapp_queries`: `id` uuid PK, `tenant_id`, `user_id` (FK users), `inbound_message_id` (FK composta com `inbound_messages`, **único**), `query_kind` text com `oneOf(['summary','my_entries'])`, `created_at`; índice `(tenant_id, created_at)`; `tenantIsolation`; só acrescenta (`appendOnly`).

- [ ] **Step 1: Write the failing tests**
  - `report-reader`: com os fixtures de `report-fixtures.ts`, `excludeSensitive: true` tira das somas os lançamentos de categoria sensível; mantém o sem categoria; `excludeSensitive trata categoria ausente como sensível` (lançamento apontando para categoria que a junção não traz fica fora). Reconciliar com SQL independente pela conexão admin com `tenant_id` explícito, contra valores esperados escritos à mão.
  - `whatsapp-query-store`: `record` duas vezes com o mesmo `inboundMessageId` grava uma linha (sem erro); `countSince` conta só a empresa e só a partir de `since`; `myEntries` do lançador traz só os dele; do dono com `createdBy` = ele traz só os dele.
  - `isolation`: `whatsapp_queries` entra na lista de tabelas com RLS testadas.

- [ ] **Step 2: Run** `pnpm --filter @app/db exec vitest run test/whatsapp-query-store.int.test.ts test/report-reader.int.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement.** Edite o schema; rode `pnpm db:generate`, revise o SQL (check de `purpose` com `'report'`, índice parcial, RLS e grants iguais às tabelas irmãs) e renomeie para `0026_whatsapp_queries.sql`. `record` usa `on conflict (inbound_message_id) do nothing`. `excludeSensitive` acrescenta `and not ${sensitiveExpression("e","c")}` ao `where`.

- [ ] **Step 4: Run** os testes do Step 2, o `isolation.int.test.ts` e `pnpm db:migrate`. Expected: PASS.

- [ ] **Step 5: Commit** `feat(db): cota de consultas do WhatsApp e somas sem sensível`

---

### Task 6: Interpretador de consulta e prompt da extração (`packages/ai`)

**Files:**
- Modify: `packages/ai/src/claude/llm-client.ts` (método de tool use), `packages/ai/src/extraction/prompt.ts` (intenção `query` e `also_asked_query`), `packages/ai/src/testing.ts`, `packages/ai/src/index.ts`
- Create: `packages/ai/src/query/query-prompt.ts`, `packages/ai/src/claude/claude-query-interpreter.ts`
- Test: `packages/ai/src/claude/claude-query-interpreter.test.ts`, `packages/ai/src/extraction/prompt.test.ts`

**Interfaces:**
- Consumes: porta `QueryInterpreter`, `WhatsappQuerySchema`, `QueryPeriodRefSchema` (Tasks 2 e 4); `llmUsageRecord`.
- Produces:
  - `LlmClient.chooseTool(request: { model: string; system: readonly PromptBlock[]; messages: readonly LlmMessage[]; tools: readonly { name: string; description: string; schema: z.ZodType }[] }): Promise<{ stopReason: string | null; toolName: string | null; input: unknown; usage: TokenUsage }>`, com `tool_choice: { type: "any" }` e esquema JSON gerado do Zod
  - `createClaudeQueryInterpreter(deps: { llm: LlmClient; model: string }): QueryInterpreter`. Ferramentas: `resumo`, `meus_lancamentos` (entrada: `period`, `unit`) e `perguntar` (entrada: `question`)
  - `createFakeQueryInterpreter(script)` em `testing.ts`, no mesmo estilo de `createFakeEntryExtractor`

- [ ] **Step 1: Write the failing tests** (com `createFakeLlmClient` estendido para `chooseTool`)
  - ferramenta `resumo` com `period: { kind: "last_month" }, unit: { kind: "all" }` → `{ kind: "query", query: { query: "summary", … } }`
  - ferramenta `perguntar` → `{ kind: "ask", question }`
  - entrada inválida (por exemplo `month: 13`) → `ExtractionInvalid`; `stopReason: "refusal"` → `LlmRefused`
  - um registro de uso por chamada em `onUsage`, inclusive na falha
  - `prompt.test.ts`: o system da extração cita a intenção `query` e o campo `also_asked_query`; o prompt do interpretador lista as unidades recebidas e a data de hoje, e proíbe calcular valores.

- [ ] **Step 2: Run** `pnpm --filter @app/ai exec vitest run src/claude src/extraction`. Expected: FAIL.

- [ ] **Step 3: Implement.** Sem nova tentativa nem escalada para o Sonnet nesta etapa (consulta inválida vira "não entendi"). Modelo: o mesmo `models.default` da extração.

- [ ] **Step 4: Run the tests** e `pnpm --filter @app/ai typecheck`. Expected: PASS.

- [ ] **Step 5: Commit** `feat(ai): interpretador de consultas e intenção de consulta na extração`

---

### Task 7: Handler das consultas (`apps/api`)

**Files:**
- Create: `apps/api/src/modules/queries/query-handlers.ts`
- Test: `apps/api/src/modules/queries/query-handlers.test.ts`

**Interfaces:**
- Consumes: Tasks 1 a 4 (`resolveQueryPeriod`, `resolveQueryUnits`, `whatsappQueryAccess`, textos, `WHATSAPP_QUERIES_PER_MONTH`, portas); `entryScopeFor`; `RouteContext`; `EntryStore` (`loadCatalog`, `hasOutbound`, `recordAiUsage`, `register` para abrir pergunta); `Clock`.
- Produces:
  - `createQueryHandlers(deps: { store: EntryStore; queries: WhatsappQueryStore; interpreter: QueryInterpreter; clock: Clock; newId: () => string; appUrl: string; logger: JobLogger }): { shortcut(context: RouteContext, input: { period: "today" | "this_week" | "this_month"; all: boolean }): Promise<void>; freeForm(context: RouteContext, input: { text: string; usage: AiUsageRecord[]; pending?: PendingQuestionRecord }): Promise<void> }`

Ordem em `freeForm` (e em `shortcut`, sem o passo da IA): já existe outbound `report` desta mensagem → sai; cota do mês ≥ 300 → `quotaExceededText` (`notice`) e grava o uso da extração; interpretador (uso acumulado em `usage`); `ask` → abre pergunta pendente com `draft: { originalText }` (como o ramo `unclear` de `entry-handlers.ts`) e responde `question`; unidades (`not_found` → `UNIT_NOT_FOUND_TEXT`; `ambiguous` → pergunta pendente listando as opções); acesso negado → `NO_REPORT_ACCESS_TEXT`; período `future` → pergunta pendente pedindo outro período; calcula; `record` na cota; responde com propósito `report`. O uso de IA é gravado em todos os ramos.

- [ ] **Step 1: Write the failing tests** (portas falsas, sem banco)
  - atalho não chama interpretador e responde `report`
  - cota em 300 → texto da cota e nenhuma chamada ao interpretador
  - lançador sem permissão pedindo resumo → `NO_REPORT_ACCESS_TEXT`, sem `record`
  - `ask` → pergunta pendente aberta e resposta `question`, sem `record`
  - `reprocessar a consulta não repete resposta nem cota`: com outbound `report` já existente, nenhuma chamada a interpretador, `record` ou `reply`
  - gerente sem VER_FOLHA → `periodSums` chamado com `excludeSensitive: true` e texto com a linha de restritos
  - "hoje" usa o fuso da unidade atual (`clock.today` recebe o `timezone` dela)

- [ ] **Step 2: Run** `pnpm --filter @app/api exec vitest run src/modules/queries`. Expected: FAIL.

- [ ] **Step 3: Implement.** Link do painel: `${appUrl}/lancamentos?from=AAAA-MM-DD&to=AAAA-MM-DD` (confira os nomes dos parâmetros que `apps/web` lê na lista; ajuste se forem outros).

- [ ] **Step 4: Run the test.** Expected: PASS.

- [ ] **Step 5: Commit** `feat(api): respostas das consultas pelo WhatsApp`

---

### Task 8: Ligação no fluxo, ajuda e testes de integração (`apps/api`)

**Files:**
- Modify: `apps/api/src/modules/inbound/route-inbound.ts` (rota `summary_shortcut`, handler novo em `RouteHandlers`), `apps/api/src/modules/entries/entry-handlers.ts` (`interpretation.kind === "query"` delega a `freeForm`; `alsoAskedQuery` acrescenta `MIXED_MESSAGE_HINT` à confirmação; `handleText` sai cedo se já existe outbound `report` da mensagem), `apps/api/src/modules/inbound/messages.ts` (`helpText` com os atalhos e o exemplo "quanto vendi ontem?"; o lançador sem a permissão vê só "o que eu lancei hoje?"), `apps/api/src/composition.ts` (interpretador real, `createWhatsappQueryStore`, `APP_URL`)
- Test: `apps/api/test/whatsapp-queries.int.test.ts`, `apps/api/src/modules/inbound/route-inbound.test.ts`

**Interfaces:**
- Consumes: `createQueryHandlers` (Task 7); `createWhatsappQueryStore` (Task 5); `createClaudeQueryInterpreter`, `createFakeQueryInterpreter` (Task 6).
- Produces: `RouteHandlers.summaryShortcut(context, input)`; `EntryHandlerDeps.queries: ReturnType<typeof createQueryHandlers>`; `helpText(supportContact: string | undefined, options: { canQueryReports: boolean }): string`, com `canQueryReports` = `can(senderToActor(sender), "report:whatsapp")`.

- [ ] **Step 1: Write the failing integration tests** (Testcontainers, extrator e interpretador falsos, duas empresas)
  - **CA02:** gerente sem VER_FOLHA, "resumo do mês" → despesas sem folha e a linha de restritos; números iguais a SQL independente (CA05)
  - **CA03:** lançador sem a permissão, "o que eu lancei hoje?" (interpretador → `my_entries`) → só os dele; "quanto vendemos hoje?" (→ `summary`) → `NO_REPORT_ACCESS_TEXT`
  - **CA04:** pergunta sem período → primeira linha com `01/12 a <hoje>`
  - atalho não grava `ai_usage`; pergunta livre grava duas linhas de uso na mesma mensagem
  - mensagem mista grava o lançamento e a confirmação termina com `MIXED_MESSAGE_HINT`
  - `reprocessar a consulta não repete resposta nem cota` (rodar o job duas vezes)
  - lançador com CONSULTAR_RELATORIOS_WHATSAPP e "resumo do mês geral" soma só as unidades de acesso dele
  - a outra empresa nunca aparece na soma nem na cota

- [ ] **Step 2: Run** `pnpm --filter @app/api exec vitest run test/whatsapp-queries.int.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement** a ligação.

- [ ] **Step 4: Run** os testes novos, `route-inbound.test.ts`, `entries-flow.int.test.ts` e `route-inbound.int.test.ts`. Expected: PASS.

- [ ] **Step 5: Commit** `feat(api): consultas pelo WhatsApp no fluxo de mensagens`

---

### Task 9: Evals

**Files:**
- Modify: `packages/ai/src/evals/dataset.ts` (intenção `query` e categoria `"query"`), `packages/ai/src/evals/dataset.jsonl`, `packages/ai/src/evals/score.ts`
- Create: `packages/ai/src/evals/query-dataset.jsonl`, `packages/ai/src/evals/query-run.ts` (ou um modo no `run.ts`), `packages/ai/src/evals/query-baseline.json` (depois da primeira rodada)
- Test: `packages/ai/src/evals/evals.test.ts`

- [ ] **Step 1: Write the failing tests** (sem rede): o dataset aceita `intent: "query"` e `also_asked_query`; o dataset de consultas valida `expected` com `WhatsappQuerySchema`; o placar de consulta acerta com consulta, período e unidade iguais e erra se um dos três difere.

- [ ] **Step 2: Run** `pnpm --filter @app/ai exec vitest run src/evals`. Expected: FAIL.

- [ ] **Step 3: Implement** e escreva os casos: na extração, pelo menos 8 consultas ("quanto vendi ontem?", "como foi a semana passada no Centro?", "o que eu lancei hoje?"…), 3 mistos e 4 lançamentos parecidos com pergunta ("quanto foi o gás? 120"); nas consultas, pelo menos 15 casos cobrindo todos os `kind` de período e os três de unidade. `EVAL_TODAY` continua `2026-10-30`.

- [ ] **Step 4: Run** os testes. Expected: PASS. **Não rode o eval real** (gasta crédito): ele fica para o Luís, com o comando `pnpm --filter @app/ai eval`.

- [ ] **Step 5: Commit** `test(ai): casos de consulta nos evals`

---

### Task 10: Fechamento da etapa

**Files:**
- Modify: `docs/planos/canal-whatsapp.md` (E12a feita, E12b próxima), `docs/planos/andamento.md`, `docs/planos/pendencias.md`, `docs/escopo-por-fase.md` (RF20 e RF21 com `[~]`), `docs/planos/guia-testes-manuais.md` (roteiro das consultas no `pnpm dev:chat`), `CLAUDE.md` (Estado atual)

- [ ] **Step 1:** `pnpm typecheck && pnpm lint && pnpm test` e as suítes de integração de `db` e `api` (gatilho: schema e contrato compartilhado). Expected: tudo verde.
- [ ] **Step 2:** Atualize os documentos. Pendências novas: rodar os evals (Luís); aviso de 80% da cota (F9 ou F10); roteiro à mão do `dev:chat`.
- [ ] **Step 3:** Siga o "Fechamento de etapa" do plano do canal (propor, sem criar, regras e skills do que repetiu).
- [ ] **Step 4: Commit** `docs: E12a feita`
