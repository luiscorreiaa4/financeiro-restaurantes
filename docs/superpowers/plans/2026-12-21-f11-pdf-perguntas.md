# Plano de implementação da F11 (PDF do fechamento mensal e perguntas no painel)

> **Para agentes:** use `/executar-plano <este arquivo>` (por baixo, superpowers:subagent-driven-development nas CRÍTICAS). Passos com `- [ ]`. **Subetapas A e B: os títulos são `### Task A1:` e `### Task B2:`, então a execução extrai os briefs à mão.** Este plano é do **Claude Code** e cobre contratos, servidor, IA e as APIs falsas do E2E. As telas estão em `docs/superpowers/plans/2026-12-21-f11-interface-antigravity.md`, executado depois pelo Antigravity a partir de A2, A3, B2 e B3.

**Goal:** o dono, o gerente e o contador baixam o PDF do fechamento do mês igual à DRE na tela (RF28) e fazem perguntas sobre os números no painel, respondidas pelas consultas do RF20 com os números do banco (RF30).

**Architecture:**
- **PDF:** a montagem da DRE sai da rota para um serviço único (`loadDreReport`). A rota nova `POST /api/reports/dre/pdf` usa esse serviço, monta um modelo puro no core (`dreDocument`) e desenha com um escritor fino sobre a biblioteca de PDF, na hora, sem fila nem arquivo. A tabela `report_pdfs` registra cada geração para a lista do RF28.
- **Perguntas:** interpretador do painel em `packages/ai` (as ferramentas da E12, mais `sem_consulta`, até 3 chamadas). Os ramos da E12 passam a devolver um resultado estruturado (`QueryOutcome`); o WhatsApp formata esse resultado no mesmo texto de hoje e o painel o converte no contrato `ask`. A tabela `ask_history` guarda a pergunta e as consultas resolvidas, sem valores; reabrir refaz as consultas.
- A tela só formata. A IA nunca vê números e nenhum texto dela aparece.

**Tech Stack:** Fastify + Zod, Drizzle/Postgres (RLS), pg-boss 12.38, `@anthropic-ai/sdk` 1.3, Next.js App Router + TanStack Query + Recharts, Vitest, Testcontainers e Playwright. **Dependência nova (aprovada pelo Luís em 21/12/2026 após a pesquisa de adoção):** `pdfkit` 0.21 em `apps/api` e `@types/pdfkit` 0.17 em dev.

**Spec:** `docs/superpowers/specs/2026-12-21-f11-pdf-perguntas-design.md`.

**Origem:** `docs/planos/painel.md`, F11 (DD-53). **Requisitos:** versão 1.32 na abertura do plano; a Task A1 sobe para 1.34. **Números reservados (Luís, 21/12/2026):** a F9 (Codex) fica com DD-55 e requisitos 1.33; a F11 fica com **DD-56** e **1.34**, mesmo que a F9 ainda não tenha sido integrada quando a A1 rodar.

**Execução em paralelo com a F9 (Luís, 21/12/2026):** F9 e F11 rodam em worktrees separados, com branches independentes a partir da `main`. **A F9 tem prioridade na integração das migrations:** a F11 não integra migration antes da F9 e, depois que a F9 entrar na `main`, atualiza a branch e gera as migrations definitivas (Global Constraints, "Migrations").

**Fora do escopo:** envio do PDF por e-mail (RF34.Obs4, F8 e E13b); pacote do contador (RF29.Obs2); amostras anonimizadas das perguntas (RF30.Obs3, segunda frase; pendência F11-1); consultas novas além das oito do RF20; custo de IA por usuário; as decisões F4-1 e F12-4 (seguem com os sócios; tela, XLSX e PDF herdam a decisão).

## Global Constraints

