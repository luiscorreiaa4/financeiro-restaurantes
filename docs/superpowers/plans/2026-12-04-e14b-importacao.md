# E14b: base da importação — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: `superpowers:subagent-driven-development` (ou `superpowers:executing-plans`). Passos com checkbox (`- [ ]`). Testes pela skill `testes-direcionados`; Biome só nos arquivos tocados (`biome-escopo.md`). **Nunca commitar sem o Luís pedir**: o último passo de cada tarefa é sugerir a mensagem.

**Goal:** planilha XLSX/CSV de lançamentos ou relatório de vendas, enviada pela API ou pelo WhatsApp, vira um lote com prévia, confirmação, duplicidade ignorada e desfazer de 30 dias; XML pelo painel entra como importação.
**Architecture:** `imports` + `import_rows`; jobs `analyze-import` e `apply-import` (pg-boss, DLQ); leitura e interpretação puras no core; `ColumnMapper` por IA; rotas `/api/imports*` com corpo binário.
**Tech Stack:** as da E14a + `fflate` (já existe).
**Spec:** desenho da E14; RF35; DD-14, DD-48.
**Depende de:** E14a.

Classes: **HAIKU** (mecânica, nomes fixados aqui), **NATIVA** (Sonnet sem subagente), **CRÍTICA** (subagent-driven com revisor: RLS, permissões, dinheiro, sensível, interface usada por várias tarefas).

## Global Constraints (valem para os três planos; copiar no topo de cada arquivo)

- Dinheiro em centavos inteiros; texto → centavos só por `decimalTextToCents` (novo) ou `parseBRLInput`; nunca `Number()`/`parseFloat` em valor (RNF13). Arredondamento meio-para-cima.
- Arquivo até **10 MB** (RF35 campo Arquivo; RF31.Obs3) → `DOCUMENT_MAX_BYTES`.
- Situações da importação: ANALISANDO, AGUARDANDO_CONFIRMACAO, IMPORTANDO, CONCLUIDA, FALHOU, DESFEITA (RF35) = `analyzing, awaiting_confirmation, importing, completed, failed, undone`.
- Tipos (RF35.R1 + DD-48): `spreadsheet_entries, bank_statement, sales_report, nfe_xml`.
- Nada é gravado sem confirmação (RF35.R3), exceto `nfe_xml` (DD-48).
- Desfazer: até **30 dias** de `completed_at`, todos os lançamentos para a lixeira (RF35.Obs1).
- Duplicidade: (data, valor, descrição) contra lançamentos existentes, ignorada por padrão (RF35.Obs2); OFX também por FITID.
- Importar: Dono e Gerente (RF35.Obs3, matriz linha 243), ação `import:data`. XML: Dono, Gerente, Lançador `[PROVISÓRIO – P18]`.
- IA só mapeia colunas e classifica categorias; valores vêm do arquivo (RF35.R2, RF31.R7).
- Chave de acesso de 44 posições, única por empresa, venha por foto, WhatsApp ou importação (RF14.R2); competência = data de emissão (RF31 nota).
- Tolerância zero: 1 centavo de diferença na conciliação marca `amount_to_review` (DD-14).
- `[PROVISÓRIO – P19]` em constante única: janela de conciliação **3 dias**, diferença próxima **até 500 centavos**, **5.000 linhas** por importação.
- Canal de origem `import` para importação; `whatsapp` para XML pelo WhatsApp (RF12.R12, DD-48).
- Pedidos > 0 e só em receita (RF12.R22). Receita sem canal: canal padrão da unidade + `channel_to_review` (RF12.R9).
- Nunca logar conteúdo do arquivo, descrições, valores, CNPJ ou nomes (RNF11, regra 9 do CLAUDE.md).
- Sensível falha fechado em prévia, lista, duplicidade e conciliação (`sensivel-falha-fechado.md`).

## Review Focus
1. Mesmo job `apply-import` rodando duas vezes (ou dois workers) → nenhum lançamento a mais (Tarefa 6).
2. Gerente sem VER_FOLHA abre a prévia de importação do dono com linhas de folha → só contagens, sem linha nem total (Tarefa 7).
3. Duas linhas idênticas no arquivo e uma igual já lançada → só uma marcada duplicada (Tarefa 3).
4. XLSX com entrada que descompacta acima do limite → `failed` com `xlsx_too_large`, sem inflar (Tarefa 2).
5. Desfazer no dia 31 → 409 `undo_window_closed`; lançamento da importação já editado vai para a lixeira assim mesmo (Tarefa 7).

