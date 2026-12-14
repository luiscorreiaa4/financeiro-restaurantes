# F13b: Importações e XML no painel — plano de implementação

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Dono e gerente importam planilha, relatório de vendas e extrato pelo painel, com mapeamento, prévia, conciliação, confirmação e desfazer; dono, gerente e lançador enviam XML de NF-e.

**Architecture:** Só `apps/web` (a API é da E14): `ApiClient.postBinary`, `features/imports` (cliente, hooks com polling, textos, telas), três rotas em `app/(app)/importacoes`, botão de XML em `/lancamentos`, API falsa `e2e/fake-imports.mjs`. `next.config.ts` sobe o limite do proxy.

**Tech Stack:** Next.js 16.4.6 App Router, TanStack Query, Zod (`@app/core/contracts` imports), Vitest + Testing Library, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-10-f13-contador-importacoes-design.md` (parte F13b).

### Global Constraints
- 10 MiB = `DOCUMENT_MAX_BYTES` (10485760, `packages/core/src/media/documents.ts:2`): a tela recusa `file.size > DOCUMENT_MAX_BYTES` antes de enviar, com "O arquivo passa de 10 MB."
- `experimental.proxyClientMaxBodySize: "12mb"` em `apps/web/next.config.ts` (✅ `next/dist/server/config-shared.js:289`, padrão 10 MiB e corte silencioso).
- Polling: 3000 ms só com `status` `analyzing` ou `importing`.
- Linhas por página 50 (`IMPORT_ROWS_PAGE`); prévia 20 (`IMPORT_PREVIEW_ROWS`); desfazer até 30 dias (`UNDO_WINDOW_DAYS`) — a tela mostra a data-limite `completedAt + 30 dias` formatada, sem decidir (a API decide).
- `X-Client-Request-Id` (UUID v4) por tentativa; só troca depois de 2xx; trava `useRef`.
- A tela não soma nem reordena; `cells` e descrições só como texto; centavos por `formatCents`, datas por `formatBusinessDate`.
- Aviso da planilha (E14b-5): "Sem coluna de categoria, salários entram como despesa comum e ficam visíveis a quem não vê a folha."
- Menu: `{ href: "/importacoes", label: "Importações", action: "import:data" }` depois de "Exportações".
- Nenhuma dependência nova; componentes de `components/ui` existentes e `input type="radio"`/`select` nativos.

### Review Focus
1. Arquivo de 10 MiB + 1 byte com a checagem da tela contornada chega **inteiro** à API (a API falsa registra o tamanho recebido e responde 413) — Tarefa B9.
2. Duplo clique em "Enviar" faz uma chamada; erro de rede seguido de novo clique reenvia a **mesma** chave — Tarefa B4.
3. `canSeeRows: false` não dispara `GET /rows` nem `GET /api/entries/:id` — Tarefa B6.
4. Depois de "Aplicar mapeamento" (status volta a `analyzing`) o polling recomeça e para em `awaiting_confirmation` — Tarefa B3.
5. Célula com `<img src=x onerror=alert(1)>` aparece como texto no mapeamento e nas linhas — Tarefa B7.

---

### Tarefa B1: Upload binário no cliente e limite do proxy — NATIVA

**Files:** Modify `apps/web/lib/api/client.ts` (método novo), `apps/web/next.config.ts`; Test `apps/web/lib/api/client.test.ts` (existente ou novo).

**Interfaces — Produces:**
```ts
postBinary<T>(path: string, body: Blob, options: { headers?: Record<string, string> }, schema: z.ZodType<T>): Promise<T>;
```
Mesmo tratamento de erro dos outros métodos (`ApiError` com `status` e `body`, `onError`, `x-context`, `credentials: "include"`), `content-type: application/octet-stream`.

- [ ] **Passo 1:** Testes: `it("postBinary manda o Blob sem JSON.stringify, com octet-stream e os cabeçalhos dados")`; `it("postBinary leva X-Context")`; `it("erro 413 vira ApiError com body {code:'file_too_large'}")`; `it("resposta fora do schema vira ApiError")`.
- [ ] **Passo 2:** FAIL → implementar (extrair o envio comum se o arquivo já tiver um `request` interno) → PASS: `pnpm --filter @app/web test -- client`.
- [ ] **Passo 3:** `next.config.ts`: `experimental: { ...existente, proxyClientMaxBodySize: "12mb" }`. Rodar `pnpm --filter @app/web build` e conferir que a opção é aceita (sem aviso de chave desconhecida). **Plano B** se o build recusar: Route Handler `app/api/imports/route.ts` que repassa o corpo com `fetch(API_URL + "/api/imports" + search, { method: "POST", body: request.body, duplex: "half", headers })` — parar e avisar o Luís antes de adotar.
- [ ] **Passo 4:** Sugerir commit `feat(web): envio binário no cliente da API e limite do proxy em 12 MB`.

### Tarefa B2: Textos e rótulos das importações — HAIKU

**Files:** Create `apps/web/features/imports/import-texts.ts`; Test `import-texts.test.ts`.

**Interfaces — Produces:** `IMPORT_KIND_LABELS: Record<ImportKind, string>` (`spreadsheet_entries` "Planilha de lançamentos", `sales_report` "Relatório de vendas", `bank_statement` "Extrato bancário (OFX ou CSV)", `nfe_xml` "Nota fiscal (XML)"); `IMPORT_STATUS_LABELS: Record<ImportStatus, string>` ("Analisando", "Aguardando confirmação", "Gravando", "Concluída", "Falhou", "Desfeita"); `IMPORT_ROW_STATUS_LABELS` ("Ok", "Duplicada", "Com erro"); `IMPORT_DECISION_LABELS` ("Importar", "Não importar", "Conciliar"); `IMPORT_ERROR_TEXTS: Record<ImportErrorCode, string>`; `IMPORT_ROW_ERROR_TEXTS: Record<ImportRowErrorCode, string>`; `IMPORT_ACTION_ERROR_TEXTS: Record<"file_too_large" | "empty_file" | "unit_inactive" | "not_found" | "already_submitted" | "queue_unavailable" | "invalid_state" | "entry_taken" | "row_has_error" | "invalid_entry" | "undo_window_closed" | "import_has_restricted" | "conflict" | "forbidden" | "account_read_only", string>`; `importErrorText(code: string): string` (desconhecido → "Não foi possível concluir. Tente de novo."). Tipos `ImportKind`, `ImportStatus`, `ImportRowErrorCode` importados de `@app/core` (exportar de `packages/core/src/imports/types.ts` se ainda não saem).
Textos: escrever um por código, curto, em pt-BR, dizendo o que a pessoa faz (ex.: `match_lost` "O lançamento conciliado mudou ou foi para a lixeira; escolha de novo"; `mapping_needed` "Indique as colunas do arquivo para continuar"; `too_many_rows` "O arquivo passa de 5.000 linhas; divida em partes"; `recipient_mismatch` "A nota é para outro CNPJ").

- [ ] **Passo 1:** Teste `it("todo código do contrato tem texto não vazio")` (percorre `IMPORT_ERROR_CODES` e `IMPORT_ROW_ERROR_CODES` do contrato) e `it("código desconhecido cai no texto genérico")`.
- [ ] **Passo 2:** FAIL → escrever → PASS; `typecheck` (o `Record` acusa código faltando).
- [ ] **Passo 3:** Sugerir commit `feat(web): textos das importações`.

### Tarefa B3: Cliente e hooks das importações — NATIVA

**Files:** Create `apps/web/features/imports/{imports-api.ts,use-imports.ts}`; Test `use-imports.test.tsx`.

**Interfaces — Produces:**
```ts
type ImportsApi = {
  list(cursor?: string): Promise<ImportListResponse>;
  detail(id: string): Promise<ImportDetailResponse>;
  rows(id: string, q: { status?: "ok"|"duplicate"|"error"; cursor?: number }): Promise<ImportRowsResponse>;
  upload(q: ImportUploadQuery, file: Blob, clientRequestId: string): Promise<ImportUploadResponse>;
  setMapping(id: string, body: ImportMappingBody): Promise<ImportResponse>;
  decide(id: string, position: number, body: ImportDecisionBody): Promise<ImportResponse>;
  confirm(id: string, body: ImportConfirmBody): Promise<ImportResponse>;
  undo(id: string): Promise<ImportUndoResponse>;
};
export function importsApi(client: ApiClient): ImportsApi;
export type ImportsScope = { ctx: TenantCtx; api: ImportsApi };
export function useImportsScope(me: FullMe): ImportsScope;
export const IMPORTS_POLL_MS = 3000;
export function isImportBusy(item: ImportItem): boolean; // analyzing | importing
export function useImportList(scope); export function useImportDetail(scope, id, opts?: { intervalMs?: number });
export function useImportRows(scope, id, status, enabled: boolean);
export function useSetMapping(scope, id); useDecideRow(scope, id); useConfirmImport(scope, id); useUndoImport(scope, id);
export function nfeRefusalOf(e: unknown): ImportNfeRefusal | null; // 409/422 com body no schema de recusa
```
Chaves `tenantKey(ctx, "imports")`, `tenantKey(ctx, "imports", id)`, `tenantKey(ctx, "imports", id, "rows", status)`; mutações invalidam `tenantKey(ctx, "imports", id)` e a lista. Upload usa `postBinary` com query `kind`, `unitId`, `fileName` (URLSearchParams) e cabeçalho `X-Client-Request-Id`.

- [ ] **Passo 1:** Testes (fake de `ImportsApi`, timers falsos): `it("consulta de novo a cada 3 s enquanto analyzing e para em awaiting_confirmation")`; `it("depois de setMapping volta a consultar até sair de analyzing")` (Review Focus 4); `it("useImportRows não busca com enabled false")`; `it("nfeRefusalOf reconhece a recusa e ignora outros erros")`.
- [ ] **Passo 2:** FAIL → implementar → PASS: `pnpm --filter @app/web test -- use-imports`.
- [ ] **Passo 3:** Sugerir commit `feat(web): cliente e hooks das importações`.

### Tarefa B4: Envio de arquivo (componente compartilhado) e botão de XML em Lançamentos — NATIVA

**Files:** Create `apps/web/features/imports/{upload-form.tsx,use-upload.ts,nfe-result.tsx,nfe-upload-dialog.tsx}`; Modify `apps/web/features/entries/entries-view.tsx:93-113` (botão "Enviar nota (XML)" com `fiscal:send_xml` e `accountAllows(...).write`), `apps/web/features/entries/entries-screen.tsx` (passa `canSendXml` e o escopo); Test `upload-form.test.tsx`, `nfe-upload-dialog.test.tsx`.

**Interfaces — Produces:**
```ts
function useUpload(scope: ImportsScope): {
  send(input: { kind: ImportKind; unitId: string; file: File }): Promise<
    | { kind: "queued"; item: ImportItem }                  // 202
    | { kind: "nfe_ok"; item: ImportItem; missingCnpj: boolean } // 201/200
    | { kind: "nfe_refused"; refusal: ImportNfeRefusal }
    | { kind: "error"; code: string } >;
  pending: boolean;
}
<UploadForm scope kinds={readonly ImportKind[]} units={{id,name}[]} defaultUnitId onQueued={(item)=>void} />
<NfeResult result={...} />
```
`useUpload` guarda a chave em `useRef`; gera nova só depois de 2xx (`nfe_ok`, `queued`) e de `nfe_refused` (a API gravou a tentativa como recusa); erro de rede, 5xx, 503 e 409 `already_submitted` mantêm a chave (o 409 mostra o texto). Recusa `file.size > DOCUMENT_MAX_BYTES` e arquivo vazio sem chamar a API. `accept`: planilha/relatório `.xlsx,.csv`; extrato `.ofx,.csv`; XML `.xml`.

- [ ] **Passo 1:** Testes: `it("arquivo de 10485761 bytes é recusado sem chamar a API")`; `it("10485760 bytes é enviado")`; `it("duplo clique envia uma vez")`; `it("erro de rede e novo clique reenviam a mesma chave")` (Review Focus 2); `it("depois de sucesso a próxima tentativa usa chave nova")`; `it("planilha mostra o aviso de folha")`; `it("XML ok mostra quantidade, total e aviso de CNPJ")`; `it("nfe_duplicate mostra quando e por quem foi registrada")`; `it("lançador vê o botão Enviar nota (XML)")`; `it("conta somente leitura não vê o botão")`.
- [ ] **Passo 2:** FAIL → implementar → PASS: `pnpm --filter @app/web test -- upload nfe-upload entries-view`.
- [ ] **Passo 3:** Sugerir commit `feat(web): envio de arquivo e XML de NF-e pelo painel (RF31)`.

### Tarefa B5: Lista e nova importação — NATIVA

**Files:** Create `apps/web/app/(app)/importacoes/page.tsx`, `apps/web/app/(app)/importacoes/nova/page.tsx`, `apps/web/features/imports/{imports-list.tsx,new-import-screen.tsx}`; Modify `apps/web/lib/navigation.ts` (item do Global Constraints), `apps/web/e2e/routes.ts` (`"/importacoes"`, `"/importacoes/nova"`); Test `imports-list.test.tsx`, `new-import-screen.test.tsx`, `lib/navigation.test.ts`.

- [ ] **Passo 1:** Testes: `it("lista tipo, unidade, arquivo, situação, contagens, quem e quando")`; `it("Carregar mais usa nextCursor")`; `it("lista vazia explica o que dá para importar")`; `it("nova importação: tipo padrão Planilha de lançamentos, unidade padrão a do contexto")`; `it("ao enfileirar vai para /importacoes/<id>")`; `it("Importações aparece com import:data e some sem")`.
- [ ] **Passo 2:** FAIL → implementar (`PageGuard action="import:data"`; unidades de `GET /api/units` como no seletor) → PASS.
- [ ] **Passo 3:** Sugerir commit `feat(web): lista e nova importação`.

### Tarefa B6: Página do lote — situações, desfazer e visão restrita — NATIVA

**Files:** Create `apps/web/app/(app)/importacoes/[id]/page.tsx`, `apps/web/features/imports/{import-detail-screen.tsx,undo-dialog.tsx,import-summary.tsx}`; Modify `apps/web/e2e/routes.ts` (`"/importacoes/[id]"`); Test `import-detail-screen.test.tsx`.

- [ ] **Passo 1:** Testes, um por situação: `analyzing` ("Analisando o arquivo…"), `importing` ("Gravando os lançamentos…"), `failed` (texto do `errorCode` + link "Enviar outro arquivo"), `completed` (contagens, link `/lancamentos?originChannel=import`, "Desfazer importação" e a data-limite), `undone` (marca e data); `it("desfazer pede confirmação e mostra import_has_restricted com texto")`; `it("canSeeRows false: só situação e contagens, sem mapeamento, prévia nem Confirmar, e nenhuma chamada a rows nem a entries")` (Review Focus 3); `it("404 mostra 'Importação não encontrada nesta empresa…'")`; `it("aviso previousSameFile")`.
- [ ] **Passo 2:** FAIL → implementar (corpo só depois de `useIsClient`, `BlockBoundary` como no dashboard) → PASS.
- [ ] **Passo 3:** Sugerir commit `feat(web): página da importação com situações e desfazer (RF35.Obs1)`.

### Tarefa B7: Mapeamento das colunas — NATIVA

**Files:** Create `apps/web/features/imports/{mapping-editor.tsx,mapping-form.ts}`; Modify `import-detail-screen.tsx`; Test `mapping-editor.test.tsx`, `mapping-form.test.ts`.

**Interfaces — Produces:** `MAPPING_FIELD_LABELS: Record<keyof ColumnMapping["columns"], string>` (data, descrição, valor, débito, crédito, tipo (receita/despesa), categoria, forma de pagamento, canal de venda, fornecedor, pedidos, data de pagamento); `DIRECTION_LABELS: Record<ImportDirectionRule, string>`; `buildMappingBody(form, item): ImportMappingBody` (inclui `kind` só se mudou; `expectedVersion = item.version`).

- [ ] **Passo 1:** Testes: `it("mostra cabeçalho e 5 linhas de amostra como texto")` com célula `<img src=x onerror=alert(1)>` (Review Focus 5: `getByText` acha o texto literal e não há `img` no DOM); `it("cada campo tem seletor com 'Não existe' e as colunas")`; `it("aplicar manda mapping, kind só se mudou e expectedVersion")`; `it("mapping_needed abre a seção destacada")`; `it("OFX (mapping e file nulos) não mostra o editor")`; `it("409 recarrega e avisa que a importação mudou")`.
- [ ] **Passo 2:** FAIL → implementar → PASS.
- [ ] **Passo 3:** Sugerir commit `feat(web): mapeamento das colunas da importação (RF35.R2)`.

### Tarefa B8: Prévia, decisões, conciliação e confirmação — NATIVA

**Files:** Create `apps/web/features/imports/{import-preview.tsx,import-rows.tsx,row-decision.tsx,reconcile-candidates.tsx}`; Modify `import-detail-screen.tsx`; Test `import-preview.test.tsx`, `row-decision.test.tsx`, `reconcile-candidates.test.tsx`.

**Interfaces:** Produces `fetchEntrySummary(client: ApiClient, id: string): Promise<EntryDetail | null>` em `features/imports/imports-api.ts` (`GET /api/entries/:id` com o schema de detalhe de `@app/core/contracts`; 404 → `null`). Não importa `features/entries` (as features não importam umas das outras, `painel.md:157`).

- [ ] **Passo 1:** Testes: `it("totais por mês e direção são os da API, sem soma na tela")` (totais que não batem com as linhas aparecem como vieram); `it("problemas mostram o texto do código")`; `it("filtro de situação pede rows com status e pagina com Carregar mais")`; `it("ok e duplicada alternam Importar/Não importar por PATCH")`; `it("exact mostra 'Já lançado'")`; `it("near mostra 'Conciliar com' e os dados do lançamento")`; `it("candidatos: escolher um manda decision reconcile com entryId")`; `it("candidato 404 mostra 'Lançamento indisponível' e os outros continuam")`; `it("Confirmar manda expectedVersion e passa a Gravando")`; `it("409 invalid_state/entry_taken mostram texto")`.
- [ ] **Passo 2:** FAIL → implementar → PASS.
- [ ] **Passo 3:** Sugerir commit `feat(web): prévia, conciliação e confirmação da importação (RF35.R3, Obs2, Obs5)`.

### Tarefa B9: API falsa e E2E das importações — NATIVA

**Files:** Create `apps/web/e2e/fake-imports.mjs` (`answerImports(method, url, body: Buffer|object, persona)`, `resetImports()`, `lastUploadBytes()`), `apps/web/e2e/imports.spec.ts`; Modify `apps/web/e2e/fake-api.mjs` (import, bloco `/api/imports` antes de `/api/settings` com leitura de corpo bruto `readRaw(req): Promise<Buffer>` para o POST, `resetImports()` no `/__reset`, rota de teste `GET /__imports/last-upload-bytes`, `ACTIONS_BY_ROLE`: `import:data` e `fiscal:send_xml` para dono e gerente, `fiscal:send_xml` para lançador), `apps/web/e2e/fake-entries.mjs` se o detalhe de candidato precisar de ids fixos.
Estado falso: lote `L1` planilha que anda um passo por GET (`analyzing → awaiting_confirmation` com `mapping`, `file`, 3 linhas: ok, duplicada, erro); `L2` extrato com uma linha `near` e uma com dois candidatos; `L3` restrito (`canSeeRows:false`) para o gerente; POST > 10485760 bytes → 413 `file_too_large`; XML `nota-ok.xml` → 201, `nota-repetida.xml` → 409 `nfe_duplicate`.

- [ ] **Passo 1:** Specs (um worker, `__reset` no `beforeEach`/`afterEach`): `test("dono: envia planilha, espera análise, ajusta mapeamento, marca duplicada como Importar, confirma e vê Concluída")`; `test("extrato: concilia a próxima e escolhe um candidato")`; `test("desfazer pede confirmação e mostra Desfeita")`; `test("gerente vê o lote restrito sem linhas")`; `test("lançador envia XML por Lançamentos e vê o resultado")`; `test("arquivo de 10 MiB + 1 contornando a tela chega inteiro e volta 413")` — gera `Buffer.alloc(10485761)`, faz o POST pelo `page.request` na origem do Next (`http://localhost:3100/api/imports?...`) com os cookies da sessão, espera 413 e `lastUploadBytes() === 10485761` (Review Focus 1); `test("360 px sem rolagem e alvos de 44 px em /importacoes, /importacoes/nova e /importacoes/exemplo")`; axe nas três rotas.
- [ ] **Passo 2:** Rodar `pnpm --filter @app/web exec playwright test imports --project="Desktop Chrome"` → corrigir até PASS; depois os dois projetos.
- [ ] **Passo 3:** Se o teste de 10 MiB + 1 falhar com corpo truncado, a premissa do B1 caiu: aplicar o plano B do B1 **só depois de avisar o Luís**.
- [ ] **Passo 4:** Sugerir commit `test(web): E2E das importações e API falsa`.