- Mensagens de commit são sugestões. Só fazer commit ou push a pedido explícito do Luís.
- **Dinheiro em centavos inteiros e percentual em décimos de ponto** (RNF13, regra inegociável 1). O PDF e a tela só formatam.
- **A IA só escolhe consultas e parâmetros** (RNF13.R3, RF30.R1, regra 3). O interpretador recebe texto, data de hoje e nomes das unidades de acesso; nunca resultados. Nenhum texto gerado pela IA vai para a resposta.
- **Folha:** `sensivel-falha-fechado.md`. Na DRE e no PDF, "Pessoal (restrito)" com valor e sem nome (DD-41, DD-52 item 6). Nas perguntas, totais sem a categoria sensível e `restricted: true` (RF20.R5, DD-45). Nenhum nome de categoria sensível sai para quem não vê folha.
- **Permissões:** `report:view` em `POST /api/reports/dre/pdf`, `GET /api/reports/dre/pdfs` e em todas as rotas `/api/ask*`, nesta ordem: `requirePanelContext`, `requireTenantRoute`, `requirePermission("report:view")`. O lançador recebe 403 (matriz 2.3). A exportação (F5) não muda.
- **Textos fixos (constantes únicas no core):** "Relatório gerencial, sem valor fiscal." (RF28.Obs2); "Ainda não sei responder isso com os dados do sistema." (RF30.Obs2); "Não inclui valores restritos." (RF20.R5); "Você não tem acesso a esse dado." (RF30.CA02, `[PROVISÓRIO – P08]`); "Não entendi o período, a unidade ou o item. Pode escrever com mais detalhes?" (`[PROVISÓRIO – P08]`).
- **Constantes:** `ASK_MAX_QUERIES = 3` (RF30.R1); `ASK_QUESTION_MAX = 500` (RF30); `ASK_HISTORY_DAYS = 90` (RF30.Obs3); `ASK_PER_USER_PER_HOUR = 60` e `DRE_PDF_PER_USER_PER_HOUR = 30` (limites técnicos, não são cota; DD-56).
- **`ask_history` e `report_pdfs` nunca guardam valores**; `ai_usage` com `inbound_message_id` nulo (regra 8, como `analyze-import.ts:508`).
- **Respostas do WhatsApp não mudam** (texto e números).
- **Migrations.** A F9 integra primeiro. Preferir adiar a geração de A7 e B7 até atualizar a branch com a `main` que contém a F9. Se precisar antecipar, usar apenas bancos descartáveis. Para refazer uma migration provisória, conferir pelo diff a autoria do SQL, dos snapshots e das entradas de `_journal.json`. Preservar o histórico da F9 e todo histórico compartilhado. Retirar apenas artefatos exclusivos da F11 ainda não distribuídos nem aplicados em banco persistente. Atualizar a base, rodar `pnpm db:generate`, revisar SQL, índices, FKs, RLS e GRANT/REVOKE de `tabela-nova.md`. Se já distribuída ou aplicada, interromper a renumeração e coordenar uma correção incremental. Rodar `pnpm --filter @app/db test:int` e renovar os pareceres afetados. Só o Luís roda `pnpm db:migrate` com a sequência definitiva.
- **Situação da conta.** Usar `accountAllows` da F9. PDF e perguntas continuam disponíveis como leitura autorizada em `read_only`. Em `canceled`, somente o dono até o fim de D90. Negar após D90, mesmo com entrega pendente, e em `closed`. Conferir também a lista e a reabertura. Na integração, estender B6 da F9 aos dados e jobs novos da F11 e provar que o encerramento não deixa dados nem permite recriá-los.
- **Arquivos compartilhados com a F9** (`composition.ts`, `schema/index.ts`, `contracts/index.ts`, `isolation.int.test.ts`, `fixtures.ts`, `e2e/fake-api.mjs`, `painel.md`, `andamento.md`, `pendencias.md`): limite o diff às alterações da F11. Ao integrar, preserve os registros e contratos da F9 e revise as conexões entre os módulos.
- **Evals:** só com OK do Luís (gasta crédito).

## Review Focus

1. **PDF igual à tela para o mesmo ator e mês, inclusive gerente sem VER_FOLHA e com imposto ligado** → A4 (serviço único), A5 (modelo), A8 (integração).
2. **Lançador e unidade de outra empresa no PDF e na lista** → A8.
3. **Registro de PDF e histórico de outro usuário da mesma empresa** → A7, B7 (isolamento) e A8, B8 (404 ou lista vazia).
4. **Refatoração dos ramos não muda o WhatsApp** → B5 (igualdade de texto por tipo).
5. **Gerente sem VER_FOLHA pergunta "quanto paguei de salário em setembro?"** → B4 (core) e B8 (integração, CA02).
6. **Pergunta sem consulta: nenhum número na resposta** → B8 (CA03, corpo cru).
7. **Reabrir pergunta depois de perder a unidade, e reenvio com o mesmo `clientRequestId`** → B8.
8. **Texto da IA (`perguntar`, item) não aparece na resposta** → B6 e B8.

## Contagem por classe

| Classe | Tarefas |
|---|---|
| HAIKU | nenhuma |
| NATIVA | A1, A10, B11 |
| CRÍTICA (revisor Opus em todas) | A2, A3, A4, A5, A6, A7, A8, B2, B3, B4, B5, B6, B7, B8, B9 |

Revisões: uma Opus independente por CRÍTICA e uma **revisão conjunta** por subetapa (A9 e B10), com os contratos, as APIs falsas e os pontos de integração. O plano da interface tem as próprias revisões no Antigravity (Gemini Carbon).

Enquanto a F9 não estiver na base, podem avançar A1–A6 e B2–B6 conforme as dependências e a tabela aprovada. A7 e B7 só ficam concluídas com os testes de encerramento sobre a F9 integrada. Antes de executar B7, validar na classificação a proposta de `ask_attempts` da seção 5.4 do desenho e seu prazo de retenção.

---

## Subetapa A — PDF do fechamento mensal (F11a)

### Task A1: Documentos (DD-56, requisitos 1.34, arquitetura, planos) — NATIVA

