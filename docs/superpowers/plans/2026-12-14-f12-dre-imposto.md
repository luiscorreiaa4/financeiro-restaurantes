# Plano de implementação da F12 (DRE na tela e imposto estimado)

> **Para agentes:** use `/executar-plano F12` (por baixo, superpowers:subagent-driven-development nas CRÍTICAS). Passos com `- [ ]`. **Subetapas A e B: os títulos são `### Task A1:` e `### Task B1:`, então a execução extrai os briefs à mão.**

**Goal:** dar ao dono e ao contador a DRE gerencial do mês na tela (RF28) e a estimativa de imposto por regime (RF39) no dashboard, na DRE e no XLSX, sempre com o aviso.

**Architecture:**
- A DRE sai de uma consulta de agregação nova (`reportReader.dreSums`). Uma função pura no core (`buildDre`) monta as linhas, e a rota `GET /api/reports/dre` segue `rota-de-relatorio.md`.
- O imposto é calculado na hora. Um serviço da API carrega a configuração, as regras e a receita por mês e chama o `estimateTax` que já existe. As regras provisórias entram pela migration 0032.
- A tela só formata.

**Tech Stack:** Fastify + Zod, Drizzle/Postgres (RLS), Next.js App Router + TanStack Query, Vitest, Testcontainers e Playwright. Nenhuma dependência nova.

**Spec:** `docs/superpowers/specs/2026-12-14-f12-dre-imposto-design.md`.

## Global Constraints

- **Dinheiro:**
  - Sempre em centavos inteiros (RNF13).
  - Percentual em permille: `ratioPermille` arredonda meio para longe do zero, e o imposto arredonda meio para cima, como já está no `tax.ts` (RF39.R5).
- **Textos fixos:**
  - Aviso do imposto: `TAX_DISCLAIMER` = "Estimativa gerencial. Não substitui a apuração do contador." (RF39.R7). Use a constante e nunca copie o texto.
  - Aviso da DRE: "Relatório gerencial, sem valor fiscal." (RF28.Obs2).
  - Linha estimada: "Impostos sobre faturamento (estimado)" (RF39.R6).
  - Linhas restritas: "Pessoal (restrito)" (RF28.Obs4) e "Dedução (restrita)".
  - Sublinha de taxas: "Taxas sobre as vendas".
  - Linhas sem dado: "Sem canal" e "Sem categoria".
- **Ordem das linhas da DRE** (RF28.R2 com a DD-52): Receita bruta (por canal); (−) Deduções (sublinhas); Impostos sobre faturamento (estimado), informativa; (=) Receita líquida; (−) CMV; (=) Lucro bruto; (−) Pessoal; (−) Ocupação; (−) Utilidades; (−) Operacionais; (−) Marketing; (−) Financeiras; [Outros]; [Sem categoria]; (=) Resultado operacional; Investimentos do mês (informativo); Despesas recorrentes sem lançamento no mês (informativo).
- **Recorrentes:** `RECURRING_LOOKBACK_MONTHS = 3` (DD-52).
- **Resultado da DRE:** `resultCents` da DRE == `computeIndicators(periodSums(mesmo período, mesmo recorte)).resultCents` (RF28.CA01).
- **Chaves que somem:** `estimatedTax` **não existe** na resposta com a opção desligada (RF39.CA01, RF27.CA08). Com `!canSeePayroll`, nenhum nome de categoria sensível ou do grupo `pessoal` sai na resposta (`sensivel-falha-fechado.md`).
- **Regras provisórias** (migration 0032, `[PROVISÓRIO – P16]`, valores em centavos e bp):
  - MEI 2025: `fixed_monthly` 7690.
  - MEI 2026: `fixed_monthly` 8205.
  - Simples, 2025-01-01 a 2026-12-31: faixas `[18000000, 400, 0]`, `[36000000, 730, 594000]`, `[72000000, 950, 1386000]`, `[180000000, 1070, 2250000]`, `[360000000, 1430, 8730000]`, `[480000000, 1900, 37800000]`.
  - Simples, 2027-01-01 a 2028-12-31: igual, com a 6ª faixa a 1890 bp.
  - Presumido, a partir de 2025-01-01: PIS `percent_of_revenue` 65; COFINS `percent_of_revenue` 300; IRPJ `presumed_profit` 800/1500; CSLL `presumed_profit` 1200/900.
  - Real, a partir de 2025-01-01: "PIS e COFINS (não cumulativos)" `revenue_minus_credits` 925.
- **Parâmetros exigidos** (`TAX_REQUIRED_PARAMS`, P16): MEI nenhum; Simples `rbt12Cents` só com histórico incompleto; Presumido nenhum; Real `creditsCents` (0 é válido).
- **Configurar:** a ação `tax:configure` é só do dono (RF39.R1 e a matriz 2.3 revisada). Ver a estimativa exige `report:view` (RF39.R1).
- **Mês padrão da DRE:** mês corrente em `America/Sao_Paulo`.