### Tarefa B10: Fechamento da F13b e da F13 — HAIKU (docs) + verificação

**Files:** Modify `docs/planos/painel.md` (F13 "Feita (data)", nota F13a/F13b, "Atualizado em"), `docs/planos/andamento.md` (fechar E14b-5, E14c-8; E14a-4 continua aberta, sem rota de download), `docs/planos/pendencias.md`, `CLAUDE.md` (Estado atual: F13 feita), `apps/web/CLAUDE.md` (seção "Importações (`features/imports`, F13b)": `postBinary`, limite do proxy e por quê, chave por tentativa, polling, textos exaustivos, visão restrita), `docs/planos/f13-roteiro.md` (parte B).

- [ ] **Passo 1:** `pnpm typecheck && pnpm lint && pnpm test && pnpm test:int` e `CI=true pnpm --filter @app/web test:e2e` → verde (colar o resumo).
- [ ] **Passo 2:** Roteiro parte B (precisa de `pnpm dev`, `pnpm dev:worker` e migrations até 0030 no banco dev): (1) planilha XLSX de 120 linhas → prévia, totais, confirmar, soma igual (RF35.CA01); (2) a mesma de novo → 120 duplicadas (CA02); (3) desfazer → some dos totais (CA03); (4) CSV com cabeçalho estranho → mapear à mão; (5) OFX com uma linha 1 centavo diferente de um lançamento → conciliar e ver "Valor a revisar" (DD-14); (6) XML pelo botão de Lançamentos como lançador; o mesmo XML de novo → recusa com data; (7) link do WhatsApp (`pnpm dev:chat`, `/documento planilha.xlsx`) abre a página do lote; (8) arquivo de 11 MB → recusa na tela.
- [ ] **Passo 3:** `superpowers:requesting-code-review` da F13b (revisor Opus; foco: chave de tentativa, visão restrita, texto puro).
- [ ] **Passo 4:** Sugerir commit `docs: fechamento da F13`.