### Tarefa 1: Migration 0029 (`imports`, `import_rows`, origem por importação) — CRÍTICA (sonnet + revisor)
**Modify/Create:** `packages/db/schema/imports.ts` (tabelas do desenho; CHECKs pelos enums de `packages/core/src/imports/types.ts`), `packages/db/schema/entries.ts` (`import_id`, FK composta, único parcial `entries_import_position_unique (import_id, position) where import_id is not null`, `entries_origin_exclusive_check` = no máximo uma de `inbound_message_id`, `client_request_id`, `import_id`), `packages/db/schema/fiscal.ts` (`inbound_message_id` nulo, `import_id` + FK composta, CHECK exatamente um), `packages/db/migrations/0029_e14b_imports.sql` (FORCE RLS, políticas `app`; `import_rows` sem REVOKE de UPDATE: decisão por linha muda), `packages/db/test/fixtures.ts`, `packages/db/src/schema.test.ts` (contagem +2). **Create:** `packages/core/src/imports/types.ts` (`IMPORT_KINDS`, `IMPORT_STATUSES`, `IMPORT_ROW_STATUSES = ["ok","duplicate","error"]`, `IMPORT_DECISIONS = ["import","skip"]`, `IMPORT_MAX_ROWS = 5000 // [PROVISÓRIO – P19]`, `UNDO_WINDOW_DAYS = 30`), `status.ts` (`canTransition(from, to)`: analyzing→awaiting_confirmation|failed; awaiting_confirmation→analyzing|importing; importing→completed|failed; completed→undone).
**Testes:** meta-teste de isolamento cobre as duas; lançamento com `import_id` e `inbound_message_id` falha; `(import_id, position)` repetido → 23505; FK de outra empresa falha; `canTransition` tabela completa.
**Comando:** `pnpm --filter @app/db test:int` e `pnpm --filter @app/core exec vitest run src/imports` → verde. **Luís:** `pnpm db:migrate`.
- [ ] Sugerir commit `feat(db): tabelas de importação (migration 0029)`.

### Tarefa 2: Leitores de CSV e XLSX — NATIVA (sonnet)
**Create:** `packages/core/src/imports/decode.ts` (`decodeText(bytes): string`: BOM UTF-8; UTF-8 válido; senão Windows-1252), `csv.ts` (`parseCsv(text): string[][]`: separador `;`/`,`/tab pelo cabeçalho, aspas RFC 4180, CRLF), `apps/api/src/infra/xlsx/read-xlsx.ts` (`readXlsx(bytes, { maxUncompressedBytes }): Result<string[][], { code: "xlsx_invalid" | "xlsx_too_large" }>`: primeira aba de `xl/workbook.xml` + `_rels`, `sharedStrings`, `inlineStr`, célula por referência "C7" com buracos preenchidos por ""; números e datas seriais como texto da célula). Teto descompactado: `4 * DOCUMENT_MAX_BYTES`.
**Testes:** CSV com `;` e vírgula decimal; aspas com quebra de linha; Windows-1252 ("Açougue"); XLSX fixture (gerado com `write-excel-file` no próprio teste) devolve a grade; Review Focus 4 (zip com entrada declarada grande).
**Comando:** `pnpm --filter @app/core exec vitest run src/imports` e `pnpm --filter @app/api exec vitest run src/infra/xlsx` → verde.
- [ ] Sugerir commit `feat: leitores de CSV e XLSX`.

