# E14c: extrato e conciliação — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: `superpowers:subagent-driven-development` (ou `superpowers:executing-plans`). Passos com checkbox (`- [ ]`). Testes pela skill `testes-direcionados`; Biome só nos arquivos tocados (`biome-escopo.md`). **Nunca commitar sem o Luís pedir**: o último passo de cada tarefa é sugerir a mensagem.

**Goal:** extrato OFX ou CSV do banco vira importação que concilia com os lançamentos já feitos (exata e próxima), marca diferença de 1 centavo e não duplica.
**Architecture:** leitor OFX puro; `reconcile` puro; colunas de conciliação em `import_rows`; ramo `bank_statement` na análise e na gravação.
**Spec:** desenho da E14; RF35.Obs2; DD-14; P19.
**Depende de:** E14b.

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
1. Extrato com crédito 1 centavo diferente do líquido de uma venda → `near`; na gravação, a venda ganha `amount_to_review` e nada é criado (Tarefa 3 e 4).
2. Dois lançamentos iguais como candidatos de uma linha → `candidate_entry_ids` com os dois, `decision: skip` (Tarefa 3).
3. Mesmo lançamento candidato de duas linhas → casa só uma (Tarefa 3).
4. Candidato sensível invisível ao gerente não aparece nem como candidato (Tarefa 4).
5. Mesmo OFX importado de novo → todas `duplicate` por FITID; se a primeira foi desfeita, nenhuma é duplicada (Tarefa 4).

### Tarefa 1: Migration 0030 — NATIVA (sonnet)
**Modify:** `packages/db/schema/imports.ts` (`import_rows.match_entry_id uuid` + FK composta, `match_kind` CHECK `exact|near`, `candidate_entry_ids uuid[] not null default '{}'`, `IMPORT_DECISIONS` + `reconcile`), `packages/core/src/imports/types.ts`; índice `(tenant_id, external_id)` em `import_rows`. **Create:** `packages/db/migrations/0030_e14c_reconciliation.sql`.
**Testes:** `match_entry_id` de outra empresa falha; isolamento verde. **Luís:** `pnpm db:migrate`.
- [ ] Sugerir commit `feat(db): conciliação nas linhas de importação (migration 0030)`.

### Tarefa 2: Leitor OFX — NATIVA (sonnet)
**Create:** `packages/core/src/imports/ofx.ts` + teste e fixtures (OFX 1.x SGML do Banco do Brasil/Itaú-like e 2.x XML, sintéticos).
**Interface:** `parseOfx(text: string): Result<readonly OfxTransaction[], { code: "ofx_invalid" }>`; `OfxTransaction = { fitId: string; postedOn: BusinessDate; amountCents: number; direction: "revenue" | "expense"; description: string }` (descrição = `MEMO` ou `NAME`; valor por `decimalTextToCents` com ponto e sinal; `DTPOSTED` só os 8 primeiros dígitos). Cabeçalho `CHARSET:1252` → `decodeText` já cobre.
**Testes:** SGML sem fechamento de tag; XML; valor "-45.10" → despesa 4510; sem `STMTTRN` → lista vazia; lixo → `ofx_invalid`.
**Comando:** `pnpm --filter @app/core exec vitest run src/imports/ofx` → verde.
- [ ] Sugerir commit `feat(core): leitor de OFX`.

### Tarefa 3: `reconcile` — CRÍTICA (sonnet + revisor)
**Create:** `packages/core/src/imports/reconcile.ts` + teste.
**Interface:**
```ts
export const RECONCILE_WINDOW_DAYS = 3;        // [PROVISÓRIO – P19]
export const RECONCILE_NEAR_MAX_CENTS = 500;   // [PROVISÓRIO – P19]
export interface ReconcileLine { position: number; occurredOn: BusinessDate; amountCents: number; direction: "revenue" | "expense" }
export interface ReconcileCandidate { entryId: string; settledOn: BusinessDate; comparableCents: number; direction: "revenue" | "expense" }
export type ReconcileResult = { position: number } & (
  | { kind: "exact"; entryId: string } | { kind: "near"; entryId: string; differenceCents: number }
  | { kind: "ambiguous"; candidateIds: readonly string[] } | { kind: "none" });
export function reconcile(lines: readonly ReconcileLine[], candidates: readonly ReconcileCandidate[]): readonly ReconcileResult[];
```
`settledOn` = `coalesce(paid_on, date)`; `comparableCents` = líquido (receita) ou valor (despesa); janela `[linha − 3, linha]`; ordem: exatos, menor diferença, data mais próxima, posição; um candidato casa uma vez; dois exatos (ou nenhum exato e dois próximos com a mesma diferença) → `ambiguous`.
**Testes:** Review Focus 1, 2 e 3; fora da janela → none; direção trocada → none; diferença 501 → none; ordem determinística.
**Comando:** `pnpm --filter @app/core exec vitest run src/imports/reconcile` → verde.
- [ ] Sugerir commit `feat(core): conciliação de extrato`.

