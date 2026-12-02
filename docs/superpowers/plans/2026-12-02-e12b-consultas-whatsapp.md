# E12b: as seis consultas restantes pelo WhatsApp — plano de implementação

> **Para agentes:** SUB-SKILL OBRIGATÓRIA: use superpowers:subagent-driven-development (recomendada) ou superpowers:executing-plans para executar este plano tarefa por tarefa. Os passos usam caixas de seleção (`- [ ]`).

**Objetivo:** responder pelo WhatsApp a seis consultas: POR_CATEGORIA, POR_FORNECEDOR, POR_FORMA_PAGAMENTO, POR_CANAL, EVOLUCAO e PRECO_INSUMO. O banco calcula, cada papel vê só o que pode, e a consulta respeita a cota e a pergunta de volta da E12a.

**Arquitetura:** o mesmo caminho da E12a.
- O interpretador ganha uma ferramenta por consulta, com `strict`.
- O core resolve o item citado (`matchCatalogItem`) e as janelas de período, e escreve o texto.
- A porta `WhatsappQueryStore` ganha quatro leituras, implementadas em `packages/db` dentro de `withTenant`.
- O handler `apps/api/src/modules/queries/query-handlers.ts` ganha um ramo por consulta.

**Tecnologia:** TypeScript strict, Zod, Drizzle e drizzle-kit, Vitest e Testcontainers, `@anthropic-ai/sdk` (tool use) e Biome.

**Desenho:** `docs/superpowers/specs/2026-12-02-e12b-consultas-whatsapp-design.md`. A decisão é a DD-46, e as regras estão em `docs/requisitos.md` (RF20.R1, R4 a R7, Obs1 a Obs8, RF21.R3). A base da E12a está em `docs/superpowers/plans/2026-12-02-e12a-consultas-whatsapp.md`.

## Restrições globais

- Dinheiro em centavos inteiros e formatação só por `formatBRL`, com o `money()` de `whatsapp-reply.ts` para valores negativos. A IA nunca devolve valor nem data calculada (RF20.R1).
- Toda leitura de dado da empresa acontece dentro de `withTenant`. A unidade sempre é filtrada por `unitIds` (lista vazia não casa nada). Os lançamentos sempre levam `deleted_at is null`.
- Sensível falha fechado: o SQL usa só `sensitiveExpression("e", "c")` de `packages/db/src/entry-reader.ts` (`.claude/rules/sensivel-falha-fechado.md`). Para quem não vê folha:
  - `excludeSensitive: true` vale em todas as somas;
  - a categoria com `isSensitive !== false` some das opções de casamento.
- Nunca logar texto da mensagem, item citado, nome de cadastro nem valores.
- **12 linhas no máximo por resposta** (RF20.Obs2), contadas por `text.split("\n").length`.
  - A primeira linha diz o período (`dd/mm a dd/mm`) e a unidade (Obs1).
  - As notas finais (`RESTRICTED_LINE`, link, compras de fora) vão juntas numa só **linha de rodapé**, separadas por espaço.
- Valores fixos (DD-46):
  - `BREAKDOWN_MAX_ITEMS = 8`
  - `EVOLUTION_DEFAULT_MONTHS = 6`
  - `EVOLUTION_MAX_MONTHS = 10`
  - `PRICE_DEFAULT_DAYS = 90`
  - `PRICE_MAX_PURCHASES = 8`
  - `NOT_FOUND_OPTIONS = 5`
- Todos os textos novos levam o comentário `[PROVISÓRIO – P08]`.
- Os nomes das ferramentas ficam em português, e os tipos da consulta em inglês:
  - `por_categoria` → `by_category`
  - `por_fornecedor` → `by_supplier`
  - `por_forma_pagamento` → `by_payment_method`
  - `por_canal` → `by_sales_channel`
  - `evolucao` → `evolution`
  - `preco_insumo` → `item_price`