## Review Focus

1. **Período com troca de regime no meio** (Simples até out., Presumido desde nov.). Cada mês usa o próprio regime → teste em B4.
2. **Virada dez/2026 → jan/2027** com RBT12 na 6ª faixa: dezembro usa 19,00% e janeiro 18,90% (RF39.CA03). O MEI de jan/2027 não tem regra e vira `issue` → teste em B4.
3. **Lançamento na lixeira** (`deleted_at`) fica fora da DRE, das recorrentes e do RBT12 → testes em A3 e B3.
4. **Gerente de uma unidade só.** A DRE reconcilia no recorte dele. O RBT12 usa a empresa inteira, mas o valor nunca aparece na resposta dele → teste em B4 (corpo cru sem `rbt12`).
5. **Mês sem receita** (empresa nova ou mês vazio). A DRE vem com `isEmpty`, `%` nulo e sem divisão por zero. A estimativa dá 0 (ou o DAS fixo do MEI) → testes em A2 e B2.

## Contagem por classe

| Classe | Tarefas |
|---|---|
| HAIKU | A7 |
| NATIVA | A1, A5, A6, B7, B8, B9, B10 |
| CRÍTICA (revisor Opus em todas) | A2, A3, A4, B1, B2, B3, B4, B5, B6 |

---

## Subetapa A — DRE na tela (F12a)

### Task A1: Requisitos e decisão DD-52 — NATIVA

**Files:** Modify `docs/requisitos.md` (versão no topo e faixas de RF27, RF28, RF39 e matriz 2.3), `docs/decisoes.md` (DD-52 depois da DD-51) e `docs/DESCOBERTA.md` (linha de resumo).

- [ ] Grep `^### RF28`, `^### RF39`, `^### RF27` e a linha `| Configurar captura de notas` da matriz, e leia só as faixas.
- [ ] Aplique a lista da §7 do desenho: RF28.R2 com a linha estimada, as sublinhas e as recorrentes pelo histórico; RF28.CA02 com valor (DD-41); RF27.R3 e RF28.Obs3 sem a proposta da P05; a linha "Configurar imposto estimado" (Dono Sim, demais Não); RF39.R3 ("Dono", RBT12 pelo histórico com reserva); RF39.R6 (aba do XLSX).
- [ ] Escreva a DD-52 com as decisões 1 a 8 da §2, o motivo e "Vigente (Luís, 14/12/2026)". Suba a versão do `requisitos.md` e registre a nota de versão.
- [ ] Verifique: `pnpm exec biome check` não se aplica a `.md`. Confira com Grep que "Dono ou responsável" sumiu do RF39.
- [ ] Sugira o commit `docs(requisitos): DRE e imposto estimado da F12 (DD-52)`.

### Task A2: Contrato da DRE e `buildDre` no core — CRÍTICA

**Files:**
- Create: `packages/core/src/reports/dre.ts` e `packages/core/src/reports/dre.test.ts`.
- Modify: `packages/core/src/reports/index.ts`, `packages/core/src/contracts/reports.ts` e o teste do contrato ao lado, se existir.

**Interfaces — Produces:**
```ts
// dre.ts
export const RECURRING_LOOKBACK_MONTHS = 3; // DD-52
export type DreDetail = "groups" | "categories";
export interface DreBucket { key: string; label: string; amountCents: number;
  children?: readonly { key: string; label: string; amountCents: number }[] }
export interface DreSums {
  revenueByChannel: readonly DreBucket[];      // key = sales_channel_id | "none"
  feesCents: number;
  deductions: readonly DreBucket[];            // por categoria; key "restricted_deduction" sem nome
  operating: readonly DreBucket[];             // key = dre_group | "restricted" | "uncategorized" | "other"
  investmentsCents: number;
}
export function buildDre(input: { month: string; detail: DreDetail;
  current: DreSums; previous: DreSums | null; recurringMissing: readonly { label: string; restricted: boolean }[] }): DreReport;
// contracts/reports.ts
export const dreLineSchema; export const dreReportSchema; export type DreReport; export type DreLine;
export const dreQuerySchema; // { month: /^\d{4}-\d{2}$/, detail: enum default "groups" }
```
`DreLine` = `{ key, label, kind: "line"|"subtotal"|"informative"|"restricted", level: 0|1, amountCents, revenueSharePermille: int|null, previousAmountCents: int|null, change: { changePermille: int|null, direction: "up"|"down"|"flat"|null }, children?: DreLine[] }`.
`DreReport` = `{ month, detail, isEmpty, lines, recurringMissing: {label, restricted}[], estimatedTax?: <reservado; o B2 define o schema> }`, tudo `.strict()`. Na F12a, `estimatedTax` usa o mesmo schema de `dashboardSummarySchema.estimatedTax` (o B2 troca os dois juntos).