---

---

## Notas comuns aos dois planos da F13

**Ordem:** F13a inteira, depois F13b. Nenhuma tarefa commita: o último passo de cada uma é **sugerir** a mensagem de commit (Conventional Commits, com o `Co-Authored-By` do ambiente).

**Classes:** HAIKU = mecânica com nomes e comportamento fixados aqui; NATIVA = Sonnet sem subagente; CRÍTICA = subagent-driven com revisor (Sonnet implementa, revisor Opus).

**Verificação (skill `testes-direcionados`):** ciclo no arquivo mexido; ao fim da tarefa, os testes do assunto, `typecheck` do pacote e `pnpm exec biome check <arquivos tocados>`. A suíte inteira (`pnpm typecheck && pnpm lint && pnpm test && pnpm test:int`) só nas tarefas marcadas "gatilho" (migration, contrato compartilhado) e no fechamento.

### Desvios do desenho aprovado

Nenhum. Dois detalhes que o desenho deixou ao construtor e o plano fixou: (1) os dados dos candidatos usam uma função própria em `features/imports` (sem importar `features/entries`, regra de `painel.md:157`); (2) o perfil do contador ganha rota própria `PATCH /api/profile/accountant` em vez de mexer no `PATCH /api/profile/name`.

### Itens ⚠️ da etapa

- Limite do proxy do Next: conferido no código do `node_modules` (✅); a prova em execução é o E2E da B9, com plano B (Route Handler) só com o OK do Luís.
- Nenhum outro: as rotas, o contrato e o `EmailSender` foram lidos no código.

### Contagem por classe

| Plano | HAIKU | NATIVA | CRÍTICA | Total |
|---|---|---|---|---|
| F13a | 2 (A1, A10) | 4 (A4, A7, A8, A9) | 4 (A2, A3, A5, A6) | 10 |
| F13b | 2 (B2, B10) | 8 (B1, B3–B9) | 0 | 10 |

### Verificação de ponta a ponta

F13a: `pnpm test:int` (ativação, convite, revogação), E2E `accountant.spec.ts`, roteiro A (o "Pronto quando" do `painel.md`: o Matheus entra como contador em duas empresas, lê e exporta, perde uma quando o dono revoga). F13b: E2E `imports.spec.ts` com a API falsa e o roteiro B no banco dev com a API real. Pendências do Luís que ficam: `pnpm db:migrate` (0028 a 0031), evals da E14 e os roteiros.