- Os parâmetros novos são **anuláveis e obrigatórios** no schema, como o `year` de `month`, para servir ao `strict`: `item: string | null` e `type: "revenue" | "expense" | null`.
- Biome só nos arquivos tocados (`.claude/rules/biome-escopo.md`). Testes direcionados pela skill `testes-direcionados`. Docker aberto antes de `test:int` (`.claude/rules/testes-integracao-ambiente.md`). Um arquivo de integração por vez: `pnpm --filter <pacote> exec vitest run <nome>`.
- Commits no padrão Conventional Commits, terminando com `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Pontos de atenção da revisão

Cada item tem um teste dono:

1. **Subcategoria de uma categoria sensível, para o gerente sem VER_FOLHA:** ela herda o sensível, some do casamento e fica fora das somas. Teste na Task 2 (`subcategoria de categoria sensível também some para quem não vê folha`) e na Task 6 (`breakdown sem sensível tira a subcategoria da folha`).
2. **Categoria do sistema (`tenant_id` nulo) como raiz do ranking:** o nome vem do catálogo, que já traz as do sistema. Uma chave que não está no catálogo vira "Outra categoria", sem quebrar. Teste na Task 4 (`linha sem nome no catálogo vira rótulo genérico`).
3. **Fornecedor mesclado:** as compras do fornecedor de origem contam no destino e o de origem não aparece como opção. Teste na Task 6 (`fornecedor mesclado soma no destino`). Confira em `packages/db/src/suppliers-settings-repo.ts` se a mesclagem já reaponta `entries.supplier_id`; se reaponta, o agrupamento por `supplier_id` basta e o teste só confirma isso.
4. **PRECO_INSUMO com descrição acentuada e mais de uma palavra** ("Filé Mignon", consulta "file mignon"):
   - casa por palavras inteiras, em qualquer ordem;
   - "arroz" não casa "arrozinho".

   Teste na Task 6 (`itemPrices casa palavras inteiras sem acento`).
5. **Reprocessar o job de uma consulta nova:** não repete a resposta, a cota nem a chamada de IA. Teste na Task 9 (`reprocessar a consulta por categoria não repete resposta nem cota`).

---

### Task 1: tipos das consultas e permissão (core)

**Arquivos:**
- Modificar: `packages/core/src/reports/whatsapp-query.ts`
- Teste: `packages/core/src/reports/whatsapp-query.test.ts`

**Interfaces:**
- Produz:
  - `export const WHATSAPP_QUERY_KINDS = ["summary", "my_entries", "by_category", "by_supplier", "by_payment_method", "by_sales_channel", "evolution", "item_price"] as const;` e `export type WhatsappQueryKind = (typeof WHATSAPP_QUERY_KINDS)[number];`
  - `export type QueryDimension = "category" | "supplier" | "payment_method" | "sales_channel";`
  - `export type EntryKindFilter = "revenue" | "expense";`
  - `WhatsappQuery`, união discriminada por `query`:
    - `{ query: "summary" | "my_entries"; period; unit }`
    - `{ query: "by_category" | "by_payment_method"; period; unit; item: string | null; type: EntryKindFilter | null }`
    - `{ query: "by_supplier" | "by_sales_channel"; period; unit; item: string | null }`
    - `{ query: "evolution"; period; unit }`
    - `{ query: "item_price"; period; unit; item: string }`
  - `WhatsappQuerySchema`: `z.discriminatedUnion("query", [...])`, com cada ramo `.strict()`. `item` é `z.string().trim().min(1).max(80)` (anulável onde o tipo permite).
  - `QUERY_INPUT_SCHEMAS: Record<WhatsappQueryKind, z.ZodObject>`, com o schema de cada ramo **sem** `query`. É usado pelas ferramentas na Task 7.
  - `dimensionOf(kind): QueryDimension | null` (as quatro "por"; as outras dão `null`).
  - `whatsappQueryAccess(actor, kind: WhatsappQueryKind, unitIds)`: exige `report:whatsapp` em cada unidade para todo `kind !== "my_entries"`.

- [ ] **Passo 1: escrever os testes que falham**
  - O schema aceita `{ query: "by_category", period: { kind: "month", month: 9, year: null }, unit: { kind: "current" }, item: "bebidas", type: null }`.
  - O schema recusa `item_price` com `item: null`, recusa um campo extra em qualquer ramo e recusa `type` em `by_supplier`.
  - `whatsappQueryAccess` dá `denied` para o lançador sem `CONSULTAR_RELATORIOS_WHATSAPP` em cada um dos seis tipos novos, e `allowed` em `my_entries`.
  - O gerente sem VER_FOLHA dá `allowed` com `canSeePayroll: false`. O dono dá `canSeePayroll: true`.
  - `dimensionOf("by_sales_channel") === "sales_channel"` e `dimensionOf("evolution") === null`.
- [ ] **Passo 2:** rodar `pnpm --filter @app/core exec vitest run whatsapp-query`. Esperado: FALHA.
- [ ] **Passo 3:** implementar. Ajustar quem usa `WhatsappQuery["query"]`: `ports.ts` (`record.queryKind: WhatsappQueryKind`) e `packages/ai/src/query/query-prompt.ts`, que hoje usa `WhatsappQuerySchema.pick(...)`. Esse arquivo passa a usar `QUERY_INPUT_SCHEMAS.summary` e `QUERY_INPUT_SCHEMAS.my_entries`, para o typecheck seguir verde até a Task 7.
- [ ] **Passo 4:** rodar `pnpm --filter @app/core exec vitest run whatsapp-query` e depois `pnpm --filter @app/core typecheck`. Esperado: PASSA.
- [ ] **Passo 5:** commit `feat(core): tipos das seis consultas da E12b e permissão`.

### Task 2: casamento do item citado (core)

**Arquivos:**
- Criar: `packages/core/src/reports/catalog-match.ts`
- Teste: `packages/core/src/reports/catalog-match.test.ts`
- Modificar: `packages/core/src/entry/catalog.ts`, acrescentando `readonly parentId?: string | null` em `CatalogCategory`. A raiz fica nula ou ausente.
- Modificar: `packages/core/src/reports/index.ts` (exportar)

**Interfaces:**
- Consome: `normalizeName` (`entry/catalog.ts`), `CatalogSnapshot`, `QueryDimension` e `EntryKindFilter` (Task 1).
- Produz:
  - `export interface MatchableItem { readonly id: string; readonly name: string; readonly aliases: readonly string[] }`
  - `export type ItemMatch = { kind: "ok"; item: MatchableItem } | { kind: "ambiguous"; options: readonly MatchableItem[] } | { kind: "not_found" }`
  - `export function queryWords(text: string): string[]`: `normalizeName` e depois quebra em `/[^a-z0-9]+/`, sem vazios. Por exemplo, "Filé-Mignon 5kg" vira `["file", "mignon", "5kg"]`.
  - `export function matchCatalogItem(items: readonly MatchableItem[], text: string): ItemMatch`: primeiro o nome ou apelido exato (`normalizeName`). Depois, os itens em que todas as `queryWords(text)` aparecem em `queryWords(name)` ou em `queryWords(alias)`. Um resultado é `ok`, dois ou mais é `ambiguous`, nenhum é `not_found`. Texto sem palavras dá `not_found`.
  - `export function queryCatalogItems(catalog: CatalogSnapshot, dimension: QueryDimension, opts: { canSeePayroll: boolean; type: EntryKindFilter }): MatchableItem[]`:
    - `category`: categorias com `kind === "revenue"` para `type: "revenue"` e `kind !== "revenue"` para `"expense"`. Sem `aliases` (lista vazia). Sem as categorias com `isSensitive !== false` quando `!canSeePayroll`. Todos os status entram.
    - `supplier`: só os sem `mergedIntoId`.
    - `payment_method` e `sales_channel`: todos, ativos e inativos.

- [ ] **Passo 1: escrever os testes que falham**
  - `casa o nome exato sem acento`: "atacadao" casa "Atacadão".
  - `casa o apelido`.
  - `todas as palavras em qualquer ordem`: "mignon file" casa "Filé Mignon".
  - `palavra parcial não casa`: "arroz" não casa "Arrozinho".
  - `dois candidatos dão ambiguous com os dois`: "bebidas" contra "Bebidas alcoólicas" e "Bebidas sem álcool". Sem a "Bebidas" exata, sai ambiguous.
  - `o exato vence o parcial`: com "Bebidas" no cadastro, sai `ok`.
  - `categoria sensível some para quem não vê folha` e `subcategoria de categoria sensível também some para quem não vê folha`. A subcategoria aparece com `isSensitive` ausente e precisa sumir também (falha fechado).
  - `fornecedor mesclado não é opção`.
  - `forma inativa continua opção`.
- [ ] **Passo 2:** rodar `pnpm --filter @app/core exec vitest run catalog-match`. Esperado: FALHA.
- [ ] **Passo 3:** implementar.
- [ ] **Passo 4:** rodar o mesmo comando. Esperado: PASSA.
- [ ] **Passo 5:** commit `feat(core): casamento do item citado nas consultas (DD-46)`.

### Task 3: janelas da evolução e do preço (core)

**Arquivos:**
- Modificar: `packages/core/src/reports/query-period.ts`
- Teste: `packages/core/src/reports/query-period.test.ts`

**Interfaces:**
- Consome: `resolveQueryPeriod`, `QueryPeriodRef`, `parts`, `format`, `subtractDays`, `shiftMonth` e `monthsOf` (`contracts/period.ts`).
- Produz:
  - `export const EVOLUTION_DEFAULT_MONTHS = 6;`, `export const EVOLUTION_MAX_MONTHS = 10;` e `export const PRICE_DEFAULT_DAYS = 90;`, todos com `[PROVISÓRIO – P08]` e citando a DD-46.
  - `export function resolveEvolutionWindow(ref, today): { period: Period; months: readonly string[]; truncated: boolean } | { kind: "future" } | { kind: "too_long" }`. Os meses vêm como `"YYYY-MM"`, em ordem crescente.
    - `unspecified`: de 1º do mês, 5 meses antes, até hoje.
    - Outros: `resolveQueryPeriod(ref).period`. Se o período cobre mais de 10 meses, ficam os 10 mais recentes, com `from` no dia 1 do primeiro deles e `truncated: true`.
  - `export function resolvePriceWindow(ref, today): { period: Period } | { kind: "future" } | { kind: "too_long" }`. `unspecified` vai de `today - 89 dias` até `today`. Os outros usam `resolveQueryPeriod(ref).period`.

- [ ] **Passo 1: escrever os testes que falham** (`today = "2026-12-15"`)
  - Evolução `unspecified` vai de `2026-07-01` a `2026-12-15`, com os meses `2026-07` a `2026-12`.
  - Evolução `month {9, null}` vai de `2026-09-01` a `2026-09-30`, com `["2026-09"]`.
  - Evolução `range 2025-01-01..2026-12-15` vai de `2026-03-01` a `2026-12-15`, com 10 meses e `truncated: true`.
  - Evolução em `today = "2027-01-10"` com `unspecified` vai de `2026-08-01` a `2027-01-10` (virada de ano).
  - Preço `unspecified` vai de `2026-09-17` a `2026-12-15`.
  - Preço `last_month` vai de `2026-11-01` a `2026-11-30`.
  - Preço `month {1, 2027}` dá `{ kind: "future" }`.
- [ ] **Passo 2:** rodar `pnpm --filter @app/core exec vitest run query-period`. Esperado: FALHA.
- [ ] **Passo 3:** implementar.
- [ ] **Passo 4:** rodar o mesmo comando. Esperado: PASSA.
- [ ] **Passo 5:** commit `feat(core): janelas de evolução e preço de insumo`.

### Task 4: textos das respostas (core)

**Arquivos:**
- Modificar: `packages/core/src/reports/whatsapp-reply.ts`
- Teste: `packages/core/src/reports/whatsapp-reply.test.ts`

**Interfaces:**
- Consome:
  - `ratioPermille` e `changeOf` (`indicators.ts`);
  - `money`, `percent`, `periodLabel` e `dayMonth`, que já estão no arquivo;
  - os tipos de linha da porta (Task 5), declarados **aqui** e importados pela porta:
    - `export interface QueryBreakdownRow { key: string | null; amountCents: number }`
    - `export interface QueryMonthRow { month: string; grossRevenueCents: number; expenseCents: number }`
    - `export interface ItemPurchase { occurredOn: BusinessDate; supplierName: string | null; unitPriceCents: number; quantity: string }`
    - `export interface ItemPriceResult { quantityUnit: string | null; purchases: readonly ItemPurchase[]; minCents: number; maxCents: number; avgCents: number; matchedCount: number; otherUnitCount: number; withoutQuantityCount: number }`
- Produz (todos devolvem `string` com no máximo 12 linhas):
  - `BREAKDOWN_MAX_ITEMS = 8`, `PRICE_MAX_PURCHASES = 8` e `NOT_FOUND_OPTIONS = 5`.
  - `breakdownText({ title, period, unitLabel, rows: readonly { label: string; amountCents: number }[], restricted, panelLink })`:
    - cabeçalho `${title}, ${periodLabel}, ${unitLabel}:`;
    - até 8 linhas `${label}: ${money} (${share})`, com a participação em `xx,x%` vinda de `ratioPermille`;
    - `Outras: …` quando há mais de 8, com a soma do resto;
    - `Total: R$ …`;
    - o rodapé (`RESTRICTED_LINE` e `Detalhes no painel: <link>`).
    - Sem linhas: `Nenhum lançamento de ${period} ${no/em} ${unitLabel}.`
    - O `title` vem do handler: `"Despesas por categoria"`, `"Receitas por categoria"`, `"Gastos por fornecedor"`, `"Receitas por forma de pagamento"`, `"Pagamentos por forma de pagamento"` ou `"Vendas por canal"`.
  - `itemTotalText({ itemLabel, period, comparison, unitLabel, currentCents, previousCents, restricted, panelLink })`:
    - linha 1: `${itemLabel}, ${periodLabel}, ${unitLabel}:`;
    - linha 2: `${money(current)} (${percent} sobre ${periodLabel(comparison)}: ${money(previous)})`, sem o percentual quando `changeOf` dá `null`;
    - rodapé.
  - `evolutionText({ months: readonly string[], rows: readonly QueryMonthRow[], today, unitLabel, restricted, truncated, dashboardLink })`:
    - cabeçalho `Evolução de MM/AAAA a MM/AAAA, ${unitLabel}:`;
    - uma linha por mês, `MM/AAAA: receita R$ … · despesa R$ … · resultado R$ …`, com o mês sem dados zerado e o resultado igual a receita menos despesa;
    - o mês de `today` com `(até dd/mm)` depois do mês;
    - rodapé com restritos e, se `truncated`, `Meses anteriores no painel: <link>`.
  - `itemPriceText({ itemText, period, unitLabel, result: ItemPriceResult, restricted })`:
    - cabeçalho `Preço de ${itemText}, ${periodLabel}, ${unitLabel}:`;
    - até 8 linhas `dd/mm ${fornecedor ?? "sem fornecedor"}: R$ x/${unit} (${quantidade} ${unit})`, com a quantidade sem zeros à direita e vírgula decimal (`"2.500"` vira `2,5`);
    - `Menor R$ … · maior R$ … · médio R$ …` (por unidade);
    - rodapé com `N compras em outra unidade de medida.`, `N compras sem quantidade ficaram de fora.` e restritos, cada nota só quando cabe.
    - `matchedCount === 0` dá `Não encontrei compras de "${itemText}" com quantidade de ${period} ${no/em} ${unitLabel}.` e mais a nota de "sem quantidade", se houver.
  - `itemQuestionText(kind: "ambiguous" | "not_found", noun: string, names: readonly string[]): string`:
    - `ambiguous`: `Qual ${noun} você quer ver?` e a lista com `- `;
    - `not_found`: `Não encontrei ${noun} com esse nome. Algumas das suas:` e a lista. Com a lista vazia, fica só a primeira frase com "Diga o nome como está no cadastro.".
  - `export const OTHER_CATEGORY_LABEL = "Outra categoria"`, `NO_CATEGORY_LABEL = "Sem categoria"`, `NO_SUPPLIER_LABEL = "Sem fornecedor"`, e o "Não informado"/"Não informada" já usados no dashboard.

- [ ] **Passo 1: escrever os testes que falham**
  - `ranking com 12 linhas cabe em 12 linhas`: 10 itens, restrito e link dão exatamente 12 linhas, com "Outras" igual à soma dos dois menores.
  - `CA01 com variação`: 821000 contra 730450 dá `R$ 8.210,00 (+12,4% sobre 01/08 a 31/08: R$ 7.304,50)` (variação de 123,97‰, que o `changeOf` arredonda para 124).
  - `evolução marca o mês corrente e zera o mês sem dados`.
  - `evolução truncada põe o link no rodapé e fica em 12 linhas`.
  - `preço formata quantidade decimal e as notas de fora`.
  - `preço sem compras com quantidade`.
  - `linha sem nome no catálogo vira rótulo genérico`, testado pelo mapeamento no handler, que usa `OTHER_CATEGORY_LABEL`. Aqui só se testa que o rótulo passa intacto.
  - `pergunta de item ambíguo e não encontrado`.
- [ ] **Passo 2:** rodar `pnpm --filter @app/core exec vitest run whatsapp-reply`. Esperado: FALHA.
- [ ] **Passo 3:** implementar.
- [ ] **Passo 4:** rodar o mesmo comando e depois `pnpm --filter @app/core typecheck`. Esperado: PASSA.
- [ ] **Passo 5:** commit `feat(core): textos das consultas da E12b`.

### Task 5: porta, schema, migration 0027 e `parentId` no catálogo (db)

**Arquivos:**
- Modificar: `packages/core/src/ports/ports.ts` (`WhatsappQueryStore`)
- Modificar: `packages/db/schema/messages.ts:206`. `WHATSAPP_QUERY_KINDS` passa a importar `WHATSAPP_QUERY_KINDS` de `@app/core`; se o schema não puder importar o core, copie a lista com `satisfies readonly WhatsappQueryKind[]`.
- Criar: `packages/db/migrations/0027_*.sql`, gerada por `pnpm db:generate` e revisada. Ela só troca o CHECK `whatsapp_queries_kind_check`.
- Modificar: `packages/db/src/entry-store.ts:167` (`loadCatalogIn` lê `parentId: categories.parentId`)
- Teste: `packages/db/test/whatsapp-query-store.int.test.ts` (o caso de `record` com `by_category`)

**Interfaces:**
- Produz, na porta, com `QueryScopeInput = { unitIds: readonly string[]; period: Period; excludeSensitive: boolean }`:
  - `breakdown(tenantId, input: QueryScopeInput & { dimension: QueryDimension; type: EntryKindFilter }): Promise<readonly QueryBreakdownRow[]>`. As linhas saem ordenadas por valor decrescente e depois por `key`.
  - `itemTotal(tenantId, input: QueryScopeInput & { dimension: QueryDimension; type: EntryKindFilter; itemId: string }): Promise<number>`, em centavos.
  - `monthly(tenantId, input: QueryScopeInput): Promise<readonly QueryMonthRow[]>`
  - `itemPrices(tenantId, input: QueryScopeInput & { words: readonly string[]; limit: number }): Promise<ItemPriceResult>`
  - `record.queryKind: WhatsappQueryKind`

- [ ] **Passo 1:** escrever o teste que falha, `record aceita os tipos novos`: `record` com `queryKind: "item_price"` grava uma linha.
- [ ] **Passo 2:** rodar `pnpm --filter @app/db exec vitest run whatsapp-query-store`. Esperado: FALHA, por violar o CHECK.
- [ ] **Passo 3:** mudar o schema, rodar `pnpm db:generate` e revisar o SQL (só o CHECK muda, sem tocar na RLS). Ajustar `loadCatalogIn` e a porta. Os quatro métodos novos ficam provisoriamente como `throw new Error("Task 6")` no store.
- [ ] **Passo 4:** rodar o mesmo comando, depois `pnpm --filter @app/db typecheck` e `pnpm --filter @app/core typecheck`. Esperado: PASSA.
- [ ] **Passo 5:** commit `feat(db): tipos novos em whatsapp_queries (migration 0027) e categoria-mãe no catálogo`.

### Task 6: leituras novas do `WhatsappQueryStore` (db)

**Arquivos:**
- Modificar: `packages/db/src/whatsapp-query-store.ts`
- Modificar: `packages/db/src/report-reader.ts`. `monthlySums` ganha `options?: PeriodSumsOptions`; com `excludeSensitive`, acrescenta `and not ${sensitiveExpression("e","c")}`. O dashboard não passa a opção.
- Teste: `packages/db/test/whatsapp-query-store.int.test.ts`. Reconciliação com SQL independente pela conexão admin, com `tenant_id` explícito, como em `report-reader.int.test.ts:24`, contra `expected` feito à mão.

**Interfaces:**
- Consome: a porta da Task 5, mais `arrayLiteral`, `sensitiveExpression` e `toCents` (`entry-reader.ts`).
- SQL. Todos os ramos levam `e.deleted_at is null`, `e.unit_id = any(...)`, `e.occurred_on between`, `left join categories c on c.id = e.category_id` e, com `excludeSensitive`, `and not (sensitiveExpression)`.
  - **`breakdown`:**
    - `category`: chave `coalesce(c.parent_id, c.id)`. Com `type = 'expense'`, fica `e.type = 'expense' and (c.kind is null or c.kind <> 'investment')`; com `'revenue'`, fica `e.type = 'revenue'`. A falta de categoria vira chave nula.
    - `supplier`: chave `e.supplier_id`, só despesa. Veja o ponto 3 da revisão.
    - `payment_method`: `e.payment_method_id`, com o tipo pedido.
    - `sales_channel`: `e.sales_channel_id`, só receita.
    - A coluna de agrupamento sai de uma lista fixa (`.claude/rules/rota-de-relatorio.md`, item 7).
  - **`itemTotal`:** o mesmo filtro do `breakdown`, com `chave = itemId`. Em categoria, vira `(c.id = $1 or c.parent_id = $1)`.
  - **`monthly`:** `reportReader.monthlySums(tx, { unitIds, canSeePayroll: false }, period, { excludeSensitive })`.
  - **`itemPrices`:** despesas cuja `translate(lower(e.description), 'áàâãäéèêëíìîïóòôõöúùûüç', 'aaaaaeeeeiiiiooooouuuuc')` casa `'\m' || palavra || '\M'` para **cada** palavra (as palavras vêm de `queryWords`, só `[a-z0-9]`, e vão como parâmetro).
    - Em uma CTE, sai `withoutQuantityCount` (as compras com `quantity is null`).
    - A unidade de medida principal é a de mais compras; no empate, a menor em ordem alfabética.
    - Na unidade principal: as últimas `limit` compras por `occurred_on desc, created_at desc`, com `round(e.amount_cents / e.quantity)::bigint`, `e.quantity::text` e o nome do fornecedor por `left join suppliers`.
    - Ainda na unidade principal: `min` e `max` do preço unitário, `round(sum(amount_cents) / sum(quantity))` como média ponderada e `count`.
    - `otherUnitCount` = compras com quantidade em outra unidade.
    - Em Postgres, `round(numeric)` arredonda meio para longe do zero.
- [ ] **Passo 1: escrever os testes que falham**
  - `breakdown por categoria soma a subcategoria na mãe e bate com SQL independente`.
  - `breakdown sem sensível tira a subcategoria da folha`.
  - `excludeSensitive trata categoria ausente como sensível`: lançamento com `category_id` de categoria que a junção não traz.
  - `fornecedor mesclado soma no destino`.
  - `forma de pagamento separa receita e despesa`.
  - `itemTotal da categoria-mãe inclui as filhas`.
  - `monthly com excludeSensitive tira a folha e sem a opção mantém` (o dashboard não muda).
  - `itemPrices casa palavras inteiras sem acento`: "Filé Mignon 2kg" casa `["file", "mignon"]`, e "Arrozinho" não casa `["arroz"]`.
  - `itemPrices calcula preço unitário com quantidade decimal e média ponderada`: 25 kg por R$ 150,00 e 5 kg por R$ 40,00 dão média de 633 centavos.
  - `itemPrices conta sem quantidade e outra unidade à parte`.
  - `outra empresa não aparece em nenhuma leitura`.
- [ ] **Passo 2:** rodar `pnpm --filter @app/db exec vitest run whatsapp-query-store`. Esperado: FALHA.
- [ ] **Passo 3:** implementar.
- [ ] **Passo 4:** rodar o mesmo comando e também `pnpm --filter @app/db exec vitest run report-reader`, para garantir que o dashboard não muda. Esperado: PASSA.
- [ ] **Passo 5:** commit `feat(db): leituras das consultas por categoria, fornecedor, forma, canal, evolução e preço`.

### Task 7: ferramentas do interpretador com `strict` e evals (ai)

**Arquivos:**
- Modificar: `packages/ai/src/query/query-prompt.ts` (`QUERY_TOOLS`, regra 1 de `QUERY_SYSTEM_RULES` e uma regra nova sobre `item` e `type`)
- Modificar: `packages/ai/src/claude/llm-client.ts`:
  - `LlmToolDefinition` ganha `readonly strict?: boolean`;
  - `chooseTool` envia `strict: true` na ferramenta.

  Antes, confira com a skill `claude-api` o formato do `strict` em tool use no SDK instalado e as limitações do schema (por exemplo `minLength`/`maxLength`). Se o schema estrito não aceitar `min`/`max`, use em `toInputSchema` um schema só para a ferramenta. A validação completa continua no `WhatsappQuerySchema.safeParse` do interpretador.
- Modificar: `packages/ai/src/claude/claude-query-interpreter.ts` (`QUERY_BY_TOOL` com as seis entradas e o `if` pela chave do mapa)
- Modificar: `packages/ai/src/evals/query-dataset.jsonl` (casos novos), `packages/ai/src/evals/score.ts` (a métrica `itemAccuracy` compara `item` normalizado e `type`) e `packages/ai/src/evals/report.ts` (mostra e compara a métrica, que é nula sem casos)
- Modificar: `packages/ai/src/evals/dataset.jsonl` (de 3 a 5 casos de extração com intenção `query` do jeito novo: "quanto gastei com bebidas em setembro?", "qual fornecedor mais me custou?", "quanto paguei no quilo do arroz?")
- Teste: `packages/ai/src/claude/claude-query-interpreter.test.ts` e `packages/ai/src/evals/evals.test.ts`

**Interfaces:**
- Consome: `QUERY_INPUT_SCHEMAS` e `WhatsappQuerySchema` (Task 1).
- Regras do prompt (o texto exato fica com quem constrói), seguindo a DD-46:
  - `item`: o nome como a pessoa escreveu, ou `null` quando ela pede o ranking.
  - `type`: `"expense"` para "paguei, gastei" e `"revenue"` para "recebi, vendi". Use `null` quando não for dito.
  - `preco_insumo`: só quando se pergunta o preço de um item. "Quanto gastei com arroz" é `por_categoria` com o item.
  - `evolucao`: "mês a mês", "como vem evoluindo", "últimos meses".

- [ ] **Passo 1: escrever os testes que falham**
  - Atualizar `lista exata de ferramentas`, que fica com 9 (as 8 consultas e `perguntar`), cada uma com `strict: true`.
  - `por_categoria com item vira by_category`.
  - `preco_insumo sem item é ExtractionInvalid`.
  - `o schema enviado tem additionalProperties false`, conferido em `toInputSchema` para cada ferramenta.
  - No `evals.test.ts`: `scoreQueryCase pontua item e type`.
- [ ] **Passo 2:** rodar `pnpm --filter @app/ai exec vitest run claude-query-interpreter evals`. Esperado: FALHA.
- [ ] **Passo 3:** implementar. Acrescentar de 14 a 18 casos no `query-dataset.jsonl`, cobrindo:
  - o CA01, `{"query":"by_category","period":{"kind":"month","month":9,"year":null},"unit":{"kind":"current"},"item":"bebidas","type":null}`;
  - o ranking por fornecedor;
  - "quanto recebi no pix" (`type: "revenue"`) e "quanto paguei no pix" (`"expense"`);
  - "vendas por canal" e "quanto vendi no ifood";
  - evolução com e sem período;
  - preço do arroz e preço de "filé mignon";
  - pergunta que parece consulta mas é RESUMO.
- [ ] **Passo 4:** rodar o mesmo comando e depois `pnpm --filter @app/ai typecheck`. Esperado: PASSA. **Não** rodar `pnpm --filter @app/ai eval`, que gasta crédito (pendência do Luís).
- [ ] **Passo 5:** commit `feat(ai): ferramentas das seis consultas com strict e casos de eval (E12b, E12a-5)`.

### Task 8: ramos do handler e ajuda (api)

**Arquivos:**
- Modificar: `apps/api/src/modules/queries/query-handlers.ts`
- Modificar: `apps/api/src/modules/inbound/messages.ts`, com a ajuda de quem tem `canQueryReports` ganhando o exemplo `"quanto gastei com bebidas este mês?"`
- Teste: `apps/api/src/modules/queries/query-handlers.test.ts`

**Interfaces:**
- Consome: as Tasks 1 a 6.
- Fluxo novo, depois de `whatsappQueryAccess` (que passa a receber `query.query`):
  - **Período:**
    - `evolution` usa `resolveEvolutionWindow`;
    - `item_price` usa `resolvePriceWindow`;
    - os outros usam `resolveQueryPeriod`, como hoje;
    - `future` e `too_long` mantêm as perguntas atuais.
  - **Quatro "por"** (`dimensionOf` não nulo):
    - O tipo é escolhido assim:
      - `by_category`: `query.type ?? "expense"`;
      - `by_payment_method`: `query.type ?? "revenue"`;
      - `by_supplier`: `"expense"`;
      - `by_sales_channel`: `"revenue"`.
    - Com `item` não nulo:
      - `matchCatalogItem(queryCatalogItems(catalog, dim, { canSeePayroll, type }), item)`;
      - `ambiguous`: `ask(itemQuestionText("ambiguous", noun, nomes))`;
      - `not_found`: monta o `breakdown` do período, pega os 5 primeiros com `key` não nula e o nome no catálogo, e chama `ask(itemQuestionText("not_found", …))`;
      - `ok`: a categoria fixa o tipo pelo `kind` (`revenue` ou despesa), e então `itemTotal` do período e da comparação vão para `itemTotalText`.
    - Sem `item`: `breakdown` → rótulos pelo catálogo (`OTHER_CATEGORY_LABEL` para chave fora do catálogo, os rótulos nulos da Task 4) → `breakdownText`.
    - Os substantivos da pergunta: `"categoria"`, `"fornecedor"`, `"forma de pagamento"` e `"canal"`.
  - **`evolution`:** `monthly` → `evolutionText`, com o link `${appUrl}/dashboard?from=…&to=…`.
  - **`item_price`:** `itemPrices({ words: queryWords(item), limit: PRICE_MAX_PURCHASES })` → `itemPriceText`. Sem palavras, `ask` com `Qual item você quer ver?`.
  - **Link de `/lancamentos`:** `from`, `to`, `unitIds` repetido para cada unidade e o filtro do item (`categoryIds`, `supplierId`, `paymentMethodId` ou `salesChannelId`). Os parâmetros são montados por `URLSearchParams`.
  - `record({ queryKind: query.query })` e a resposta `"report"`, como hoje.
- [ ] **Passo 1: escrever os testes que falham** (store e interpretador falsos, como nos testes atuais)
  - `por categoria sem item monta o ranking com os nomes do catálogo`.
  - `item ambíguo pergunta de volta e não conta cota`.
  - `item não encontrado lista os 5 mais usados sem sensível`.
  - `por forma de pagamento usa receita por padrão e despesa quando pedido`.
  - `evolução sem período pede 6 meses`.
  - `preço sem palavras pergunta qual item`.
  - `lançador sem permissão recebe recusa em by_supplier`.
  - `link leva o filtro do item`.
- [ ] **Passo 2:** rodar `pnpm --filter @app/api exec vitest run query-handlers`. Esperado: FALHA.
- [ ] **Passo 3:** implementar. Se `run` passar de cerca de 300 linhas, extraia os ramos novos para `apps/api/src/modules/queries/query-branches.ts`, com funções puras sobre a porta e o catálogo.
- [ ] **Passo 4:** rodar o mesmo comando e depois `pnpm --filter @app/api typecheck`. Esperado: PASSA.
- [ ] **Passo 5:** commit `feat(api): consultas por categoria, fornecedor, forma, canal, evolução e preço pelo WhatsApp`.

### Task 9: integração de ponta a ponta e E12a-5 (api)

**Arquivos:**
- Teste: `apps/api/test/whatsapp-queries.int.test.ts`. Usar `world`, `seedLedger`, `lastReply` e `cents`, que já existem. Acrescentar ao `seedLedger`, ou a uma semente própria, categorias, subcategoria, fornecedor, compras com quantidade e meses anteriores.
- Para a foto: reaproveitar o mundo com mídia de `apps/api/test/entries-flow.int.test.ts`, com um `downloader` que devolve bytes.

**Interfaces:** consome tudo; não produz nada novo.

- [ ] **Passo 1: escrever os testes**
  - **CA01:** o dono pede bebidas de setembro comparado com agosto (interpretador falso com `by_category`, `month 9` e `item "bebidas"`, no ano mais recente não futuro). Os dois totais e a variação batem com SQL independente pela conexão admin.
  - `gerente sem VER_FOLHA: ranking sem folha e com aviso`, mais `citar "folha" pergunta de volta como não encontrada`, sem o nome da categoria sensível na pergunta.
  - `lançador sem a permissão recebe a recusa nas seis consultas` (`it.each`).
  - `item ambíguo pergunta de volta e a resposta pelo nome completa a consulta`. Nesse teste, o interpretador recebe o texto original mais a resposta e nunca "Complete os lançamentos", e a pergunta fica `answered`.
  - `consulta por categoria com pergunta de lançamento aberta não fecha a do lançamento` (`.claude/rules/pergunta-pendente.md`, item 6).
  - `evolução sem período mostra 6 meses`.
  - `preço de insumo diz quantas compras ficaram sem quantidade`.
  - `consultas novas contam na cota`.
  - `reprocessar a consulta por categoria não repete resposta nem cota` (ponto 5 da revisão).
  - **E12a-5:** `reprocessar o atalho não repete resposta nem cota`, com o mesmo `inbound` processado duas vezes, uma linha em `whatsapp_queries`, uma resposta `report` e nenhum `ai_usage`.
  - **E12a-5:** `foto com legenda de pergunta vira consulta com o texto da legenda`. A extração falsa devolve `intent: "query"`, e o interpretador recebe a legenda.
  - **E12a-5:** `foto sem legenda com intenção de consulta responde fora do escopo`, sem chamar o interpretador.
- [ ] **Passo 2:** abrir o Docker, se preciso, e rodar `pnpm --filter @app/api exec vitest run whatsapp-queries`. Esperado: os testes da E12a passam, e os novos passam ou acusam o defeito real, que se corrige na tarefa dona.
- [ ] **Passo 3:** se `.claude/dicionario-testes.md` não tiver a linha de `whatsapp-queries` e `whatsapp-query-store`, acrescentar (`.claude/rules/dicionario-testes.md`).
- [ ] **Passo 4:** commit `test(api): consultas da E12b de ponta a ponta e pendências da E12a-5`.

### Task 10: fechamento da etapa (docs)

**Arquivos:**
- `docs/planos/canal-whatsapp.md`: linha da E12 como **feita**, com a data.
- `docs/planos/andamento.md`: fecha a E12a-5 e abre a seção "Da E12b", com estas pendências:
  - E12b-1: migration 0027 no banco dev, Luís;
  - E12b-2: evals de consulta com `--update-baseline`, que gasta crédito, Luís, junto com a E12a-1;
  - E12b-3: roteiro à mão, Luís.
- `docs/planos/pendencias.md`: tirar a linha da E12a-5 e acrescentar as linhas novas.
- `docs/planos/guia-testes-manuais.md`, seção 11:
  - título "(E12a e E12b)";
  - linhas novas para as seis perguntas;
  - corrigir "responda com o número" para "responda com o nome".
- `CLAUDE.md`, "Estado atual": E12 inteira feita e a próxima etapa do canal.

- [ ] **Passo 1:** editar os documentos acima.
- [ ] **Passo 2:** verificação completa, porque o schema, a migration e o contrato compartilhado mudaram: `pnpm typecheck && pnpm lint && pnpm test`, com o Docker aberto. Esperado: tudo verde, ou a falha registrada e corrigida.
- [ ] **Passo 3:** rodar `git diff --stat` e `git diff --ignore-cr-at-eol --stat`, que devem mostrar o mesmo conjunto.
- [ ] **Passo 4:** commit `docs: fechamento da E12 (E12b feita)`.
- [ ] **Passo 5:** propor ao Luís, sem criar, uma regra ou skill "consulta nova pelo WhatsApp" com o roteiro de onde plugar: tipo, ferramenta, porta, SQL, texto, migration do CHECK, evals e testes.