- [ ] **Teste (falha):** em `dre.test.ts`:
  - `"ordem das linhas segue o RF28.R2"`: as `key` saem em ordem fixa.
  - `"resultado igual ao computeIndicators"`: monte `DreSums` e `PeriodSums` equivalentes à mão (bruta 5_230_000, taxas 310_000, deduções 380_000, CMV 1_800_000, pessoal 1_100_000, outros grupos); `result.lines.find(k==="result").amountCents === computeIndicators(sums).resultCents`.
  - `"restrito leva valor e nenhum nome"`: `operating` com `restricted` gera a linha `kind:"restricted"`, `label:"Pessoal (restrito)"`, com valor e sem `children`.
  - `"mês sem receita"`: `isEmpty` true e todo `revenueSharePermille` null.
  - `"comparação com o mês anterior"`: `previous` null deixa `previousAmountCents` null e `change` null.
  - `"Sem categoria e Outros só aparecem com valor diferente de 0"`.
- [ ] Rode `pnpm --filter @app/core exec vitest run src/reports/dre.test.ts` → FAIL.
- [ ] Implemente `buildDre`, usando `ratioPermille` e `changeOf` de `indicators.ts` e `dreGroupLabel` para os rótulos. Subtotais: Receita líquida = bruta − (taxas + deduções); Lucro bruto = líquida − CMV; Resultado = líquida − Σ`operating`.
- [ ] Rode de novo → PASS. Rode `pnpm --filter @app/core typecheck`.
- [ ] Sugira o commit `feat(core): DRE gerencial (buildDre e contrato)`.

### Task A3: `reportReader.dreSums` e recorrentes — CRÍTICA

**Files:** Modify `packages/db/src/report-reader.ts`. Test `packages/db/test/report-reader.int.test.ts` (use `packages/db/test/report-fixtures.ts`).

**Interfaces — Consumes:** `DreSums`, `DreDetail` e `RECURRING_LOOKBACK_MONTHS` (A2). **Produces:**
```ts
reportReader.dreSums(tx, scope: ReportScope, period: Period, detail: DreDetail): Promise<DreSums>
reportReader.recurringMissing(tx, scope: ReportScope, month: string): Promise<readonly { label: string; restricted: boolean }[]>
```

- [ ] **Testes (falham):**
  - `"dreSums reconcilia com periodSums"`: com o mesmo período e recorte, Σ das chaves bate com `periodSums` (gross, fees + deduction, operating, investments). Vale para o dono e para o gerente sem VER_FOLHA.
  - `"gerente sem VER_FOLHA: pessoal e sensível no balde restricted, sem name"`: confira no objeto cru que nenhum nome de categoria do grupo `pessoal` aparece.
  - `"dedução sensível vira restricted_deduction"`: categoria de dedução marcada `is_sensitive` na fixture.
  - `"duas empresas"`: a empresa B não soma nada da A.
  - `"lixeira fora"`: um lançamento com `deleted_at` não entra.
  - `"modo categories abre children por nome; groups não"`.
  - `"recurringMissing"`: categoria com lançamento em set, out e nov e nenhum em dez → listada; com lançamento só em out e nov → não; só na lixeira em nov → não; categoria de folha para gerente sem VER_FOLHA → `{label:"Pessoal (restrito)", restricted:true}`, uma vez só.
  - `"reconciliação com SQL independente"`: conexão admin, `tenant_id` explícito, contra `expected` feito à mão (regra 8 de `rota-de-relatorio.md`).
- [ ] Rode `pnpm --filter @app/db test:int -- report-reader` → FAIL.
- [ ] Implemente, reaproveitando `OPERATING`, `unitFilter`, `sensitiveExpression` e `total`:
  - O balde restrito usa a mesma expressão do `breakdown` (`restricted`).
  - `kind='deduction'` é decidido antes do grupo.
  - Grupo fora de `DRE_GROUP_LABELS` vira `other`.
  - `sql.raw` só com texto constante.
- [ ] Rode de novo → PASS. Rode `pnpm --filter @app/db typecheck`.
- [ ] Sugira o commit `feat(db): somas da DRE e recorrentes sem lançamento`.

### Task A4: Rota `GET /api/reports/dre` — CRÍTICA

**Files:**
- Modify: `apps/api/src/http/reports/reports-routes.ts` e `apps/api/test/support/route-matrix.ts`.
- Test: `apps/api/test/reports.int.test.ts` (bloco `describe("GET /api/reports/dre")`).

**Interfaces — Consumes:** `dreQuerySchema`, `dreReportSchema` e `buildDre` (A2); `dreSums` e `recurringMissing` (A3). **Produces:** `GET /api/reports/dre?month=AAAA-MM&detail=groups|categories` → `DreReport`.

