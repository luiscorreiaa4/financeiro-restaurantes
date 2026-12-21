# F11 — PDF do fechamento mensal e perguntas no painel (desenho)

- **Origem:** `docs/planos/painel.md`, etapa F11 (MVP pelo DD-53). Pedido do Luís em 21/12/2026: reaproveitar a F12 e a E12, apontar o que depende da E13 e das decisões F4-1 e F12-4, separar o contrato da interface (Antigravity).
- **Números reservados e execução (Luís, 21/12/2026):** as decisões deste desenho entram na **DD-56** e nos requisitos **1.34**; DD-55 e 1.33 ficam com a F9 (Codex). F9 e F11 rodam em worktrees separados, com branches independentes, e a F9 tem prioridade na integração das migrations (a F11 gera as migrations definitivas sobre a base integrada, conforme as salvaguardas do plano).
- **Requisitos:** `docs/requisitos.md` versão 1.32 (lida neste desenho). RF28 (parte do PDF: R1, Obs1, Obs2, Obs4, Alteração, Pesquisa, CA01, CA02), RF30 (R1, R2, Obs1 a Obs4, Exclusão, Pesquisa, CA01 a CA03), matriz 2.3 ("Ver dashboard, DRE e perguntar sobre os dados": Dono sim, Gerente suas unidades, Lançador não, Contador sim), RF20 (R3, R5, Obs3, Obs6 a Obs8), RF21.R3 (painel sem cota), RNF08, RNF13.R3. Decisões: DD-41, DD-45, DD-46, DD-52, DD-53.
- **Divisão:** F11a (PDF) e F11b (perguntas), com dois planos: o principal (Claude Code: contratos, servidor, IA e APIs falsas do E2E) e o da interface (Antigravity, executado depois, quando os contratos e as APIs falsas estiverem prontos). Ver `docs/planos/mapeamento-painel.md` (Antigravity, 21/12/2026), avaliado na seção 9.

## 1. Contexto

A DRE na tela existe (F12a): `GET /api/reports/dre` (`apps/api/src/http/reports/reports-routes.ts:260-281`), `buildDre` (`packages/core/src/reports/dre.ts:189`), `reportReader.dreSums` e o contrato `dreReportSchema` (`packages/core/src/contracts/reports.ts:225-243`). As oito consultas do RF20 existem para o WhatsApp (E12): interpretador por tool use (`packages/ai/src/claude/claude-query-interpreter.ts`), período, unidades, permissão e casamento de nomes no core (`packages/core/src/reports/`), leitores em `packages/db/src/whatsapp-query-store.ts` e ramos em `apps/api/src/modules/queries/`. Os ramos devolvem **texto de WhatsApp**, não dados, e calculam "Outras" e participação dentro do texto.

Não há biblioteca de PDF instalada, nem histórico de perguntas (`ask_history` só em `arquitetura.md:191`).

## 2. Decisões do Luís nesta sessão (21/12/2026)

1. **PDF gerado na hora**, pela mesma montagem da DRE da tela, sem fila nem arquivo guardado. Uma tabela pequena registra cada PDF gerado, para a lista do RF28 (Pesquisa). A fila da exportação (F5) fica como está.
2. **Biblioteca de PDF:** a mais adotada em projetos profissionais para relatório tabular no servidor (pesquisa de adoção na seção 4.4).
3. **RF30.CA02 no painel:** recusa por permissão, sem valores e sem nome. O WhatsApp continua com "não encontrado" (DD-46).
4. **F4-1 e F12-4 não bloqueiam:** o PDF usa a mesma montagem da DRE, e qualquer decisão futura dos sócios muda um lugar só e vale para tela, XLSX e PDF.
5. **O contador pergunta e gera o PDF** (matriz 2.3, "Ver dashboard, DRE e perguntar sobre os dados": Contador = Sim). Ele já tem `report:view`; vê a folha depois do aviso aceito (DD-04), pela mesma conta de `canSeePayroll`.
6. **Interface em plano separado**, para execução posterior pelo Antigravity, a partir dos contratos e das APIs falsas que este plano entrega (seção 6).
7. **Mapeamento do painel do Antigravity** (`docs/planos/mapeamento-painel.md`) avaliado na seção 9: propostas aceitas entram no contrato e no plano da interface; as recusadas têm o motivo registrado.

