# Plano da interface da F11 (Antigravity)

> **Para agentes:** plano do **Antigravity**, para execução posterior. Use o fluxo de etapa do Antigravity (`/executar-plano <este arquivo>`), com o revisor nativo de lá (Gemini Carbon; **nunca Opus no Antigravity**, `AGENTS.md`). Passos com `- [ ]`. Títulos `### Task I0:` a `### Task I6:`.
>
> **Só começa quando o plano principal** (`docs/superpowers/plans/2026-12-21-f11-pdf-perguntas.md`, Claude Code) tiver entregado: **A2** (contrato do PDF em `packages/core/src/contracts/reports.ts`), **A3** (API falsa `apps/web/e2e/fake-reports.mjs`), **B2** (contrato `packages/core/src/contracts/ask.ts`) e **B3** (API falsa `apps/web/e2e/fake-ask.mjs`). A entrega conjunta dos quatro itens libera o início. I1 e I2 consomem A2 e A3. I3 a I5 consomem B2 e B3. As rotas reais (A8, B8) não são necessárias para começar: a tela é testada contra a API falsa.

**Goal:** telas do PDF do fechamento mensal (RF28) e das perguntas em linguagem natural (RF30) no painel, só formatando o que a API devolve.

**Architecture:** features `apps/web/features/dre/` (botão e lista) e `apps/web/features/ask/` (tela nova), cliente validado pelos contratos de `@app/core/contracts`, TanStack Query com `tenantKey`, componentes existentes (mapeamento em `docs/planos/mapeamento-painel.md`, seções 1 e 3).

**Tech Stack:** Next.js App Router, TanStack Query, shadcn sobre `@base-ui/react`, Recharts 3.10 (`ChartFrame`), Vitest e Playwright (desktop e Pixel 7) com axe. Nenhuma dependência nova.

**Spec:** `docs/superpowers/specs/2026-12-21-f11-pdf-perguntas-design.md` (seções 4.2, 5.3, 5.5, 6 e 9).

**Origem:** `docs/planos/painel.md`, F11 (DD-53, DD-56). **Requisitos:** 1.34 (depois da A1 do plano principal; a 1.33 e a DD-55 são da F9). Roda em worktree e branch próprios, ou na branch da F11 depois do plano principal, nunca no mesmo checkout de outra IA que esteja escrevendo.

**Fora do escopo:** qualquer rota, contrato ou regra no servidor (plano principal); identidade visual (F0-1); envio por e-mail.

## Global Constraints

- Leia `apps/web/CLAUDE.md`, `.agents/rules/sensivel-falha-fechado.md`, `.agents/rules/e2e-painel.md` e `.agents/rules/biome-escopo.md` antes de editar. As mensagens de commit são sugestões. Commit e push dependem de pedido explícito do Luís.
- **A tela só formata** (`@/lib/format`): nunca soma, calcula percentual nem ordena dinheiro. Datas de negócio nunca passam por `new Date("YYYY-MM-DD")`.
- **Permissão:** as telas aparecem com `report:view` (Dono, Gerente, Contador; matriz 2.3). O lançador não vê o menu nem a página. A autorização real é da API.
- **Texto puro:** pergunta, resposta, rótulos e opções sempre como texto (nunca HTML).
- **Escrita segura:** trava síncrona `useRef` contra duplo envio; `clientRequestId` (UUID) preservado em erro de rede, 5xx e 409; mapa exaustivo de erros por código. Em 409 `already_submitted`, não repetir automaticamente. Se a tentativa não estiver mais acessível, informar e permitir nova pergunta explícita com chave nova.
- **Cache:** toda chave com `tenantKey`; trocar empresa ou unidade nunca reaproveita resposta, lista nem histórico. Descartar respostas em trânsito e URLs temporárias do contexto anterior. Testar troca de empresa e perda de permissão em I1, I3 e I4.
- **Celular:** 360 px sem rolagem horizontal; alvos com `pointer-coarse:min-h-11`; tabela `hidden md:block` e cartões `md:hidden`.
- **Restritos:** "Pessoal (restrito)" e "Dedução (restrita)" vêm prontos da API; a resposta com `restricted: true` mostra "Não inclui valores restritos.".

## Contagem por classe