- [ ] **Testes (falham):**
  - Linha na `ROUTE_MATRIX` (o lançador recebe 403 mesmo com query inválida).
  - `"Resultado da DRE == Resultado do summary"`: mesmo mês e mesmo recorte; para dono, gerente sem VER_FOLHA e contador (RF28.CA01).
  - `"gerente sem VER_FOLHA: corpo cru sem nomes de folha"`.
  - `"unidade fora do acesso → 403"`.
  - `"duas empresas"`.
  - `"month inválido → 400"`.
  - `"estimatedTax ausente"`: `"estimatedTax" in body === false`.
- [ ] Rode `pnpm --filter @app/api test:int -- reports` → FAIL.
- [ ] Implemente com os guards na ordem da regra 1, `scopeOf`, um único `withTenant` (mês atual, mês anterior e recorrentes), `buildDre` e `dreReportSchema.parse`.
- [ ] Rode de novo → PASS. Rode `pnpm --filter @app/api typecheck`.
- [ ] Sugira o commit `feat(api): rota da DRE gerencial`.

### Task A5: Tela `/dre` — NATIVA

**Files:**
- Create: `apps/web/app/(app)/dre/page.tsx`, `apps/web/features/dre/{dre-api.ts,use-dre.ts,dre-params.ts,dre-screen.tsx,dre-table.tsx}` e os testes `dre-params.test.ts` e `dre-screen.test.tsx`.
- Modify: `apps/web/lib/navigation.ts`, `apps/web/e2e/routes.ts` (`APP_ROUTES`), `apps/web/e2e/context.spec.ts` (`MENU`) e `apps/web/features/dashboard/dashboard-screen.tsx` (link "Ver DRE" quando o período é um mês civil).

**Interfaces — Consumes:** `dreReportSchema` (A2) e a rota da A4. **Produces:** `parseDreParams(search) → { month: string; detail: DreDetail }` e `serializeDreParams`; chave `tenantKey(ctx, "reports", "dre", month, detail)`.

- [ ] **Testes (falham):**
  - `"os totais são os do servidor"`: a resposta falsa tem um Resultado que **não** é a soma das linhas, e a tela mostra o do servidor.
  - `"linha restrita sem children"`.
  - `"aviso 'Relatório gerencial, sem valor fiscal.' visível"`.
  - `"parse/serialize: mês inválido cai no mês corrente em America/Sao_Paulo"`.
  - `"sem estimatedTax não renderiza a linha estimada"`.
- [ ] Rode `pnpm --filter @app/web exec vitest run features/dre` → FAIL.
- [ ] Implemente:
  - `PageGuard action="report:view"`.
  - O corpo renderiza só depois de montar (`useIsClient`) e fica dentro de `BlockBoundary`.
  - No computador, tabela; no celular, cartões.
  - Formatação com `formatCents` e `formatPermille`.
  - O seletor de mês e a alternância Grupos/Categorias escrevem na URL.
- [ ] Rode de novo → PASS. Rode `pnpm --filter @app/web exec vitest run lib/routes-list.test.ts`, `pnpm --filter @app/web typecheck` e o biome nos arquivos tocados.
- [ ] Sugira o commit `feat(web): tela da DRE gerencial`.

### Task A6: E2E da DRE — NATIVA

**Files:**
- Modify: `apps/web/e2e/fake-reports.mjs`. A rota `/api/reports/dre` responde por papel: o dono vê tudo; o gerente sem VER_FOLHA recebe a linha "Pessoal (restrito)" sem `children` e sem nomes de folha; o lançador recebe 403; o contador vê tudo.
- Create: `apps/web/e2e/dre.spec.ts`.

- [ ] Specs:
  - `"dono vê a DRE com Resultado e aviso"`.
  - `"troca para Categorias abre sublinhas"`.
  - `"gerente sem VER_FOLHA vê Pessoal (restrito)"`.
  - `"lançador não vê o menu DRE e a rota mostra acesso negado"`.
  - `"celular sem rolagem horizontal"`.
  - `axe` sem violações.
- [ ] Rode `pnpm --filter @app/web exec playwright test e2e/dre.spec.ts e2e/context.spec.ts` → PASS nos dois projetos.
- [ ] Sugira o commit `test(web): e2e da DRE`.

### Task A7: Fechamento da F12a — HAIKU

**Files:** Modify `docs/planos/painel.md` (linha F12: "F12a feita (data); F12b a fazer", com o caminho do desenho e do plano), `docs/planos/andamento.md` (linha do painel) e `docs/escopo-por-fase.md` (RF28 tela `[x]`).

- [ ] Rode `pnpm --filter @app/core test`, `pnpm --filter @app/db test:int -- report-reader`, `pnpm --filter @app/api test:int -- reports` e `pnpm --filter @app/web test` → todos PASS.
- [ ] Atualize os três documentos com os textos acima.
- [ ] Sugira o commit `docs(planos): F12a feita`. Pergunte ao Luís se abre um PR só da F12a.

---

## Subetapa B — Imposto estimado (F12b)

### Task B1: Conferir as regras e criar a migration 0032 — CRÍTICA