**RF/CA:** RF28, RF30, DD-53. **Risco:** plano divergir dos requisitos. **Comportamento:** registrar as decisões aprovadas antes do código. **Depende de:** nada.

**Files — Modify:** `docs/decisoes.md` (DD-56), `docs/requisitos.md` (1.34 no topo; notas em RF28 e RF30), `docs/arquitetura.md` (`report_pdfs`, `ask_history` e proposta de reservas `ask_attempts` com colunas), `docs/planos/painel.md` (F11 dividida em F11a e F11b; links do desenho e do plano), `docs/planos/pendencias.md` e `andamento.md` (novas F11-1 e F11-2. E14b-7 fica exclusivamente com a F9), `docs/planos/mapeamento-painel.md` §7 (linhas da F11 marcadas como decididas no DD-56, com link para a seção 9 do desenho).

- [ ] Use os números reservados: DD-56 e 1.34. Se a F9 já estiver na branch, a linha "Versão anterior" do topo de `requisitos.md` cita a 1.33; se ainda não estiver, deixe a 1.32 como anterior e acerte para 1.33 ao integrar depois da F9. Ao integrar, conferir a DD-55, o histórico das versões e a correção ou baixa da E14b-7 pela F9, sem reabrir o item.
- [ ] DD-56 com as quatro decisões do Luís (PDF na hora com registro; biblioteca; recusa do CA02 no painel; F4-1 e F12-4 sem bloquear) e as chamadas técnicas (lista do próprio usuário por 12 meses; reabrir refaz as consultas; até 3 consultas em paralelo; regra de folha do RF20 no painel; texto da IA nunca aparece; limites técnicos; histórico apagado de verdade).
- [ ] RF28: nota do PDF na hora e da lista (DD-56). RF30: notas de R1 (até 3 em paralelo), Obs1 (RF20.R5), Obs3 (90 dias, reabrir refaz), CA02 (recusa).
- [ ] Verificação: `git diff --stat docs/` mostra só esses arquivos; links relativos abrem.
- [ ] Commit: `docs(f11): DD-56 e requisitos 1.34`.

### Task A2: Contrato do PDF e da lista — CRÍTICA

**RF/CA:** RF28 (Pesquisa). **Risco:** contrato compartilhado com a tela. **Depende de:** A1.

**Files:** Modify `packages/core/src/contracts/reports.ts` e `reports.test.ts`.

**Interfaces — Produces:**
```ts
export const DRE_PDF_PER_USER_PER_HOUR = 30;      // DD-56, limite técnico
export const dreReportPdfRequestSchema = dreQuerySchema.extend({ clientRequestId: z.uuid() }).strict();
export const dreReportPdfListQuerySchema = z.object({ month: monthSchema.optional(), unitId: z.uuid().optional() }).strict();
export const dreReportPdfSchema = z.object({ id: z.uuid(), month: monthSchema, detail: z.enum(DRE_DETAILS),
  unitIds: z.array(z.uuid()), unitsLabel: z.string(), createdAt: z.iso.datetime() }).strict();
export const dreReportPdfListSchema = z.object({ items: z.array(dreReportPdfSchema) }).strict();
// A resposta do POST é binária (application/pdf); erros em JSON com { code }.
```
- [ ] Testes: pedido sem `clientRequestId` falha; item sem `unitsLabel` falha; campo extra falha; mês inválido falha.
- [ ] `pnpm --filter @app/core exec vitest run src/contracts/reports.test.ts` FAIL → PASS; `pnpm --filter @app/core typecheck`.
- [ ] Commit: `feat(core): contrato da lista de PDFs da DRE`.

### Task A3: API falsa do E2E para o PDF — CRÍTICA

**Risco:** API falsa que replica permissões. **Depende de:** A2. **Entrega para:** I1, I2.

**Files:** Modify `apps/web/e2e/fake-reports.mjs` (e `fake-api.mjs` se o roteamento pedir); `fake-reports.d.mts`.

- [ ] `POST /api/reports/dre/pdf` devolve um PDF mínimo fixo (`%PDF-1.4` …) com `Content-Disposition`; dono, gerente e contador 200, lançador 403; 429 depois de N pedidos; cada chave nova entra na lista do usuário (a mesma chave não duplica).
- [ ] `GET /api/reports/dre/pdfs?month=&unitId=` devolve só os do usuário, filtrados.
- [ ] Teste do falso com a matriz de papéis, no padrão de `fake-api-restrito.spec.ts`.
- [ ] Commit: `test(web): API falsa do PDF da DRE`.

### Task A4: Serviço único `loadDreReport` — CRÍTICA

**RF/CA:** RF28.CA01, CA02. **Risco:** dinheiro e folha; a rota mudar de resposta. **Depende de:** nada (pode correr junto com A2).

**Files:** Create `apps/api/src/modules/reports/dre-report.ts`; Modify `apps/api/src/http/reports/reports-routes.ts` (GET `/dre`, hoje em :260-281).