### Tarefa 4: Análise e gravação do extrato — CRÍTICA (sonnet + revisor)
**Modify:** `packages/db/src/import-repo.ts` (`reconcileCandidates(tenantId, actor, unitId, from, to)` com recorte e `sensitiveExpression`, sem lançamentos já conciliados por importação concluída; `previousFitIds(tenantId, unitId, fitIds)` só de importações `completed` com lançamento ativo; `apply` aplica `reconcile` com diferença como versão nova com `amount_to_review`; `entriesForUndo` devolve também os conciliados que ainda têm o sinal posto pela importação, e o desfazer tira o sinal com versão nova, canal `web`), `apps/api/src/modules/imports/analyze-import.ts` (`bank_statement`: OFX por `parseOfx`, CSV pelo mapeamento com `direction: by_sign | debit_credit`; FITID → `duplicate`; `reconcile` → `match_*` e decisões; linhas novas pelo `ItemCategorizer`, forma "Não informada"), `apply-import.ts`, `imports-routes.ts` + contrato (`PATCH rows/:position` aceita `{ decision: "reconcile", entryId }` só se `entryId` ∈ candidatos ou é o `match_entry_id`), `entry-handlers.ts` (OFX pelo WhatsApp → importação `bank_statement`).
**Testes (integração):** Review Focus 1, 4 e 5; exata → nada criado e lançamento sem versão nova; desfazer extrato com conciliação próxima → sinal removido e a linha volta a ser candidata numa nova importação; escolha de candidato pela rota; `entryId` fora dos candidatos → 422; OFX pelo `/documento`.
**Comando:** `pnpm --filter @app/db test:int -- import-repo` e `pnpm --filter @app/api test:int -- imports` → verde.
- [ ] Sugerir commit `feat(api): extrato bancário com conciliação`.

### Tarefa 5: Fechamento da E14 inteira — NATIVA (sonnet)
- [ ] `pnpm typecheck && pnpm lint && pnpm test`; conferir o "Pronto quando" da E14 (OFX, planilha e XML viram lançamentos revisáveis sem duplicar).
- [ ] E14 "Feita" em `canal-whatsapp.md`; `escopo-por-fase.md` (RF31 manual e RF35 marcados); `CLAUDE.md`; `andamento.md` e `pendencias.md` (0030, OFX real dos bancos do piloto, P19).
- [ ] Roteiro E14c e versão final do `docs/planos/e14-roteiro.md`.
- [ ] Revisão do contexto do Claude: candidatos prováveis a regra (`importacao.md`: origem por `import_id`, recorte nas consultas de duplicidade e conciliação). Propor, não criar.
- [ ] Sugerir commit `docs: fechamento da E14`.

**Contagem E14c:** HAIKU 0 · NATIVA 3 · CRÍTICA 2.

---

## Desvios do desenho aprovado

Nenhum até aqui. (Os ajustes feitos depois do levantamento, `import:data` já existente e `APP_URL`, foram corrigidos no próprio desenho antes da aprovação.)

## Verificação ponta a ponta

- Automática: os testes de integração das Tarefas 9 (E14a), 6 e 7 (E14b) e 4 (E14c) cobrem RF31.CA01, CA02, CA04, RF35.CA01 a CA03 e DD-14.
- À mão (Luís, no fim, `docs/planos/e14-roteiro.md`): `pnpm dev` + `pnpm dev:worker` + `pnpm dev:chat`; `/documento` com XML, CSV e OFX; confirmação e desfazer pela API com o navegador logado; `pnpm db:migrate` antes (0028 a 0030); `pnpm --filter @app/ai eval` para itens e mapeamento.