**Files:**
- Create: `packages/db/migrations/0032_f12_tax_rules.sql` (só INSERT; sem tabela nova, então não precisa de RLS nem de fixtures) e a entrada no journal do drizzle, gerada por `pnpm db:generate --custom --name f12_tax_rules`.
- Test: `packages/db/test/tax-repo.int.test.ts`.

- [ ] **Passo ⚠️:** despache um subagente `model:"sonnet"` (somente leitura, web) com a lista "Pendências de conferência" do desenho: Anexo I e o artigo da Resolução CGSN 140/2018 para o CNAE 5611-2/01; a tabela do Anexo I de 2026; a Lei 9.249/1995, arts. 15 e 20; as Leis 10.637 e 10.833; o salário mínimo de 2025.
  - Cada valor confirmado ganha a URL no comentário.
  - O que não se confirmar entra com a fonte secundária e `[PROVISÓRIO – P16]`.
  - **Plano B:** se a fonte oficial disser Anexo III para restaurante, o Simples usa a tabela do Anexo III, e o Luís é avisado antes de commitar.
- [ ] **Testes (falham):**
  - `"0032: cada regime tem regra vigente em 2026-12-31"`.
  - `"Simples 2027 tem 6ª faixa 1890"`.
  - `"vigências do mesmo regime não se sobrepõem"`.
  - `"app não insere em tax_rules"`: espera erro de permissão.
- [ ] Rode `pnpm --filter @app/db test:int -- tax-repo` → FAIL.
- [ ] Escreva a migration com os valores das Global Constraints. Use `components` jsonb no formato `TaxRuleComponent[]`. Os rótulos são "DAS", "Simples Nacional (Anexo I)", "PIS", "COFINS", "IRPJ", "CSLL" e "PIS e COFINS (não cumulativos)". Linhas antigas nunca são editadas.
- [ ] Rode de novo → PASS.
- [ ] Deixe ao Luís o comando: `pnpm db:migrate` (com `DATABASE_ADMIN_URL` exportada).
- [ ] Sugira o commit `feat(db): regras provisórias do imposto estimado (P16)`.

### Task B2: Core do imposto — parâmetros, RBT12, soma, permissão e contratos — CRÍTICA

**Files:**
- Modify:
  - `packages/core/src/tax/tax.ts` e `tax.test.ts`.
  - `packages/core/src/errors/domain-errors.ts`: `TaxSettingsInvalid` ganha `reason: "regime_required" | "params_missing"` e `missing?: string[]`.
  - `packages/core/src/permissions/permissions.ts` e `permissions.test.ts`: ação `tax:configure` só em `owner`.
  - `packages/core/src/contracts/reports.ts`: o novo `estimatedTaxSchema`, usado no summary e na DRE.
  - `packages/core/src/contracts/settings.ts`: `taxSettingsResponseSchema` e `taxSettingsUpdateSchema`.

**Interfaces — Produces:**
```ts
export const TAX_REQUIRED_PARAMS: Readonly<Record<TaxRegime, readonly ("rbt12Cents"|"creditsCents")[]>>; // P16
export function validateTaxSettings(input: { enabled: boolean; regime: TaxRegimeChoice | null;
  params: Readonly<Record<string, number>>; historyComplete: boolean }): Result<true, TaxError>;
export function resolveRbt12(i: { historyCents: number; historyComplete: boolean; informedCents: number | undefined })
  : { cents: number; source: "history" | "informed" } | null;
export interface MonthEstimate { month: string; amountCents: number; components: readonly { label: string; amountCents: number }[]; rbt12Source?: "history" | "informed" }
export interface EstimateIssue { month: string; reason: "rule_missing" | "param_missing" }
export function sumEstimates(months: readonly MonthEstimate[], issues: readonly EstimateIssue[], grossRevenueCents: number)
  : { amountCents: number | null; revenueSharePermille: number | null };
// contracts/reports.ts
export const estimatedTaxSchema = z.object({ amountCents: z.int().nullable(), revenueSharePermille: z.int().nullable(),
  regime: z.enum(TAX_REGIMES), months: z.array(monthEstimateSchema), issues: z.array(issueSchema),
  disclaimer: z.literal(TAX_DISCLAIMER) }).strict();
// contracts/settings.ts
taxSettingsResponseSchema = { enabled, current: { validFrom, regime, params } | null, periods: [...],
  requiredParams: Record<regime, string[]>, historyComplete: boolean }
taxSettingsUpdateSchema = { enabled: boolean, regime: enum(TAX_REGIME_CHOICES), validFrom: /^\d{4}-\d{2}-01$/,
  params: { rbt12Cents?: int ≥ 0, creditsCents?: int ≥ 0 } .strict() }
```
O `validateTaxSettings` antigo (só `enabled` e `regime`) passa a receber `params` e `historyComplete`. Nesta tarefa, atualize também o único chamador: `packages/db/src/tax-repo.ts` ganha `historyComplete: boolean` em `TaxSettingsInput` e o repassa, com `params`, ao validador. Assim o typecheck inteiro fecha verde.