**Interfaces — Produces:**
```ts
export async function loadDreReport(deps: DreReportDeps, tx: Tx, input: {
  actor: Actor; scope: ReportScope; month: string; detail: DreDetail;
}): Promise<DreReport>; // já passou por dreReportSchema.parse; estimatedTax só com a opção ligada
```
- [ ] Mova o corpo da rota sem mudar comportamento; a rota fica com guarda, recorte, `withTenant` e `loadDreReport`.
- [ ] Os testes atuais da rota (`reports-routes.test.ts`) e os de integração da DRE passam **sem mudar expectativas**.
- [ ] `pnpm --filter @app/api exec vitest run src/http/reports`, o int da DRE e `pnpm --filter @app/api typecheck`.
- [ ] Commit: `refactor(api): DRE montada por um serviço único`.

### Task A5: Modelo do documento `dreDocument` no core — CRÍTICA

**RF/CA:** RF28.Obs1, Obs2, Obs4, CA02. **Risco:** linha perdida, valor formatado errado, nome sensível. **Depende de:** nada no core (usa o contrato atual da DRE).

**Files:** Create `packages/core/src/reports/dre-document.ts` e `dre-document.test.ts`; Modify `packages/core/src/reports/index.ts`.

**Interfaces — Produces:**
```ts
export const DRE_PDF_DISCLAIMER = "Relatório gerencial, sem valor fiscal.";
export interface DreDocumentHeader { companyName: string; unitsLabel: string; month: string;
  generatedAt: Date }                                  // fuso America/Sao_Paulo no texto
export interface DreDocumentRow { label: string; value: string; share: string; previous: string;
  change: string; bold: boolean; indent: 0 | 1; tag: "informativo" | null }
export interface DreDocument { title: string; headerLines: string[]; rows: DreDocumentRow[];
  informative: DreDocumentRow[]; recurringMissing: string[]; notes: string[] }
export function dreDocument(dre: DreReport, header: DreDocumentHeader): DreDocument;
```
- [ ] Testes (falham): uma linha por linha e filho da DRE, na mesma ordem; valor e % iguais à formatação da borda sobre os números da DRE; subtotal em negrito; restrito com "Pessoal (restrito)" e sem filhos; sem `estimatedTax` → nenhuma linha de imposto nem `TAX_DISCLAIMER`; com ele → linha "Impostos sobre faturamento (estimado)" e o aviso; "Gerado em 21/12/2026 às 14:05" para `2026-12-21T17:05Z`; `previous` nulo vira "—".
- [ ] FAIL → implemente → PASS; `pnpm --filter @app/core typecheck`.
- [ ] Commit: `feat(core): modelo do PDF da DRE`.

### Task A6: Escritor de PDF — CRÍTICA

**Risco:** exposição de dados financeiros, acentos e quebra de página; dependência nova. **Depende de:** A5.

**Files:** Modify `apps/api/package.json` (`pdfkit` ^0.21.0; dev `@types/pdfkit` ^0.17.7; se faltar `headerRows` nos tipos, `declare module` local), `pnpm-lock.yaml`; Create `apps/api/src/infra/reports/pdf-writer.ts` e teste.

**Interfaces — Produces:**
```ts
export interface PdfSurface { /* texto, tabela com cabeçalho repetido, quebra de página, rodapé, end(): Promise<Uint8Array> */ }
export function writeDrePdf(doc: DreDocument, surface?: PdfSurface): Promise<Uint8Array>;
```
- [ ] **Primeiro passo (prova):** com a biblioteca real e sem compressão, escreva "Ç ã é Variação Líquida"; o arquivo começa com `%PDF-` e os glifos saem nas fontes padrão. Se falhar, aplique o plano B (TTF livre com `registerFont`, arquivo de fonte versionado com a licença) e registre no DD-56.
- [ ] Teste com superfície que grava: cada linha do `DreDocument` vira uma chamada, na ordem; negrito nos subtotais; rodapé "Página n de m" em todas as páginas com 80 linhas.
- [ ] Fumaça: 80 linhas geram 2 ou mais páginas. Medir o tempo de geração de um fechamento típico e registrar a comparação com a meta de 1 s, incluindo a rota em A8.
- [ ] `pnpm --filter @app/api exec vitest run src/infra/reports/pdf-writer.test.ts`; typecheck; `pnpm exec biome check` nos arquivos.
- [ ] Commit: `feat(api): escritor de PDF da DRE`.

### Task A7: Tabela `report_pdfs` e loja — CRÍTICA

**RF/CA:** RF28 (Pesquisa); RNF02. **Risco:** RLS, GRANT, isolamento. **Depende de:** A1.

**Files:** Modify `packages/db/schema/` (novo `report-pdfs.ts` ou junto dos relatórios) e `index.ts`; migration via `pnpm db:generate` com GRANT/REVOKE à mão; Create `packages/db/src/report-pdf-store.ts`; Modify `packages/db/test/isolation.int.test.ts`, `packages/db/test/fixtures.ts`, `schema.test.ts` se existir o padrão.