## 3. Metas, não metas e antimetas

**Metas**
- F11a: PDF do mês com o mesmo conteúdo da DRE na tela para o mesmo ator, no mesmo instante (RF28.CA01, CA02), cabeçalho do RF28.Obs2 e lista dos PDFs gerados (RF28, Pesquisa).
- F11b: caixa de perguntas no painel com até 3 consultas do RF20 por pergunta, números do banco, parâmetros usados e link para a tela (RF30.R1, R2); permissões da matriz (Obs1); recusa sem números (Obs2, CA02, CA03); histórico próprio de 90 dias que a pessoa pode limpar (Obs3); custo em `ai_usage`, sem cota (Obs4).

**Não metas**
- Envio do PDF por e-mail no dia 1 (RF34.Obs4): depende do e-mail real (F8) e das preferências da E13b.
- Pacote mensal do contador (RF29.Obs2, v1.1).
- Amostras anonimizadas das perguntas para a equipe (RF30.Obs3, segunda frase): precisa de consentimento e de tela própria. Vira a pendência F11-1.
- Consultas novas além das oito do RF20.
- Custo de IA por usuário (`ai_usage` não tem `user_id`; o RNF08 pede por empresa).

**Antimetas**
- O PDF calcular ou somar qualquer valor fora do `buildDre`.
- Uma segunda lógica de folha restrita só para o PDF.
- A IA ver números, montar SQL ou ter texto dela mostrado na resposta.
- Gravar valores em `ask_history` ou no registro de PDFs.
- Mudar o texto ou os números das respostas do WhatsApp.

## 4. F11a — PDF do fechamento mensal

### 4.1 Uma DRE só

A montagem que está na rota (duas `dreSums`, `recurringMissing`, `estimateForPeriod`, `buildDre`, `dreReportSchema.parse`, chave `estimatedTax` só com a opção ligada) sai para `loadDreReport(deps, tx, { actor, scope, month, detail })` em `apps/api/src/modules/reports/dre-report.ts`. A rota da tela e a do PDF chamam esse serviço. O PDF é a DRE da tela **por construção**, inclusive nas decisões que ainda podem mudar (F4-1, F12-4 e as recorrentes da E13a).

### 4.2 Rotas

- `POST /api/reports/dre/pdf { month, unitIds?, detail, clientRequestId }` (os campos do `dreQuerySchema` mais a chave de tentativa; é POST porque grava o registro, `escrita-idempotente.md`). Guardas da `rota-de-relatorio.md`: `requirePanelContext`, `requireTenantRoute`, `requirePermission("report:view")`; recorte por `reportScopeFor`; lançador 403; unidade fora do acesso 403. Um `withTenant`: lê a DRE e grava o registro (reenvio usa os parâmetros registrados, revalida o recorte atual e gera o PDF atualizado sem duplicar o registro. Se o recorte original não estiver mais acessível, devolver 409 `already_submitted` sem dados). Resposta `application/pdf` com `Content-Disposition: attachment; filename="dre-AAAA-MM.pdf"` e `Cache-Control: no-store`.
- A tela baixa com `fetch` pelo `browser-client` (manda `X-Context`, trata 401 e 409 como as outras chamadas) e salva por `Blob` e `URL.createObjectURL`. Não é navegação, então as guardas não mudam.
- `GET /api/reports/dre/pdfs?month=AAAA-MM&unitId=…`: os PDFs que **o próprio usuário** gerou, por mês e por unidade (RF28, Pesquisa), dos últimos 12 meses de geração: mês, unidades, detalhamento e data e hora. "Gerar de novo" chama a rota do PDF com os mesmos parâmetros, e a tela diz que o novo PDF sai com os dados de agora (RF28, Alteração).
- PDF e perguntas são leituras para `accountAllows`. Com `report:view`, permitir em `read_only` e, em `canceled`, só ao dono até o fim de D90. Bloquear ambos após D90, mesmo com entrega pendente, e em `closed`. Aplicar também na lista, na reabertura e antes da resposta após trabalho assíncrono. Ver [F9](2026-12-21-f9-assinatura-design.md), seções 2 e 6.
- **Limite técnico:** `DRE_PDF_PER_USER_PER_HOUR = 30`, contado no registro (429 `too_many_requests`). Protege a CPU da API.