- [ ] **Testes (falham):**
  - `"CA04: Simples sem rbt12 e histórico incompleto → params_missing ['rbt12Cents']"`.
  - `"Simples com histórico completo ativa sem rbt12"`.
  - `"Real exige creditsCents e aceita 0"`.
  - `"not_sure não ativa"`.
  - `"resolveRbt12: histórico completo usa histórico; incompleto usa informado; incompleto sem informado → null"`.
  - `"sumEstimates: qualquer issue → amountCents null"`.
  - `"sumEstimates: receita 0 → revenueSharePermille null"`.
  - `"tax:configure só do dono"`, para os quatro papéis e o gerente com VER_FOLHA.
  - `"estimatedTaxSchema recusa disclaimer diferente"`.
- [ ] Rode `pnpm --filter @app/core exec vitest run src/tax src/permissions src/contracts` → FAIL.
- [ ] Implemente. `TAX_REQUIRED_PARAMS` ganha o comentário `[PROVISÓRIO – P16]`. O `sumEstimates` usa `ratioPermille`.
- [ ] Rode de novo → PASS. Rode `pnpm typecheck` inteiro, porque o contrato é compartilhado (gatilho da skill `testes-direcionados`).
- [ ] Sugira o commit `feat(core): parâmetros, RBT12 e contratos do imposto estimado`.

### Task B3: Consultas de receita para o imposto e `tax-repo` — CRÍTICA

**Files:** Modify `packages/db/src/tax-repo.ts` e `packages/db/src/report-reader.ts`. Test `packages/db/test/tax-repo.int.test.ts` e `report-reader.int.test.ts`.

**Interfaces — Consumes:** `validateTaxSettings` novo (B2). **Produces:**
```ts
reportReader.revenueByMonth(tx, scope: ReportScope, period: Period): Promise<readonly { month: string; grossRevenueCents: number }[]> // inclui meses com 0
taxRepo.companyRevenueHistory(tx, tenantId: string, month: string): Promise<{ historyCents: number; historyComplete: boolean }> // empresa inteira, 12 meses antes de `month`
taxRepo.loadSettingsHistory(tenantId): Promise<readonly { validFrom; enabled; regime; params }[]>
taxRepo.launchedTaxByMonth(tx, scope, period): Promise<readonly { month: string; amountCents: number }[]> // categoria LAUNCHED_TAX_CATEGORY_NAME (sistema) + subcategorias
export const LAUNCHED_TAX_CATEGORY_NAME = "Impostos sobre faturamento";
```
As funções que recebem `tx` rodam dentro do `withTenant` de quem chama (um só por requisição). O `companyRevenueHistory` ignora o recorte de unidades **de propósito** (o RBT12 é da empresa) e nunca é exposto ao ator.

- [ ] **Testes (falham):**
  - `"revenueByMonth devolve 0 em mês sem receita e respeita unidades"`.
  - `"companyRevenueHistory soma 12 meses anteriores, todas as unidades, sem lixeira"`.
  - `"historyComplete falso quando a 1ª receita é posterior a M−12"`.
  - `"launchedTaxByMonth inclui subcategoria do dono e exclui outra dedução"`.
  - `"duas empresas"`.
  - `"saveSettings recusa ativar Simples sem rbt12 com histórico incompleto"`.
- [ ] Rode `pnpm --filter @app/db test:int -- tax-repo report-reader` → FAIL.
- [ ] Implemente com `sql` parametrizado e `generate_series` para os meses vazios.
- [ ] Rode de novo → PASS. Rode `pnpm --filter @app/db typecheck`.
- [ ] Sugira o commit `feat(db): receita por mês, RBT12 e imposto lançado`.

### Task B4: Serviço `estimateForPeriod` ligado no summary e na DRE — CRÍTICA

**Files:**
- Create: `apps/api/src/modules/reports/tax-estimate.ts` e `tax-estimate.test.ts` (unitário, com repositório falso).
- Modify: `apps/api/src/http/reports/reports-routes.ts`, `apps/api/src/composition.ts` (liga o `createTaxRepo`) e `apps/api/test/reports.int.test.ts`.

**Interfaces — Consumes:** B2 e B3. **Produces:**
```ts
export function estimateForPeriod(tx: Transaction, deps: { taxRepo: TaxRepo; reportReader: typeof reportReader },
  tenantId: string, scope: ReportScope, period: Period): Promise<EstimatedTax | null> // null = opção desligada
```