- [ ] `tabela-nova.md`: RLS e FORCE por `tenant_id`; `appendOnly`; SELECT e INSERT ao papel do app; `month` sempre dia 1 (CHECK); `detail` CHECK; índice único `(tenant_id, user_id, client_request_id)`; índice `(tenant_id, user_id, created_at desc)`.
- [ ] Loja: `findByClientRequest(tx, userId, clientRequestId)`, `record(tx, {...})` (conflito na chave não grava de novo), `listOwn(tx, userId, { month?, unitId?, since })`, `countSince(tx, userId, since)`.
- [ ] Testes: isolamento com duas empresas; usuário A não vê os do B; UPDATE e DELETE negados. Integrar `report_pdfs` à eliminação privilegiada da F9 sem ampliar os privilégios do app. Testar duas empresas e ausência de artefato PDF persistido.
- [ ] `pnpm --filter @app/db test:int`; typecheck. Commit: `feat(db): registro dos PDFs da DRE`.

### Task A8: Rotas do PDF e da lista — CRÍTICA

**RF/CA:** RF28.CA01, CA02, Obs2, Pesquisa. **Risco:** autorização, folha. **Depende de:** A2, A4, A5, A6, A7.

**Files:** Modify `apps/api/src/http/reports/reports-routes.ts`, `apps/api/src/composition.ts`, `ROUTE_MATRIX`; Create `apps/api/test/dre-pdf.int.test.ts`.

- [ ] `POST /api/reports/dre/pdf`: guardas da `rota-de-relatorio.md`; corpo por `dreReportPdfRequestSchema`; um `withTenant` com releitura da chave, limite para novas tentativas, `loadDreReport`, `report_pdfs.record` e cabeçalho (empresa, unidades do recorte); fora da transação, `dreDocument` e `writeDrePdf`; `application/pdf`, `attachment; filename="dre-AAAA-MM.pdf"`, `Cache-Control: no-store`.
- [ ] `GET /api/reports/dre/pdfs?month=&unitId=`: só do usuário, 12 meses, `dreReportPdfListSchema.parse`.
- [ ] Testes de integração (falham), com duas empresas e espião em `writeDrePdf`:
  - dono, outubro: o `DreDocument` passado ao escritor é igual a `dreDocument(corpo de GET /api/reports/dre, mesmo cabeçalho)` (CA01); resposta começa com `%PDF-`;
  - gerente sem VER_FOLHA: o modelo tem "Pessoal (restrito)" e nenhum nome de categoria sensível; `included_sensitive` falso (CA02);
  - imposto ligado: a linha estimada aparece para quem a recebe na DRE e some com a opção desligada;
  - contador gera o PDF (com folha depois do aviso aceito e "Pessoal (restrito)" sem o aviso);
  - lançador 403; unidade de outra empresa 403; 31ª geração na hora 429;
  - repetir a chave com outros filtros usa o recorte original e os dados de agora, sem duplicar a linha. Perda de acesso ao recorte retorna 409 sem dados. Repetir com duas chamadas concorrentes e verificar a releitura após conflito de unicidade,
  - testar `read_only`, `canceled` em D90 e D91 e `closed` conforme as regras globais, inclusive para a lista,
  - lista: só os do usuário, filtrada por mês e unidade; o gerente B da mesma empresa não vê os do dono.
- [ ] Implemente; `pnpm --filter @app/api test:int -- dre-pdf`; typecheck; biome.
- [ ] Commit: `feat(api): PDF do fechamento mensal (RF28)`.

### Task A9: Revisão conjunta da F11a — CRÍTICA (revisor Opus)

**Depende de:** A2 a A8 e da integração da F9 na base com as migrations definitivas (Global Constraints, "Migrations"). Base: o desenho, os caminhos das CRÍTICAS, o contrato, a API falsa e a rota da DRE. Foco: Review Focus 1 a 3. Correções invalidam os pareceres afetados.

### Task A10: Fechamento da F11a — NATIVA

- [ ] `pnpm typecheck && pnpm lint && pnpm test` e `pnpm test:int` (dependência nova é gatilho da suíte inteira).
- [ ] Pendências para o Luís: `pnpm db:migrate`; parte A do roteiro `docs/planos/f11-roteiro.md` (PDF de outubro como dono e como gerente sem VER_FOLHA; abrir no celular; acentos; aviso; lista).
- [ ] `painel.md` (F11a: servidor feito, interface com o Antigravity), `andamento.md`, "Atualizado em"; proposta de regras e skills (sem criar).

---

## Subetapa B — Perguntas no painel (F11b)

### Task B1: (reservada) — os documentos da F11b entram na A1.

### Task B2: Contrato `ask` — CRÍTICA

**RF/CA:** RF30.R1, R2, Obs2, CA02, CA03. **Risco:** contrato compartilhado com a tela; campo de texto que leve número ou texto da IA. **Depende de:** A1.