### 4.3 Registro `report_pdfs` (tabela nova, `tabela-nova.md`)

`id` (UUID v7), `tenant_id`, `user_id`, `client_request_id`, `month` (`date`, dia 1), `detail`, `unit_ids` (`uuid[]`, o recorte resolvido), `included_sensitive` (o ator via folha na geração), `created_at`. Só acrescenta (`appendOnly`): papel do app com SELECT e INSERT. RLS por empresa; a rota de lista filtra pelo `user_id`. Índices: único `(tenant_id, user_id, client_request_id)` e `(tenant_id, user_id, created_at desc)`. Nenhum valor nem nome de categoria.

### 4.4 Documento e biblioteca

- **Modelo puro no core:** `dreDocument(dre, header)` em `packages/core/src/reports/dre-document.ts` devolve linhas prontas (rótulo, valor, % da receita, mês anterior, variação, negrito, recuo, etiqueta "informativo") a partir do objeto da DRE, sem nenhuma conta nova, com as funções de moeda e percentual da borda. Cabeçalho: empresa, unidades ("Todas as unidades" ou nomes), mês, "Gerado em dd/mm/aaaa às hh:mm" no fuso `America/Sao_Paulo` e "Relatório gerencial, sem valor fiscal.". Linhas informativas (imposto estimado com o aviso do RF39, investimentos e recorrentes sem lançamento) separadas, como na tela.
- **Desenho em PDF:** `apps/api/src/infra/reports/pdf-writer.ts` recebe o modelo e escreve por uma interface mínima (`PdfSurface`). Em produção, a biblioteca escolhida; nos testes, uma superfície que grava as chamadas prova que toda linha do modelo foi escrita.
- **Biblioteca: pdfkit 0.21** (MIT, JS puro, ESM para Node, `doc.table()` com `headerRows` que repete o cabeçalho a cada página, fontes padrão sem TTF), com `@types/pdfkit` 0.17 em dev. Pesquisa de adoção em 21/12/2026 (npm, GitHub e CHANGELOG): é a base de pdfmake e de @react-pdf/renderer, que dependem dele; cerca de 21,8 milhões de downloads por semana (inflados por essas duas), 10,7 mil estrelas e release de 20/11/2026. Para tabela simples no servidor, o pdfkit direto basta. O pdfmake (declarativo, usado pelo Kibana no servidor, fontes Roboto no pacote) fica como alternativa se a tabela nativa do pdfkit der problema (issue #1613 de espaçamento entre linhas); trocar pede novo OK do Luís. O @react-pdf/renderer foi descartado (React e yoga no worker, vazamento #3051 aberto) e o jspdf é voltado ao navegador.
- **Riscos conhecidos:** os tipos do `@types/pdfkit` podem não ter `headerRows` (cast local ou `declare module`); issues antigas de memória no layout de fonte (#1527, #1294), de baixo impacto para 1 a 3 páginas por pedido. Plano B para acentos: embutir uma TTF livre (DejaVu Sans ou Liberation Sans) com `registerFont`.

### 4.5 Permissões e folha

Vale o recorte da DRE. Para quem não vê folha, a DRE devolve "Pessoal (restrito)" com valor e sem nome (DD-52, item 6), e o PDF reproduz isso. O imposto estimado entra no PDF só se `estimatedTax` vier da DRE para aquele ator.

## 5. F11b — Perguntas no painel

### 5.1 Fluxo de uma pergunta

1. `POST /api/ask { question (1 a 500), followUpOf?, clientRequestId }` com `requirePanelContext`, `requireTenantRoute` e `requirePermission("report:view")`. Lançador 403 (matriz 2.3). Dono, gerente (unidades dele) e contador entram.
2. **Idempotência** (`escrita-idempotente.md`). Antes de chamar a IA, reservar a tentativa atomicamente por `(tenant_id, user_id, client_request_id)` e confirmar a transação. Só o vencedor chama o provedor, fora da transação. Em reenvio, revalidar acesso e refazer as consultas do registro original. Se estiver em andamento, sem resultado seguro ou já apagado, devolver 409 `already_submitted` sem dados e sem nova chamada. Essa separação em fases evita manter uma transação aberta durante a chamada externa.
3. **Limite técnico de abuso.** Contar as tentativas reservadas na última hora por empresa e usuário, inclusive após limpar o histórico. Aplicar `ASK_PER_USER_PER_HOUR = 60` antes da chamada (429 `too_many_questions`). O limite é brando entre chaves distintas. O custo segue no alerta da equipe (RF21.R3/R4, RF30.Obs4).
4. **Interpretador do painel** (`packages/ai`, `createClaudeAskInterpreter`): as mesmas oito ferramentas, `perguntar` e o mesmo `QUERY_SYSTEM_RULES` do WhatsApp, mais `sem_consulta { motivo: nao_coberta | fora_do_escopo }` e regras do painel (até 3 chamadas na mesma resposta para comparações). O `LlmClient` ganha `chooseTools`, que devolve todos os blocos `tool_use` (uso paralelo vem ligado com `tool_choice: auto`; não há `tool_result` porque a conversa acaba ali). Nenhuma chamada, mais de 3, ou entrada inválida: falha (503 `ask_unavailable`), sem números. `perguntar` misturado com consulta: vale `perguntar`. Modelo: o mesmo da consulta do WhatsApp; os evals dizem se precisa subir. **A IA recebe o texto, a data de hoje e os nomes das unidades de acesso, nunca resultados.**
5. **Texto da IA nunca aparece.** O `perguntar` da IA vira `clarify` com o texto fixo "Não entendi o período, a unidade ou o item. Pode escrever com mais detalhes?" e sem opções. O item citado só aparece como o rótulo do cadastro que casou (dimensões) ou entre aspas como "Item pesquisado" no preço de insumo, em texto puro.
6. **Unidade padrão:** `panelUnitRef(ref, panelUnit)` converte `current` em `{ kind: "all" }` quando o seletor está em "Todas" e passa `currentUnitId = panelUnit` nos outros casos, antes do `resolveQueryUnits`.
7. **Permissão:** `panelQueryAccess(actor, unitIds)` exige `report:view` em cada unidade; `canSeePayroll` pela mesma conta do WhatsApp.
8. **Item que só casa com categoria sensível invisível** (decisão 3): `hiddenSensitiveMatch` usa o mesmo `matchCatalogItem` sobre as categorias sensíveis que o ator não vê. Casou: `refused` com reason `permission` e "Você não tem acesso a esse dado.", sem valores e sem nome. Vale para dimensão `category`; nas outras dimensões a folha já sai dos totais.
9. **Banco calcula** pelos leitores da E12, sem SQL novo.
10. **Gravação.** Revalidar acesso, situação da conta e reserva antes de gravar `ask_history` e devolver dados. Registrar o uso efetivo em `ai_usage` (`inbound_message_id` nulo). Coordenar com a limpeza e o encerramento para que uma resposta tardia não recrie dados apagados. Enfileirar a limpeza em 90 dias.

### 5.2 Reaproveitar a E12 sem mudar o WhatsApp

Os ramos passam a devolver um resultado estruturado:

```
QueryBranch = { kind: "outcome"; outcome: QueryOutcome }
            | { kind: "ask"; reason: "ambiguous" | "not_found" | "period" | "item_missing";
                dimension?: QueryDimension; options: string[] }
```

`QueryOutcome` (core, `packages/core/src/reports/query-outcome.ts`) traz os números do banco, os períodos e a comparação, as unidades, o aviso de restritos, o caminho do link (quando houver) e, no ranking, os totais, "Outras" e a participação já calculados no core em BigInt (hoje estão dentro de `breakdownText`). O texto do WhatsApp passa a ser `whatsappText(outcome)` e `whatsappQuestion(ask)`, montados com as funções de hoje. Os testes atuais da E12 passam sem mudar expectativas, e entra um teste de igualdade do texto antes e depois para cada tipo.

O orquestrador do painel (`apps/api/src/modules/queries/panel-ask.ts`) reaproveita resolução, permissão e ramos, mas não usa pergunta pendente, `context.reply`, cota nem `whatsapp_queries`.

### 5.3 Regras que o painel aplica

- **Folha (RF30.Obs1 remete ao RF20):** para quem não vê folha, os totais saem **sem** a categoria sensível e com `restricted: true` ("Não inclui valores restritos.") (RF20.R5, DD-45). O link para o dashboard pode mostrar um total maior; o aviso explica a diferença.
- **Pergunta de volta (RF20.Obs3):** unidade ou item ambíguo ou não encontrado, ou período impossível, viram `clarify` com texto fixo do sistema e as opções (rótulos visíveis, sem valores). A resposta volta com `followUpOf`; o servidor junta o texto original guardado (do próprio usuário) com a resposta e reinterpreta, como o WhatsApp faz. A resposta igual a uma opção casa pelo rótulo exato (`matchCatalogItem` já dá prioridade ao rótulo).
- **Não coberta (Obs2, CA03):** `unsupported` com "Ainda não sei responder isso com os dados do sistema." e sugestões fixas por permissão (`[PROVISÓRIO – P08]`). **Fora do escopo** (RF19): `refused` com reason `out_of_scope` e o texto padrão.
- **`my_entries`:** liberado a quem tem `report:view`.

### 5.4 Histórico (RF30.Obs3, Exclusão e Pesquisa)

- Tabela nova `ask_history` (`tabela-nova.md`): `id` (UUID v7), `tenant_id`, `user_id`, `client_request_id`, `question` (até 500), `status` (`answered | clarify | unsupported | refused | failed`, CHECK), `queries` (jsonb, até 3 itens), `follow_up_of` (nulo ou id da mesma empresa), `created_at`. Cada item de `queries` guarda a consulta já resolvida de forma reproduzível: a `WhatsappQuery` com o item trocado pelo **rótulo exato que casou**, o `today` usado e os ids das unidades. Reabrir chama `resolveQueryPeriod(ref, today)` de novo, que é determinístico, então período e comparação saem iguais. Nada de valor.
- Papel do app com SELECT, INSERT e DELETE, sem UPDATE. RLS por empresa; as rotas filtram sempre pelo `user_id` do ator. Na FK composta, a remoção da pergunta anterior zera apenas `follow_up_of` ([PostgreSQL 16](https://www.postgresql.org/docs/16/ddl-constraints.html#DDL-CONSTRAINTS-FK)).
- **Proposta técnica para B7.** Separar as reservas em `ask_attempts`, com RLS, chave única por empresa, usuário e tentativa, instante e estado mínimo, sem pergunta, resposta, consultas ou valores. Expirar em até 90 dias, inclusive nas falhas. O histórico pode ser apagado sem perder o controle de duplicidade e de abuso. No encerramento, eliminar também essas reservas.
- `GET /api/ask/history`: as perguntas do próprio usuário nos últimos 90 dias, sem números.
- `GET /api/ask/:id`: reabre **refazendo as consultas guardadas** com as permissões de agora, sem IA e sem custo. Perdeu a permissão ou a unidade: `refused`. Rótulo que deixou de casar: `clarify`. Os números refletem correções posteriores, como a DRE.
- `DELETE /api/ask/history`: apaga as linhas do próprio usuário e invalida as reservas em andamento na mesma transação, preservando só o controle técnico. Apagar de verdade é o que o requisito pede (são perguntas, não lançamentos; a regra 4 vale para lançamentos). `ai_usage` não muda.
- **90 dias:** a leitura ignora linhas com mais de 90 dias (garantia), e um job atrasado de 90 dias por linha apaga a linha (fila `ask-history-purge` com DLQ, idempotente). No pg-boss 12.38 o prazo de retenção conta a partir do `start_after` (`plans.js:2855`), então a retenção de 8 dias da fila da exportação serve.

### 5.5 Contrato (`packages/core/src/contracts/ask.ts`, `.strict()`)

```
askRequestSchema   { question: string(1..500), followUpOf?: uuid, clientRequestId: uuid }
askResponseSchema  discriminado por status (todos com id, question, createdAt):
  answered     { results: AskResult[1..3] }
  clarify      { clarification: { text, options: string[] (0..8) } }   // texto do sistema
  unsupported  { message, suggestions: string[] }
  refused      { reason: "permission" | "out_of_scope", message }
AskResult      { query: WhatsappQueryKind, text: string, params: AskParams, restricted: boolean,
                 link: { path: "/dashboard" | "/lancamentos", search: string } | null, data: AskData }
               // text: frase curta montada pelo core com modelo fixo (P08), sem link e sem texto da IA;
               // a tela mostra text e desenha tabela e gráfico a partir de data
AskParams      { from, to, comparison: { from, to } | null, unitsLabel, unitIds[],
                 itemLabel: string | null, type: "revenue" | "expense" | null }
AskData        discriminado por query; o nome e o tipo de cada campo vêm do leitor da E12
               (a tarefa do contrato confere campo a campo e registra a diferença):
  summary      { revenueCents, deductionsCents, expensesCents, resultCents, previous | null,
                 resultChange }            // mesmos campos de computeIndicators
  my_entries   { rows[≤8], count, revenueCents, expenseCents, more }
  ranking      { items[≤8]: { label, amountCents, sharePermille }, othersCents, totalCents }
  item_total   { amountCents, previousAmountCents | null, change }
  evolution    { months[≤10]: { month, revenueCents, expensesCents, resultCents } }
  item_price   { unitOfMeasure, averageUnitPriceCents, minUnitPriceCents, maxUnitPriceCents,
                 purchases[≤8] (com a unidade de medida de cada compra), matchedCount,
                 otherUnitCount, withoutQuantityCount }
  empty        { }
askHistorySchema { items: { id, question, status, createdAt }[], nextCursor: string | null }
                 // GET /api/ask/history?cursor=&limit= (até 50 por página, ordem createdAt desc, id)
dreReportPdfListSchema { items: { id, month, detail, unitIds[], unitsLabel, createdAt }[] }
dreReportPdfRequestSchema { month, unitIds?, detail, clientRequestId }
```

Dinheiro em centavos inteiros no padrão dos relatórios; percentual em décimos de ponto. Erros: 403 `forbidden`, 404 `not_found`, 429 `too_many_questions` ou `too_many_requests`, 503 `ask_unavailable`, 400 `invalid_request`.

### 5.6 Evals

Suíte nova `--suite=ask` em `packages/ai/src/evals` (RF30.CA01 a CA03, comparação em duas chamadas, "não sei", fora do escopo, unidade citada e ambígua), baseline próprio. Rodar gasta crédito: só com o OK do Luís, junto com a suíte `query` para provar que o WhatsApp não piorou.

## 6. Interface (Antigravity), em plano separado

As telas ficam no plano `docs/superpowers/plans/2026-12-21-f11-interface-antigravity.md`, executado depois pelo Antigravity. Ele começa quando o plano principal entregar os contratos (A2, B2) e as APIs falsas do E2E com a matriz de papéis (A3, B3). Componentes reaproveitados, conforme o mapeamento do painel:

- **F11a:** "Baixar PDF" na `DreView` (mês, `unitIds` e `detail` da URL), trava síncrona `useRef` e `clientRequestId` preservado em erro de rede; lista "PDFs gerados" no padrão `ExportsTable` (`hidden md:block`) e `ExportCard` (`md:hidden`), sem polling (o PDF sai na hora); "Gerar de novo" com a frase sobre os dados de agora. Erros: `forbidden`, 429, 5xx e offline (`status 0`).
- **F11b:** rota `/perguntas` ("Perguntar" em `NAV_ITEMS` com `report:view`, `APP_ROUTES` e `MENU` do `context.spec.ts`); `Textarea` com contador de 500, trava `useRef` e `clientRequestId`; a resposta mostra `text`, desenha tabela e gráfico com `ChartFrame` ("Gráfico | Tabela") a partir de `data`, parâmetros no padrão `Facts`/`Fact` e o link com `buttonVariants({ variant: "outline", size: "sm" })`; aviso de restritos; opções da pergunta de volta e sugestões como chips `outline`; histórico em `BlockBoundary` e `useIsClient`, paginado, com `AlertDialog` para "Limpar histórico"; `tenantKey` em toda chave; pergunta e resposta sempre como texto puro; texto digitado preservado em falha de rede.
- Compartilhar `Facts`, `Fact`, `ChartFrame` e `BlockBoundary` via `apps/web/components/`, preservando os importadores existentes. Ao extrair `QueryBlock`, manter a tradução dos erros internos na feature de origem e passar a função por parâmetro.
- O plano da interface fecha a F11 (status na `painel.md` e parte de tela do roteiro).

## 7. Dependências

| Item | Efeito na F11 | Bloqueia? |
|---|---|---|
| F12a (DRE) | Fonte única do PDF | Não (feita) |
| E12 (consultas) | Base das perguntas | Não (feita) |
| **E13a** (RF33) | As recorrentes VARIAVEL passarão a alimentar "sem lançamento" (RF33.Obs3, RF28.R2); hoje a lista vem do histórico (DD-52, item 4). A mudança fica em `dreSums`/`buildDre` e vale para tela e PDF juntos. Quem fizer a E13a mexe em `loadDreReport`, não na F11. | Não |
| **E13b** (RF34) | Envio do PDF no dia 1 (RF34.Obs4) usa `dreDocument` e o escritor da F11, mas fica com a E13b e a F8 (e-mail real). | Não |
| **F4-1** | Se os sócios tirarem o valor de "Pessoal (restrito)", muda `dreSums`/`buildDre` e o breakdown; o PDF herda. Nas perguntas, o ranking já tira a folha dos totais para quem não a vê. | Não (decisão 4) |
| **F12-4** | Se os sócios esconderem a estimativa do Simples de quem não é Dono ou Contador, muda o serviço do imposto; tela, XLSX e PDF herdam. As perguntas não mostram imposto. | Não (decisão 4) |
| E14b-7 | O índice aponta F11, mas é RF37. A F9 corrige o índice em A1 e dá baixa em E1. Na integração da F11, verificar sem reabrir. | Não |
| F9 (somente leitura e encerramento) | Preservar as leituras autorizadas da seção 4.2. Incluir `report_pdfs`, `ask_history`, `ask_attempts` e jobs de limpeza no encerramento da F9 (B6), sem arquivo PDF persistido. | Para integrar a F11 |

## 8. Riscos e cobertura

| Risco | Cobertura |
|---|---|
| PDF diferente da tela | Serviço único; integração compara o modelo usado pela rota do PDF com `dreDocument(GET /api/reports/dre)` para o mesmo ator e mês; escritor testado com a superfície que grava |
| Nome de categoria sensível no PDF ou na pergunta | `dreDocument` só recebe o que a DRE já filtrou; integração com gerente sem VER_FOLHA procurando o nome no modelo e no corpo cru da pergunta |
| IA inventando número ou texto | A IA não vê dados; nenhum texto dela aparece; CA03 testa que nenhum número sai |
| Prompt injection na pergunta | Só a escolha de ferramenta e os parâmetros validados pelo Zod saem da IA; textos mostrados são do sistema |
| Refatoração dos ramos mudar o WhatsApp | Testes atuais sem mudança de expectativa e igualdade de texto por tipo |
| Vazamento entre empresas e usuários | RLS e isolamento em todas as tabelas da F11; rotas sempre com `user_id`; histórico de outro usuário da mesma empresa dá 404 |
| Duplo clique cobrando IA duas vezes | Reserva única antes da IA, testada com chamadas concorrentes e limpeza do histórico |
| Acentos no PDF | Primeiro teste do escritor com "Ç, ã, é"; plano B com TTF |
| Muitos jobs de 90 dias | Incluir a expiração de tentativas sem resposta no teste de volume. Se necessário, avaliar `schedule` diário (F11-2) |

## 9. Avaliação do mapeamento do painel (Antigravity, 21/12/2026)

| Proposta do mapeamento (seções 3 e 6) | Decisão | Motivo |
|---|---|---|
| PDF por job assíncrono na infraestrutura de exportações (`POST` cria job, lista com `queued`/`generating`, link de 1 h, polling, aviso na casca) | **Não reaproveitar** a fila; reaproveitar o **padrão visual** da lista | A F5 exige `export:data` na lista, no link, no download, no worker e em `canDeliverExport` (`exports-routes.ts:106-126`, `export-authorization.ts:16-60`), e o gerente não tem essa permissão; os filtros são de lançamentos (`entryFiltersSchema`) e a extensão do arquivo é fixa em `xlsx/csv/zip` (`export-failure.ts:7-10`). Separar a autorização por conteúdo mexeria em código sensível já revisado. A estimativa de 1 a 3 páginas e a meta de menos de 1 s precisam de medição em A6. O desenho síncrono dispensa arquivo guardado e S3. Decisão 1 do Luís |
| `POST /api/reports/dre/pdf` com `{ month, unitIds, detail, clientRequestId }` | **Aceito** (devolve o PDF na hora) | É escrita do registro; idempotente pela chave |
| Lista "por mês e unidade" com `status`, `errorCode`, `available`, `fileSize` | **Aceito em parte**: mês e unidade como filtro; sem `status`, `available` nem `fileSize` | Não há job nem arquivo guardado |
| `POST /api/ask` com `unitIds?` | **Sem `unitIds`** | As unidades vêm da pergunta ou do seletor do painel (`X-Context`), como o RF20.R3; um segundo caminho de unidade abriria divergência com o contexto |
| Resposta com `answerText` do servidor | **Aceito** como `text` por resultado, montado pelo core com modelo fixo | Evita que a tela monte frases e mantém o texto da IA fora da resposta |
| `queriesExecuted` (nome e parâmetros) | **Aceito** como `results[].query` e `results[].params` | Mesmo conteúdo do campo "Consultas Executadas" do RF30 |
| Blocos de tabela e gráfico para o `ChartFrame` | **Aceito**: valores do banco em `data`; a tela formata | A tela só formata (`apps/web/CLAUDE.md`) |
| Links para `/lancamentos`, `/dashboard` ou `/dre` | **Aceito** `/lancamentos` e `/dashboard` | As consultas do RF20 não têm tela de DRE como destino; `/dre` fica para quando houver consulta de DRE |
| `refused_permission`, `not_supported`, `out_of_scope` | **Aceito** com outros nomes: `refused` (reason `permission` ou `out_of_scope`) e `unsupported` | Um discriminador só (`status`) |
| Histórico de 90 dias com paginação por cursor | **Aceito** | Até 60 perguntas por hora cabem em muitas páginas |
| Contador pergunta e gera PDF | **Aceito** (já estava) | Matriz 2.3 |
| `read_only` e `canceled` liberados para PDF e perguntas | **Aceito** | São leitura (`accountAllows`) |
| Extrair `Facts`, `Fact` e `QueryBlock` para `components/` | **Aceito com adaptação** para isolar `internalErrorMessage` | Regra de não importar entre features |
| Texto da pergunta e da resposta como texto puro | **Aceito** | Defesa contra injeção, junto com o texto da IA fora da resposta |