- [ ] **Testes (falham):**
  - `"desligado → null e a rota não envia a chave"` (RF39.CA01, RF27.CA08: `"estimatedTax" in body === false` no summary e na DRE).
  - `"CA02: Simples, um mês, igual a cálculo independente"`: alíquota efetiva escrita à mão no teste, sem chamar `estimateTax`.
  - `"troca de regime no meio do período"` (Review Focus 1).
  - `"dez/2026 19,00% e jan/2027 18,90%; MEI jan/2027 → issue rule_missing"` (Review Focus 2, CA03).
  - `"mês antes do início do regime não entra"`.
  - `"gerente: estimativa sobre a receita das unidades dele, corpo cru sem rbt12"` (Review Focus 4).
  - `"DRE traz a linha estimada só com a opção ligada"`.
  - `"mês sem receita: Simples 0, MEI 8205"` (Review Focus 5).
- [ ] Rode `pnpm --filter @app/api exec vitest run src/modules/reports/tax-estimate.test.ts` e `pnpm --filter @app/api test:int -- reports` → FAIL.
- [ ] Implemente. Para cada mês de `revenueByMonth`:
  - No Simples, resolva o RBT12 (`companyRevenueHistory` + `resolveRbt12`) e injete `rbt12Cents` numa cópia dos `params`.
  - Chame `estimateTax` e junte os `issues`.
  - Feche com `sumEstimates`.
  - No summary e na DRE, use spread condicional (a chave some quando o resultado é `null`), dentro do mesmo `withTenant`.
- [ ] Rode de novo → PASS. Rode `pnpm --filter @app/api typecheck`.
- [ ] Sugira o commit `feat(api): imposto estimado no dashboard e na DRE`.

### Task B5: Rotas `GET` e `PUT /api/settings/tax` — CRÍTICA

**Files:** Create `apps/api/src/http/settings/tax-routes.ts` (registrada como as outras de `settings/`). Modify `apps/api/test/support/route-matrix.ts`. Test `apps/api/test/settings-tax.int.test.ts`.

**Interfaces — Consumes:** `taxSettingsResponseSchema`, `taxSettingsUpdateSchema` e `tax:configure` (B2); `taxRepo` (B3). **Produces:** `GET /api/settings/tax` e `PUT /api/settings/tax` → 200 `TaxSettingsResponse`; 422 `{ code: "tax_settings_invalid", reason, missing? }`.

- [ ] **Testes (falham):**
  - Linhas na `ROUTE_MATRIX`: gerente, lançador e contador recebem 403 no GET e no PUT.
  - `"CA04: ativar Simples sem rbt12 com histórico incompleto → 422 missing ['rbt12Cents']"`.
  - `"PUT grava auditoria tax_settings_changed com antes/depois"` (RF39.R8).
  - `"desligar some a estimativa no summary"`.
  - `"troca de regime a partir de mês novo cria período novo; mês anterior mantém o antigo"` (RF39.R2).
  - `"conta somente leitura → recusa como as outras escritas de settings"`.
  - `"Origin hostil → 403"` (hook global).
  - `"duas empresas"`.
- [ ] Rode `pnpm --filter @app/api test:int -- settings-tax` → FAIL.
- [ ] Implemente com `requirePanelContext`, `requireTenantRoute`, `requirePermission("tax:configure")` e o mesmo guard de conta gravável das outras rotas de settings.
  - O `historyComplete` sai de `companyRevenueHistory` para o mês de `validFrom`, num `withTenant` de leitura.
  - Depois, chame `saveSettings`, que abre a própria transação e grava a auditoria.
  - A resposta passa por `parse`.
- [ ] Rode de novo → PASS.
- [ ] Sugira o commit `feat(api): configuração do imposto estimado`.

### Task B6: Aba "Imposto estimado" no XLSX — CRÍTICA

**Files:** Modify `apps/api/src/modules/exports/generate-export.ts` (junto das abas "Lançamentos" e "Histórico") e `packages/core/src/exports/columns.ts` (`TAX_EXPORT_COLUMNS`). Test `apps/api/test/exports-worker.int.test.ts`.

**Interfaces — Consumes:** `estimateForPeriod` (B4) e `launchedTaxByMonth` (B3).

- [ ] **Testes (falham):**
  - `"opção ligada: XLSX tem a aba 'Imposto estimado' com aviso na 1ª linha e uma linha por mês"`.
  - `"colunas: Mês, Regime, componentes, Total estimado, Imposto lançado"`.
  - `"opção desligada: sem a aba"`.
  - `"CSV inalterado"`.
  - `"mês com issue mostra o motivo, não zero"`.
  - `"gerente exporta: estimativa no recorte dele"`.
- [ ] Rode `pnpm --filter @app/api test:int -- exports-worker` → FAIL.
- [ ] Implemente. O período é o filtro de datas da exportação, e o recorte é o mesmo do pedido.
- [ ] Rode de novo → PASS.
- [ ] Sugira o commit `feat(api): imposto estimado na exportação XLSX`.

### Task B7: Tela `/configuracoes/imposto` — NATIVA