### Tarefa 3: Mapeamento, interpretação, duplicidade e preparo — CRÍTICA (sonnet + revisor)
**Create em `packages/core/src/imports/`:** `mapping.ts`, `interpret-row.ts`, `duplicates.ts`, `prepare-entry.ts`, `excel-date.ts` + testes.
**Interfaces:**
```ts
export const ColumnMappingSchema: z.ZodType<ColumnMapping>; // .strict()
export interface ColumnMapping { headerRow: number; columns: { date: number | null; description: number | null;
  amount: number | null; debit: number | null; credit: number | null; type: number | null; category: number | null;
  paymentMethod: number | null; salesChannel: number | null; supplier: number | null; orders: number | null; paidOn: number | null };
  direction: "by_sign" | "by_column" | "debit_credit" | "all_expense" | "all_revenue";
  dateOrder: "dmy" | "ymd" | "mdy"; decimalSeparator: "," | "." }
export type RowErrorCode = "invalid_date" | "empty_amount" | "zero_amount" | "invalid_amount" | "invalid_orders" | "orders_on_expense";
export type InterpretedRow =
  | { status: "ok"; occurredOn: BusinessDate; description: string; amountCents: number; direction: "revenue" | "expense";
      categoryName: string | null; paymentMethodId: string | null; salesChannelId: string | null; supplierName: string | null;
      orders: number | null; paidOn: BusinessDate | null; flags: EntryFlag[] }
  | { status: "error"; errorCode: RowErrorCode };
export function interpretImportRow(cells: readonly string[], mapping: ColumnMapping,
  ctx: { kind: ImportKind; catalog: CatalogSnapshot; unitDefaultChannelId: string | null }): InterpretedRow;
export function excelSerialToDate(serial: string): BusinessDate | null; // 1900, com o dia 60 fantasma
export function markDuplicates(rows: readonly { position: number; occurredOn: string; amountCents: number; description: string }[],
  existing: readonly { occurredOn: string; amountCents: number; description: string }[]): ReadonlySet<number>;
export function prepareImportEntry(row: ImportRowForApply, ctx: { catalog: CatalogSnapshot; unitId: string }): EntryDraft;
```
Regras: data aceita texto na ordem do mapeamento ou serial do Excel; valor por `decimalTextToCents`; direção pela regra; `sales_report` força receita; categoria por nome normalizado (nome e apelido) do catálogo, senão `categoryName: null` (a análise chama a IA); forma de pagamento por nome, senão "Não informada"; canal por nome, senão padrão + `channel_to_review`; duplicidade como multiconjunto com descrição por `normalizeName`; `prepareImportEntry` usa a mesma conta de taxa do `preparePanelCreate`, sem `old_date`, `possible_duplicate` quando a linha era `duplicate` e foi forçada.
**Testes:** RF35.CA01 em unidade (120 linhas geradas → 120 ok e soma igual); cada `RowErrorCode`; serial 45291 → 2023-12-31; Review Focus 3; venda com pedidos "0" → `invalid_orders`; taxa de cartão calculada igual ao painel.
**Comando:** `pnpm --filter @app/core exec vitest run src/imports` → verde.
- [ ] Sugerir commit `feat(core): interpretação e duplicidade de linhas importadas`.

### Tarefa 4: `ColumnMapper` e evals — NATIVA (sonnet)
**Create:** `packages/ai/src/claude/claude-column-mapper.ts`, `packages/ai/src/mapping/prompt.ts`, `packages/ai/src/evals/mapping-dataset.jsonl` (10 cabeçalhos reais de planilha de restaurante, inventados e anonimizados), ramo no `run.ts`. **Modify:** `ports.ts`, `index.ts`, `testing.ts`.
**Interface:** `ColumnMapper.suggest(input: { kind: ImportKind; header: readonly string[]; sample: readonly (readonly string[])[]; onUsage?: (r: AiUsageRecord) => void }): Promise<Result<ColumnMapping, { code: "mapping_failed" }>>`; saída validada por `ColumnMappingSchema`; índice fora do cabeçalho → `mapping_failed`.
**Testes:** fake LLM; índice inválido; uso registrado. **Evals (Luís):** `pnpm --filter @app/ai eval`.
- [ ] Sugerir commit `feat(ai): sugestão de mapeamento de colunas`.