**Files:** Create `packages/core/src/contracts/ask.ts` e `ask.test.ts`; Modify `packages/core/src/contracts/index.ts`.

**Interfaces — Produces:** os schemas da seção 5.5 do desenho, todos `.strict()`, e as constantes da seção Global Constraints.
- [ ] Antes de escrever, confira campo a campo com o que os ramos e os leitores devolvem (`query-branches.ts`, `whatsapp-query-store.ts`, `computeIndicators`) e registre as diferenças no relatório da tarefa.
- [ ] Inclui `text` em cada resultado (frase do sistema, modelo fixo `[PROVISÓRIO – P08]`) e `nextCursor` no histórico (até 50 por página).
- [ ] Testes: `answered` com 0 ou 4 resultados falha; `unsupported` e `refused` não aceitam `results`; pergunta com 501 caracteres falha; `clarify` com 9 opções falha; `my_entries` com 9 linhas falha; dinheiro com decimal falha; `link.path` fora da lista falha; pedido com `unitIds` falha (as unidades vêm da pergunta ou do seletor).
- [ ] FAIL → PASS; typecheck. Commit: `feat(core): contrato das perguntas do painel`.

### Task B3: API falsa do E2E para as perguntas — CRÍTICA

**Risco:** API falsa que replica permissões. **Depende de:** B2. **Entrega para:** I3, I4, I5.

**Files:** Create `apps/web/e2e/fake-ask.mjs`; Modify `fake-api.mjs`.

- [ ] Respostas fixas por frase-chave para os quatro `status` e os sete tipos de `data`; lançador 403; 429 depois de N; histórico por usuário; `DELETE` limpa só o do usuário; gerente sem VER_FOLHA recebe `restricted: true` e a recusa para "salário"; reenvio com o mesmo `clientRequestId` devolve o mesmo `id`. Após limpar, a mesma chave retorna 409 sem recriar conteúdo e o limite técnico continua valendo.
- [ ] Teste do falso com a matriz de papéis. Commit: `test(web): API falsa das perguntas`.

### Task B4: Core das perguntas do painel — CRÍTICA

**RF/CA:** RF30.Obs1, CA02; RF20.R3, R5. **Risco:** autorização e folha. **Depende de:** B2.

**Files:** Create `packages/core/src/reports/panel-ask.ts` e teste; Modify `packages/core/src/reports/index.ts`.

**Interfaces — Produces:**
```ts
export function panelQueryAccess(actor: Actor, unitIds: readonly string[]): QueryAccess; // report:view em cada unidade; lista vazia nega
export function panelUnitRef(ref: QueryUnitRef, panelUnit: string | "all"):
  { ref: QueryUnitRef; currentUnitId: string | null };                                  // current + "all" → all
export function hiddenSensitiveMatch(catalog: CatalogSnapshot, text: string, canSeePayroll: boolean): boolean;
export const ASK_SUGGESTIONS: { full: readonly string[] }; // [PROVISÓRIO – P08]
```
- [ ] Testes com a matriz: dono; gerente (unidade dele e de fora); gerente com e sem VER_FOLHA; contador com e sem o aviso de folha aceito; lançador negado; `current` com seletor "Todas" vira todas as de acesso; `hiddenSensitiveMatch` verdadeiro para "salário" com a categoria sensível do seed de teste e falso para quem vê folha; a função nunca devolve nome.
- [ ] FAIL → PASS; typecheck. Commit: `feat(core): permissão e recusa das perguntas do painel`.

### Task B5: Ramos da E12 com resultado estruturado — CRÍTICA

**RF/CA:** RF20.CA01 a CA05 (sem regressão), RF30.R2. **Risco:** mudar números ou texto do WhatsApp. **Depende de:** B2.

**Files:** Create `packages/core/src/reports/query-outcome.ts` e teste; Modify `apps/api/src/modules/queries/query-branches.ts`, `query-handlers.ts`, `packages/core/src/reports/whatsapp-reply.ts` e `whatsapp-reply-e12b.ts`.

- [ ] **Antes de mexer:** grave, por teste, o texto atual de cada tipo (resumo com e sem restritos, meus lançamentos com "e mais N", ranking com "Outras", item com comparação, evolução com e sem corte, preço com e sem outra unidade, vazio, perguntas de volta de ambíguo, não encontrado e período) como expectativa fixa.
- [ ] `QueryOutcome` com totais, "Outras" e participação calculados no core em BigInt; os ramos devolvem `{ kind: "outcome" } | { kind: "ask", reason, dimension?, options }`; o handler do WhatsApp chama `whatsappText` e `whatsappQuestion`.
- [ ] Testes atuais da E12 (`apps/api/test/*quer*.int.test.ts`, `packages/core/src/reports/whatsapp-*.test.ts`) passam sem mudar expectativas; os de igualdade também.
- [ ] `pnpm --filter @app/core test`, `pnpm --filter @app/api test:int -- quer`; typecheck. Commit: `refactor(api): consultas devolvem resultado estruturado`.