| Classe | Tarefas |
|---|---|
| HAIKU | nenhuma |
| NATIVA | I0, I6 |
| CRÍTICA | I1, I2, I3, I4, I5 (dados financeiros, contexto, histórico e testes de permissão) |

Delegar cada CRÍTICA em Gemini Neon ou Carbon. Exigir revisão independente em Gemini Carbon confirmado, em contexto novo, por CRÍTICA e na conjunta de I6. Revalidar os pareceres afetados por mudanças posteriores.

---

### Task I0: Compartilhar componentes do painel — NATIVA

**Risco** de acoplar componentes comuns aos erros do painel interno. Manter o comportamento das telas de origem.

**Files:** Create `apps/web/components/{facts,query-block,chart-table,block-boundary}.tsx`. Modify `apps/web/features/internal/parts.tsx` e `apps/web/features/dashboard/{chart-table,block-boundary}.tsx`.

- [ ] Compartilhar `Facts`, `Fact`, `ChartFrame`, `ChartColumn` e `BlockBoundary` com reexportação nos caminhos atuais. Em `QueryBlock`, receber a função de mensagem de erro por parâmetro. Manter em `parts.tsx` um adaptador para `internalErrorMessage` com a assinatura anterior. Nenhum componente comum importa de `features/`.
- [ ] Os testes do `/interno` e do dashboard passam sem mudança; `pnpm --filter @app/web typecheck`; `pnpm exec biome check` nos arquivos.
- [ ] Commit sugerido `refactor(web): compartilha componentes de consulta e gráficos`.

### Task I1: PDF na tela da DRE — CRÍTICA

**RF/CA:** RF28 (Obs2, Alteração, Pesquisa). **Depende de:** A2, A3.

**Files:** Modify `apps/web/lib/api/client.ts`, `browser-client.ts` e testes do cliente; Create `apps/web/features/dre/dre-pdf-button.tsx`, `dre-pdf-list.tsx`, `dre-pdf-api.ts`, `use-dre-pdfs.ts` e testes; Modify `apps/web/features/dre/dre-screen.tsx`.

- [ ] Implementar no cliente compartilhado POST com corpo JSON e **resposta** PDF. `postBinary` envia um arquivo e não atende a esse caso. Expor `downloadBlob` pelo `browser-client`, com `X-Context`, 401, 409 e erros JSON conforme o cliente. Conferir tipo e nome do anexo, salvar o `Blob` por URL temporária e revogá-la após o uso.
- [ ] "Baixar PDF" na `DreView` com `month`, `unitIds` e `detail` da URL; carregando; mensagens para `forbidden`, `too_many_requests` (429), 5xx e offline.
- [ ] "PDFs gerados" do mês (`GET /api/reports/dre/pdfs?month=`): tabela no desktop e cartões no celular (padrão `ExportsTable`/`ExportCard`), sem polling; "Gerar de novo" com a frase "O PDF novo sai com os dados de agora."; depois de baixar, a lista é invalidada.
- [ ] Testes de componente com fixtures do contrato: o botão manda os parâmetros da URL; duplo clique gera um pedido; a chave se mantém depois de erro de rede; a lista mostra unidades e data e hora formatadas.
- [ ] Commit: `feat(web): PDF do fechamento mensal na DRE`.

### Task I2: E2E do PDF — CRÍTICA

**Depende de:** I1.

**Files:** Modify `apps/web/e2e/dre.spec.ts` (e `mobile-review.spec.ts`, se a rota exigir).

- [ ] Dono baixa o PDF (evento `download` com nome `dre-AAAA-MM.pdf`) e vê a linha na lista; gerente baixa; contador baixa; desktop e Pixel 7; axe sem violações. Verificar lançador sem acesso e resposta tardia descartada após troca de empresa.
- [ ] `pnpm --filter @app/web exec playwright test e2e/dre.spec.ts` verde.
- [ ] Commit: `test(web): E2E do PDF da DRE`.

### Task I3: Tela `/perguntas` (pergunta e resposta) — CRÍTICA

**RF/CA:** RF30.R2, Obs2, CA02, CA03. **Depende de:** B2, B3, I0.