### Tarefa 5: Repositório de importação — CRÍTICA (sonnet + revisor)
**Create:** `packages/db/src/import-repo.ts` + teste de integração. **Modify:** `packages/core/src/ports/ports.ts` (`ImportRepo`), `packages/db/src/index.ts`.
**Interface (`ImportRepo`):** `create(input)`, `findByClientRequest(tenantId, userId, clientRequestId)`, `findForActor(tenantId, importId, actor)` (devolve `{ summary, canSeeRows }`), `list(tenantId, actor, cursor)`, `claimForAnalysis(tenantId, importId)` / `claimForApply` (UPDATE guardado pela situação), `saveAnalysis(tenantId, importId, { mapping, mappingSource, rows, counts, errorCode })` (apaga e regrava `import_rows` só em `analyzing`), `setMapping(..., expectedVersion)`, `setDecision(..., position, decision)`, `confirm(..., expectedVersion, userId)`, `monthlyTotals(tenantId, importId)` (SQL, por mês e direção, só `decision = 'import'`), `rows(tenantId, importId, { status, cursor, limit })`, `existingForDuplicates(tenantId, actor, unitId, from, to)` (lançamentos ativos no recorte do ator, com `sensitiveExpression`, sem teto), `previousSameFile(tenantId, sha256)`, `apply(tenantId, importId, changes, newSuppliers)` (insere lançamentos e versões; ignora `(import_id, position)` existentes; contagens; `completed`), `entriesForUndo(tenantId, importId)`, `markUndone`, `markFailed(tenantId, importId, code)`.
**Testes:** cada método com duas empresas; `findForActor` com gerente sem VER_FOLHA (Review Focus 2); `existingForDuplicates` sem lançamento sensível invisível e sem lixeira; `apply` repetido não duplica (Review Focus 1, parte do banco); `setMapping` com versão velha → `false`.
**Comando:** `pnpm --filter @app/db test:int -- import-repo` → verde.
- [ ] Sugerir commit `feat(db): repositório de importação`.

### Tarefa 6: Filas e workers `analyze-import` e `apply-import` — CRÍTICA (sonnet + revisor; skill `novo-worker-pgboss`)
**Create:** `apps/api/src/modules/imports/queues.ts` (`ANALYZE_IMPORT_QUEUE = "analyze-import"`, `APPLY_IMPORT_QUEUE = "apply-import"`, payload `{ tenantId, importId }` em Zod), `analyze-import.ts`, `apply-import.ts`, `undo-import.ts`, `apps/api/src/infra/imports-queue.ts`, `imports-worker.ts`. **Modify:** `composition.ts`, `worker.ts`, `infra/pg-boss-queue.ts`.
**Análise:** `claimForAnalysis` → arquivo do `MediaStore` → planilha → grade (`readXlsx`/`parseCsv`) → linhas > `IMPORT_MAX_ROWS` → `failed` `too_many_rows` → mapeamento (usuário ou `ColumnMapper`; falha → `awaiting_confirmation` com `error_code: mapping_needed` e sem linhas) → `interpretImportRow` → `ItemCategorizer` nas descrições distintas sem categoria (falha → "Outras" + flag) → `markDuplicates` → `saveAnalysis`; uso de IA em `ai_usage` com `inbound_message_id` nulo.
**Gravação:** `claimForApply` → `prepareImportEntry` + `createEntry` (canal `import`, ator = quem confirmou) → `apply`.
**Testes (integração):** RF35.CA01 ponta a ponta (CSV de 120 linhas); RF35.CA02 (mesmo arquivo de novo → 120 `duplicate`, `decision: skip`); Review Focus 1 (dois workers, mesmo job); payload inválido → DLQ; falha do arquivo sumido → `failed` com código curto.
**Comando:** `pnpm --filter @app/api test:int -- imports` → verde.
- [ ] Sugerir commit `feat(api): análise e gravação de importações em fila`.