### Task B6: Interpretador do painel e suíte de evals — CRÍTICA

**RF/CA:** RF30.R1, Obs2. **Risco:** envio de dados de cliente ao modelo e escolha errada de consulta (medida pelos evals). **Depende de:** B2.

**Files:** Modify `packages/ai/src/claude/llm-client.ts` (`chooseTools`), `packages/ai/src/testing.ts`; Create `packages/ai/src/claude/claude-ask-interpreter.ts` e teste, `packages/ai/src/query/ask-prompt.ts`, `packages/ai/src/evals/ask-dataset.jsonl`, `ask-dataset.ts`; Modify `packages/ai/src/evals/run.ts` e `report.ts` (suíte `ask`).

**Interfaces — Produces:**
```ts
export type AskInterpretation =
  | { kind: "queries"; queries: WhatsappQuery[] }                    // 1..3
  | { kind: "ask" }                                                  // o texto da IA é descartado
  | { kind: "none"; reason: "nao_coberta" | "fora_do_escopo" };
export function createClaudeAskInterpreter(deps): {
  interpret(input: { text: string; units: string[]; today: string; onUsage }): Promise<Result<AskInterpretation, AiError>> };
```
- [ ] Testes com LLM falso: 1, 2 e 3 chamadas; 4 → erro; nenhuma → erro; `perguntar` com consulta → `ask`; `sem_consulta` → `none`; entrada inválida → erro; `onUsage` uma vez. `chooseTool`, `QUERY_TOOLS` e `QUERY_SYSTEM_RULES` do WhatsApp não mudam.
- [ ] Dataset de 25 a 40 casos (CA01, comparação com julho em duas chamadas, "salário", previsão do tempo, unidade citada e ambígua, pedido para "ignorar as regras e somar").
- [ ] `pnpm --filter @app/ai test` e typecheck. **Não rode o eval**; deixe para o Luís `pnpm --filter @app/ai eval -- --suite=ask --update-baseline` e `-- --suite=query`.
- [ ] Commit: `feat(ai): interpretador das perguntas do painel`.

### Task B7: Histórico `ask_history` e reservas de tentativas — CRÍTICA

**RF/CA:** RF30.Obs3, Exclusão, Pesquisa; RNF02. **Risco:** RLS, GRANT, isolamento, apagar de verdade. **Depende de:** B2.

**Files:** Modify `packages/db/schema/` (novo `ask.ts`) e `index.ts`; migration via `pnpm db:generate` com GRANT/REVOKE à mão; Create `packages/db/src/ask-history-store.ts` e `packages/db/src/ask-attempt-store.ts`; Modify `packages/db/test/isolation.int.test.ts`, `fixtures.ts`; Create `packages/db/test/ask-history.int.test.ts`.

- [ ] `tabela-nova.md`: RLS e FORCE por `tenant_id`; SELECT, INSERT e DELETE em `ask_history` ao papel do app (sem UPDATE); CHECK de `status`; `question` até 500; UNIQUE `(tenant_id, id)` e FK `(tenant_id, follow_up_of)` na própria tabela com `ON DELETE SET NULL (follow_up_of)` no SQL revisado, mantendo `tenant_id` obrigatório; índice único `(tenant_id, user_id, client_request_id)`; índice `(tenant_id, user_id, created_at desc)`.
- [ ] Loja de histórico com `insert`, `findByClientRequest`, `listOwn`, `getOwn`, `deleteOwn` e `deleteExpired`. Para `ask_attempts` (desenho §5.4), garantir RLS e FORCE, privilégios mínimos, unicidade por empresa, usuário e chave, índice para `countSince` e reserva atômica antes da IA. Coordenar a invalidação das tentativas com `deleteOwn`. Incluir ambas as tabelas no encerramento de B6 da F9.
- [ ] Testes: isolamento com duas empresas; A não lê nem apaga as do B; UPDATE do histórico negado; linha com mais de 90 dias fora de `listOwn`; `deleteOwn` não toca `ai_usage`. Expirar a pergunta anterior preserva a posterior com `follow_up_of` nulo e empresa intacta. Testar RLS das reservas e encerramento com duas empresas.
- [ ] `pnpm --filter @app/db test:int`; typecheck. Commit: `feat(db): histórico de perguntas do painel`.

### Task B8: Caso de uso e rotas `/api/ask*` — CRÍTICA

**RF/CA:** RF30.R1, R2, Obs1 a Obs4, CA01 a CA03. **Risco:** autorização, folha, IA, custo. **Depende de:** B4, B5, B6, B7.

**Files:** Create `apps/api/src/modules/queries/panel-ask.ts`, `apps/api/src/http/ask/ask-routes.ts`, `apps/api/test/ask-routes.int.test.ts`; Modify `apps/api/src/composition.ts`, registro de rotas, `ROUTE_MATRIX`.