**Files:** Create `apps/web/app/(app)/perguntas/page.tsx`, `apps/web/features/ask/` (`ask-api.ts`, `use-ask.ts`, `ask-screen.tsx`, `ask-form.tsx`, `ask-answer.tsx`, `ask-result.tsx`, `ask-errors.ts` e testes); Modify `apps/web/lib/navigation.ts`, `apps/web/e2e/routes.ts`, `apps/web/e2e/context.spec.ts` (`MENU`).

- [ ] Página com `PageGuard action="report:view"`; "Perguntar" em `NAV_ITEMS`, `APP_ROUTES` e no `MENU`.
- [ ] Formulário: `Textarea` com contador de 500, trava `useRef`, `clientRequestId` por tentativa, texto preservado em falha.
- [ ] Resposta por `status`:
  - `answered`: para cada resultado, `text`, parâmetros (`Facts`/`Fact`: período, comparação, unidades, item), aviso de restritos, `ChartFrame` com "Gráfico | Tabela" a partir de `data` (evolução em linha ou barras; ranking em barras; resumo, item e preço em tabela) e "Conferir no painel" com `buttonVariants({ variant: "outline", size: "sm" })`;
  - `clarify`: texto e opções como chips `outline`; clicar envia a opção com `followUpOf`;
  - `unsupported`: mensagem e sugestões como chips (clicar preenche a caixa);
  - `refused`: mensagem, sem nenhum número.
- [ ] Erros: `forbidden`, `too_many_questions` (429), `ask_unavailable` (503), 5xx, offline.
- [ ] Testes de componente: a tela não calcula (valores vêm de `data`); `unsupported` e `refused` não mostram dígitos de valor; o texto é renderizado como texto puro; chips enviam `followUpOf`.
- [ ] Commit: `feat(web): perguntas em linguagem natural no painel`.

### Task I4: Histórico das perguntas — CRÍTICA

**RF/CA:** RF30.Obs3, Exclusão, Pesquisa. **Depende de:** I3.

**Files:** Create `apps/web/features/ask/ask-history.tsx`, `use-ask-history.ts` e testes; Modify `ask-screen.tsx`.

- [ ] Lista em `BlockBoundary` e `useIsClient`, cartões com `break-words`, paginação por `nextCursor` ("Ver mais"); abrir uma pergunta chama `GET /api/ask/:id` e mostra a resposta refeita com a nota "Números com os dados de agora."
- [ ] "Limpar histórico" com `AlertDialog`; depois de limpar, descartar também a resposta aberta e impedir que uma busca anterior repopule a lista.
- [ ] Testes: paginação; limpar pede confirmação; reabrir mostra a nota.
- [ ] Commit: `feat(web): histórico das perguntas`.

### Task I5: E2E das perguntas — CRÍTICA

**Depende de:** I3, I4.

**Files:** Create `apps/web/e2e/ask.spec.ts`.

- [ ] Dono pergunta "quanto gastei com bebidas em setembro comparado com agosto?" e segue o link; gerente sem VER_FOLHA recebe a recusa do salário sem números; contador pergunta; lançador não vê o menu e a rota nega; pergunta não coberta mostra sugestões; limpar histórico; desktop e Pixel 7; axe.
- [ ] `pnpm --filter @app/web exec playwright test e2e/ask.spec.ts e2e/context.spec.ts` verde.
- [ ] Commit: `test(web): E2E das perguntas`.

### Task I6: Revisão conjunta e fechamento da F11 — NATIVA

- [ ] **Depende de** I0 a I5 e do servidor concluído até A10 e B11, incluindo A8, B8, as revisões A9 e B10 e a integração com a F9. Conferir a versão efetiva dos contratos e as evidências das rotas reais com banco isolado e IA falsa. Se faltar uma entrega, registrar a pendência e manter a F11 aberta.
- [ ] Revisão conjunta independente em Gemini Carbon dos contratos, APIs falsas, telas e integração. Comparar PDF, lista, perguntas, histórico, erros e matriz de acesso das rotas reais com os cenários do navegador.
- [ ] `pnpm typecheck && pnpm lint && pnpm test` e o E2E inteiro.
- [ ] Roteiro `docs/planos/f11-roteiro.md`, parte de tela: PDF no celular, pergunta do "Pronto quando", gerente sem VER_FOLHA, contador, histórico.
- [ ] `painel.md` (F11 **Feita**), `andamento.md`, `pendencias.md`, "Atualizado em"; proposta de regras e skills (sem criar); mensagem de commit.