### Tarefa 7: Rotas `/api/imports*` e contrato — CRÍTICA (sonnet + revisor)
**Create:** `packages/core/src/contracts/imports.ts` (`.strict()`: resumo, linha, lista, corpos de PATCH/POST), `apps/api/src/http/imports/imports-routes.ts` + teste. **Modify:** `apps/api/src/app.ts` (`deps.imports`), `composition.ts`.
**Guards:** `requirePanelContext`, `requireTenantRoute`, `requirePermission("import:data")`; escrita + `requireWritable`. Upload: parser `application/octet-stream` só no plugin, `bodyLimit: DOCUMENT_MAX_BYTES`; `X-Client-Request-Id` obrigatório (UUID); `kind`, `unitId` (no recorte do ator), `fileName` na query; linha primeiro, enqueue depois, fila fora → `failed` + 503 `queue_unavailable` (padrão `fee-reapply-routes.ts`); repetição pela chave → 200; 23505 fora do `withTenant` (`escrita-idempotente.md`).
**XML pelo painel:** `kind=nfe_xml` troca o guard de permissão por `requirePermission("fiscal:send_xml")`, cria o lote (`importing`), chama `registerNfeXml` com origem `import` (a Tarefa 1 já deixou `fiscal_documents.import_id`; no port, `EntryRegistration.inboundMessageId` passa a `string | null` e ganha `importId?: string`, exatamente um dos dois; o `register` grava `entries.import_id` + `position` e `fiscal_documents.import_id`; teste de integração no `entry-store` para o ramo novo e para "os dois juntos" recusado) e responde 201 com o lote `completed`, ou 422 com o código e o lote `failed`; chave repetida → 409 `nfe_duplicate` com data e nome.
**Rotas e respostas:** as sete do desenho; 409 `stale_version`, `invalid_state`, `undo_window_closed`, `import_has_restricted`; 413 acima de 10 MB; 404 de outra empresa.
**Testes:** matriz de papéis (dono, gerente da unidade, gerente de outra unidade → 404, lançador → 403 em planilha e 201 em `nfe_xml`, contador → 403 nos dois); XML pelo painel grava com canal `import` e aparece na lista; Review Focus 2 e 5; RF35.CA03 (desfeita: totais do dashboard sem os lançamentos); upload repetido com a mesma chave; corrida do 23505 determinística (`escrita-idempotente.md` item 7); duas empresas.
**Comando:** `pnpm --filter @app/api test:int -- imports-routes` → verde.
- [ ] Sugerir commit `feat(api): rotas de importação`.

### Tarefa 8: Planilha pelo WhatsApp — NATIVA (sonnet)
**Modify:** `apps/api/src/modules/entries/entry-handlers.ts` (`spreadsheet` de dono ou gerente com `import:data` → baixa, 10 MB, `media.store.put`, `imports.create` com `source: "whatsapp"`, `inbound_message_id`, unidade atual, `spreadsheet_entries` → enqueue → `importReceivedText(url)`; lançador → `IMPORT_NOT_ALLOWED_TEXT`), `messages.ts`.
**Testes (integração):** dono recebe link `${APP_URL}/importacoes/<id>`; reprocessar a mensagem não cria segunda importação (único `(tenant_id, inbound_message_id)`); lançador recusado; `/documento planilha.csv` no `chat-session.test.ts`.
**Comando:** `pnpm --filter @app/api test:int -- entry-handlers` → verde.
- [ ] Sugerir commit `feat(api): planilha pelo WhatsApp cria importação`.

### Tarefa 9: Fechamento da E14b — NATIVA (sonnet)
- [ ] Suíte inteira; tabelas de progresso (`canal-whatsapp.md`, nota na F13 do `painel.md`: rotas e contrato prontos); `CLAUDE.md`; `andamento.md` (migration 0029, evals de mapeamento, planilha real do Matheus, F13 consome `contracts/imports.ts`).
- [ ] Roteiro E14b em `docs/planos/e14-roteiro.md`: CSV pelo `/documento`, confirmação pela API com o navegador logado (`fetch` no console do painel), desfazer.
- [ ] Revisão do contexto do Claude (propor).
- [ ] Sugerir commit `docs: fechamento da E14b`.

**Contagem E14b:** HAIKU 0 · NATIVA 4 · CRÍTICA 5.

---

## Desvios do desenho aprovado

Nenhum até aqui. (Os ajustes feitos depois do levantamento, `import:data` já existente e `APP_URL`, foram corrigidos no próprio desenho antes da aprovação.)

## Verificação ponta a ponta

- Automática: os testes de integração das Tarefas 9 (E14a), 6 e 7 (E14b) e 4 (E14c) cobrem RF31.CA01, CA02, CA04, RF35.CA01 a CA03 e DD-14.
- À mão (Luís, no fim, `docs/planos/e14-roteiro.md`): `pnpm dev` + `pnpm dev:worker` + `pnpm dev:chat`; `/documento` com XML, CSV e OFX; confirmação e desfazer pela API com o navegador logado; `pnpm db:migrate` antes (0028 a 0030); `pnpm --filter @app/ai eval` para itens e mapeamento.