**Files:**
- Create: `apps/web/app/(app)/configuracoes/imposto/page.tsx` (`PageGuard action="tax:configure"`), `apps/web/features/settings/tax/{tax-api.ts,use-tax-settings.ts,tax-settings-form.tsx,tax-settings-form.test.tsx}`.
- Modify: `apps/web/features/settings/settings-pages.tsx` (cartão "Imposto estimado"), `apps/web/e2e/routes.ts` e `apps/web/e2e/fake-settings.mjs` (GET e PUT da rota, com 403 para quem não é dono).

- [ ] **Testes (falham):**
  - `"422 mostra a lista do que falta"`.
  - `"Não sei desabilita ativar"`.
  - `"campo RBT12 só aparece no Simples com historyComplete falso"`.
  - `"aviso do R7 sempre visível"`.
  - `"duplo clique envia uma vez"` (trava `useRef`).
  - `"invalida tenantKey(ctx,'reports') ao salvar"`.
- [ ] Rode `pnpm --filter @app/web exec vitest run features/settings/tax` → FAIL.
- [ ] Implemente com React Hook Form, `select` nativo, `MoneyInput` para os centavos e o mês "a partir de" (envia `AAAA-MM-01`). Os textos de erro vêm de um mapa por código.
- [ ] Rode de novo → PASS. Rode `pnpm --filter @app/web typecheck` e o biome nos arquivos tocados.
- [ ] Sugira o commit `feat(web): configuração do imposto estimado`.

### Task B8: Cartão no dashboard e linha estimada na DRE — NATIVA

**Files:** Modify `apps/web/features/dashboard/indicator-cards.tsx` e `.test.tsx`, `apps/web/features/dre/dre-table.tsx` e `dre-screen.test.tsx`.

- [ ] **Testes (falham):**
  - `"sem a chave estimatedTax não há cartão"` (RF27.CA08).
  - `"cartão mostra valor, % e o TAX_DISCLAIMER"`.
  - `"com issues mostra 'Sem regra de cálculo para <mês>' e não mostra zero"`.
  - `"DRE: linha estimada abaixo das Deduções, componentes como sublinhas, aviso"`.
  - `"RBT12: mostra só a origem"`.
- [ ] Rode `pnpm --filter @app/web exec vitest run features/dashboard features/dre` → FAIL.
- [ ] Implemente.
- [ ] Rode de novo → PASS.
- [ ] Sugira o commit `feat(web): imposto estimado no dashboard e na DRE`.

### Task B9: E2E do imposto — NATIVA

**Files:** Modify `apps/web/e2e/fake-reports.mjs` (`estimatedTax` só quando a configuração falsa estiver ligada, compartilhando o estado com o `fake-settings.mjs`). Create `apps/web/e2e/tax.spec.ts`.

- [ ] Specs:
  - `"dono liga Simples, informa RBT12 e vê cartão e linha na DRE com aviso"`: é o "Pronto quando" da F12.
  - `"desliga e o cartão some"`.
  - `"gerente não vê Configurações > Imposto"`.
  - `"celular sem rolagem horizontal"`.
  - `axe`.
- [ ] Rode `pnpm --filter @app/web exec playwright test e2e/tax.spec.ts e2e/dashboard.spec.ts e2e/dre.spec.ts` → PASS.
- [ ] Sugira o commit `test(web): e2e do imposto estimado`.

### Task B10: Fechamento da F12 — NATIVA

**Files:** Modify:
- `docs/planos/painel.md`: linha F12 "Feita", com desenho e plano.
- `docs/planos/andamento.md`: fecha a F4-3 e anota na P16 os itens fora do cálculo (ICMS/ISS, IRPJ/CSLL do Real, adicional do IRPJ, acréscimo acima de R$ 5 mi, Anexo I só) e os valores ⚠️ não confirmados.
- `docs/planos/pendencias.md`: tira a F4-3 e acrescenta as pendências novas.
- `docs/escopo-por-fase.md`: RF39 `[x]`.
- `apps/web/CLAUDE.md`: só se surgiu armadilha.

**Create:** `docs/planos/f12-roteiro.md`, o roteiro à mão: dono ativa o Simples, confere o cálculo contra uma planilha feita à mão, troca o regime, o gerente sem VER_FOLHA abre a DRE e o XLSX ganha a aba.

- [ ] Rode `pnpm typecheck && pnpm lint && pnpm test`, `pnpm test:int` e `CI=true pnpm --filter @app/web exec playwright test` → tudo PASS (gatilho: contrato compartilhado e migration).
- [ ] Revisão final em Opus sobre o diff das CRÍTICAS (política de `classes-e-modelos.md`).
- [ ] Atualize os documentos e proponha (sem criar) regras e skills para o que repetiu. Candidata: incluir a DRE em `rota-de-relatorio.md`.
- [ ] Lembre o Luís: `pnpm db:migrate` (0032) no banco de desenvolvimento.
- [ ] Sugira o commit `docs(planos): F12 feita`.