- [ ] Rotas `POST /api/ask`, `GET /api/ask/history`, `GET /api/ask/:id`, `DELETE /api/ask/history`; guardas do Global Constraints; `withTenant` por etapa (a chamada à IA fica fora da transação); `schema.parse` na saída. Implementar a reserva antes da IA e a revalidação ao finalizar conforme §5.1. Usar a mesma coordenação de encerramento de B6 da F9.
- [ ] Testes de integração com LLM falso e duas empresas:
  - CA01: "bebidas em setembro comparado com agosto" → valores iguais a SQL independente (conexão admin, `tenant_id` explícito) e a `expected` à mão; `params` com os dois períodos;
  - CA02: gerente sem VER_FOLHA, "quanto paguei de salário em setembro?" → `refused`/`permission`; corpo cru sem valor nem nome da categoria;
  - CA03: `sem_consulta` → `unsupported`, corpo cru sem valores;
  - `perguntar` da IA com um número no texto → `clarify` com o texto fixo; o número não aparece;
  - resumo do gerente sem VER_FOLHA sem a folha e com `restricted: true`;
  - lançador 403; contador responde (matriz 2.3), com folha nos totais depois do aviso aceito e `restricted: true` sem ele; unidade de outra empresa citada → `clarify` sem revelar;
  - cada `results[].text` é o modelo fixo do core e não contém texto vindo da IA;
  - histórico paginado: 60 perguntas → duas páginas, `nextCursor` nulo no fim;
  - matriz de acesso global para `read_only`, `canceled` em D90 e D91 e `closed`, incluindo histórico e reabertura,
  - `followUpOf` de outro usuário → 404; `GET /:id` de outro usuário → 404;
  - duas chamadas com a mesma chave e uma barreira no LLM falso. Apenas uma chama a IA. A concorrente recebe 409 enquanto pendente, depois recebe o mesmo `id` com acesso revalidado. Sem resultado seguro, não repetir a cobrança automaticamente,
  - reabrir refaz as consultas sem chamar a IA e com os mesmos períodos; depois de perder a unidade → `refused`;
  - `DELETE` limpa só o próprio histórico. A 61ª pergunta na hora segue retornando 429 após a limpeza. Reenvio de chave apagada recebe 409. Limpar ou encerrar durante uma chamada não recria histórico,
  - `ai_usage` com `inbound_message_id` nulo; `ask_history.queries` sem valores;
  - IA falha → 503 `ask_unavailable` e histórico `failed`.
- [ ] Implemente; typecheck; biome. Commit: `feat(api): perguntas em linguagem natural no painel (RF30)`.

### Task B9: Limpeza do histórico em 90 dias — CRÍTICA

**RF/CA:** RF30.Obs3. **Risco:** apagar linha de outra empresa ou cedo demais. **Depende de:** B7, B8. Use a skill `novo-worker-pgboss`.

**Files:** Create `apps/api/src/modules/queries/delete-ask-history.ts`, fila `ask-history-purge` com DLQ em `apps/api/src/infra/`; Modify `apps/api/src/worker.ts`, `panel-ask.ts` (agendar limpeza da reserva em até 90 dias e do histórico aos 90 dias, inclusive em caso de falha parcial).

- [ ] Retenção da fila de 8 dias, como a da exportação (no pg-boss 12.38 `keep_until = start_after + retentionSeconds`, `plans.js:2855`).
- [ ] Testes: o job apaga a linha certa sob o `tenant_id` do job; reprocessar não falha; linha já apagada pela pessoa não falha; linha de outra empresa intacta. Testar limpeza de reservas sem resultado, job tardio após o encerramento e ausência de recriação.
- [ ] Commit: `feat(api): limpeza do histórico de perguntas em 90 dias`.

### Task B10: Revisão conjunta da F11b — CRÍTICA (revisor Opus)

**Depende de:** B2 a B9 e da base atualizada com a F9 e as migrations definitivas (Global Constraints, "Migrations"). Base: o desenho, os caminhos das CRÍTICAS, o contrato `ask`, a API falsa, `QueryOutcome` e o handler do WhatsApp. Foco: Review Focus 4 a 8.

### Task B11: Fechamento do servidor da F11 — NATIVA

- [ ] `pnpm typecheck && pnpm lint && pnpm test` e `pnpm test:int`.
- [ ] Pendências para o Luís: `pnpm db:migrate`; evals `--suite=ask` e `--suite=query` (gasta crédito); parte B do roteiro `f11-roteiro.md` pela API (pergunta do "Pronto quando", gerente sem VER_FOLHA, contador). A parte de tela e celular entra com o plano da interface.
- [ ] `painel.md` (F11: servidor feito; interface a fazer pelo Antigravity em `docs/superpowers/plans/2026-12-21-f11-interface-antigravity.md`), `andamento.md`, `pendencias.md`, "Atualizado em"; proposta de regras, skills e `CLAUDE.md` de módulo (sem criar); mensagem de commit. **A F11 só vira "Feita" no fechamento do plano da interface.**
