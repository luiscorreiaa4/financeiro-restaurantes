# E12: consultas e resumos pelo WhatsApp (desenho)

Data: 02/12/2026. Etapa do canal: E12 (`docs/planos/canal-whatsapp.md`). Requisito: RF20, com RF21.R3 (cota) e RF06 (papéis). Este documento cita as regras de `docs/requisitos.md` e não as copia.

## Contexto e por quê

A DD-12 colocou no MVP só os três resumos fixos ("resumo de hoje", "da semana", "do mês") e deixou a pergunta livre do RF20 para a v1.1. Nesta sessão, o Luís decidiu **antecipar a pergunta livre para o MVP**: o dono quer perguntar do jeito que fala ("quanto vendi ontem no Centro?") e receber o número na hora, calculado pelo banco. Os atalhos fixos continuam como comandos sem IA.

Para caber em revisões do tamanho das etapas anteriores, a E12 se divide em duas:

- **E12a (este desenho):** a base inteira (a IA reconhece que a mensagem é uma consulta e escolhe a consulta e os parâmetros; período em linguagem natural; unidade; permissões; pergunta de volta; cota; evals) com duas consultas: **RESUMO** e **MEUS_LANCAMENTOS**, mais os três atalhos fixos.
- **E12b (desenho próprio depois):** as outras seis consultas do RF20.R1 (POR_CATEGORIA, POR_FORNECEDOR, POR_FORMA_PAGAMENTO, POR_CANAL, EVOLUCAO, PRECO_INSUMO), sobre a mesma base.

## Metas, não metas e antimetas

**Metas (E12a)**
- RF20.CA02, CA03, CA04 e CA05 passam pelo `pnpm dev:chat`. O CA01 (bebidas, categoria) é da E12b.
- Texto e áudio funcionam (o áudio já vira texto antes da extração).
- Um lançamento continua custando **uma** chamada de IA; só a consulta paga a segunda.
- Toda resposta diz o período e as unidades consideradas (RF20.Obs1) e tem até 12 linhas (Obs2).

**Não metas**
- As seis consultas da E12b.
- O aviso de 80% da cota no painel (RF21.R3): fica para a F9 ou F10, que terão a tela.
- Perguntas pelo painel (RF30, F11): a base em `packages/ai` e `packages/core` deve servir a ela depois, mas a tela não entra aqui.
- Resumo semanal automático (RF34, E13).

**Antimetas (falha mesmo que "funcione")**
- A IA produzir, somar ou arredondar qualquer número da resposta (regra inegociável 3, RF20.R1).
- Uma resposta mostrar dado de folha, de outra unidade ou de outra pessoa a quem não pode ver (RF20.R4 a R6, `.claude/rules/sensivel-falha-fechado.md`).
- A extração de lançamentos piorar nos evals por causa da intenção nova.
- Contar duas vezes na cota a mesma mensagem quando o job é reprocessado.

## Abordagens consideradas

| | Como | Troca | Escolha |
|---|---|---|---|
| A | Intenção nova `query` na extração; quando aparece, uma segunda chamada (tool use) escolhe a consulta e os parâmetros | Lançamento continua com 1 chamada; consulta custa 2 (cerca de US$ 0,0008). Mudança pequena no prompt da extração, que precisa passar nos evals | **Escolhida pelo Luís** |
| B | Uma chamada só, com o schema da extração ganhando todos os parâmetros de consulta | Consulta mais barata, mas o prompt cresce em toda mensagem e arrisca a extração, que é a maior parte do tráfego | Descartada |
| C | Classificador separado antes de tudo | Isolado, mas dobra custo e latência de todo lançamento | Descartada |

Também descartado: só comandos fixos (o caminho original da DD-12), porque o Luís quer a pergunta livre já no MVP.

## Decisões do Luís nesta sessão (02/12/2026)

1. **Folha para o gerente sem VER_FOLHA:** segue o RF20.R5 e o CA02. O total **não inclui** valores de categoria sensível e a resposta avisa "não inclui valores restritos". O dashboard continua como está (DD-41, total com folha). A diferença entre os dois é aceita e registrada.
2. **Lançador sem CONSULTAR_RELATORIOS_WHATSAPP** que pede resumo (atalho ou pergunta): **recusa padronizada**. Ele continua com MEUS_LANCAMENTOS (RF20.R6, CA03).
3. **Pergunta livre antecipada para o MVP**, em duas partes (E12a e E12b), pela abordagem A.
4. **Unidade não citada:** vale a unidade atual da pessoa (a do `trocar unidade`), como no RF20.R3; "geral" ou "todas" soma as unidades de acesso.
5. **Comparação do RESUMO:** mesmo trecho do período anterior. "Mês até hoje" (01 a 15/12) contra 01 a 15/11; "semana até hoje" contra o mesmo trecho da semana passada; "hoje" contra ontem.
6. **Cota:** toda consulta conta (atalhos e pergunta livre), como diz o RF20.Obs5.
7. **Mensagem com lançamento e pergunta juntos:** grava o lançamento como hoje, e a confirmação acrescenta a orientação de mandar a pergunta em mensagem separada.

Registro: decisão nova **DD-45** em `docs/decisoes.md` (substitui a parte da DD-12 que deixava a pergunta livre na v1.1 e registra os itens 1, 2, 5, 6 e 7), RF20 e RF21 atualizados em `docs/requisitos.md` (versão 1.23), `docs/escopo-por-fase.md` (RF20 inteiro no MVP) e a linha da E12 em `docs/planos/canal-whatsapp.md` (E12a e E12b). Isso entra **antes** do código. O item 1 resolve a diferença entre o RF20.R5 e a DD-41: no WhatsApp vale o RF20.

## Desenho

### Fluxo de uma mensagem

1. `decideRoute` (`packages/core/src/conversation/routing.ts`) não muda de ordem. Os atalhos entram em `parseCommand` (`commands.ts`) como o comando `summary` com período `today`, `this_week` ou `this_month`, e unidade "geral" opcional ("resumo do mês geral"). Variações aceitas: "resumo de hoje", "resumo hoje", "resumo do dia", "resumo da semana", "resumo semana", "resumo do mês", "resumo mes", cada uma com "geral" opcional no fim. Atalho **não chama IA**.
2. Sem comando, a mensagem vai para a extração como hoje. O `ExtractionResultSchema` (`packages/core/src/entry/extraction.ts`) ganha:
   - a intenção `query` (ao lado de `register`, `out_of_scope` e `unclear`), com `entries` vazio;
   - o campo `also_asked_query: boolean`, usado só com `register`, para a orientação do item 7.
3. Com `query`, o handler chama o **interpretador de consulta** (`packages/ai`, novo `ClaudeQueryInterpreter`): Haiku, **tool use** (uma ferramenta por consulta; na E12a, `resumo` e `meus_lancamentos`), sem ferramenta de "responder livremente". Ele devolve a consulta escolhida e os parâmetros em forma simbólica, ou "preciso perguntar" com o texto da pergunta. A saída é validada por Zod; inválida ou recusada vira a resposta de "não entendi" já existente.
4. O **core** resolve os parâmetros (período, unidades, permissão; ver abaixo). O **banco** calcula. O **core** formata a resposta. O handler grava a resposta e registra a consulta na cota.

`ai_usage` registra as duas chamadas (regra inegociável 8), ligadas à mesma mensagem de origem; a tabela não ganha coluna de tipo de chamada (o RNF08 pede custo por empresa, não por tipo).

### Parâmetros que a IA devolve (nunca datas calculadas por ela)

- **Período simbólico:** `today`, `yesterday`, `this_week`, `last_week`, `this_month`, `last_month`, `month` (ano e mês, como "setembro" ou "setembro de 2025"), `range` (datas explícitas que a pessoa escreveu, como "de 1 a 10 de outubro") ou `unspecified`. O core transforma em datas com o "hoje" no fuso da unidade (o mesmo cálculo de "hoje" que o canal já usa ao gravar lançamento). `unspecified` vira o mês corrente até hoje (RF20.R2, CA04). Semana vai de segunda a domingo. Ano não citado em `month` é o mais recente que não está no futuro.
- **Unidade:** `current`, `all` ("geral", "todas") ou um nome citado. O nome é casado pelo core com a lista de unidades de acesso, pelo mesmo mecanismo da unidade citada no texto (`cited-place.ts`, DE-25). Nome que casa com mais de uma unidade, ou com nenhuma de acesso, gera pergunta (RF20.Obs3).
- **Comparação (só RESUMO):** a IA não escolhe. O core aplica a regra da decisão 5 para períodos "até hoje" (`today`, `this_week`, `this_month`, `unspecified`). Para períodos fechados (`yesterday`, `last_week`, `last_month`, `month`), compara com o período fechado anterior do mesmo tipo (dia, semana ou mês). Para `range`, compara com o mesmo número de dias imediatamente antes (`comparisonPeriod(..., "previous_period")` de `packages/core/src/contracts/period.ts`). A função nova de "mesmo trecho anterior" mora no core, junto da `comparisonPeriod`, com testes de fim de mês (31/03 contra fevereiro vira 28 ou 29/02).

### Permissões e recorte (core, sem infra)

Função pura nova, irmã de `reportScopeFor` (`packages/core/src/permissions/report-scope.ts`), por exemplo `whatsappQueryScopeFor(actor, query, units)`:

- **RESUMO** exige `report:whatsapp` (dono e gerente; lançador só com CONSULTAR_RELATORIOS_WHATSAPP) em **cada** unidade do recorte. Sem permissão: recusa padronizada. Unidade fora do acesso: recusa, sem dizer se a unidade existe.
- **MEUS_LANCAMENTOS** vale para dono, gerente e lançador: só lançamentos com `created_by` igual ao ator, dentro das unidades de acesso. Usa o mesmo recorte do painel (`entryScopeFor`), inclusive na regra de sensível.
- **Folha no RESUMO:** quem não vê sensível (`canSeePayroll` falso, a mesma conta do `reportScopeFor`) recebe totais **sem** os lançamentos cuja categoria é sensível, pela `sensitiveExpression` (falha fechado), e a linha "Não inclui valores restritos." O dono e o gerente com VER_FOLHA recebem tudo.
- O contador nunca chega aqui: não é identificado pelo canal (RF20.R7, DE-26).

### Banco (`packages/db`)

- **RESUMO:** reaproveita `reportReader.periodSums` com uma opção nova para excluir o sensível (`excludeSensitive`), aplicada como filtro em todas as somas. O dashboard não muda (ele não passa a opção).
- **MEUS_LANCAMENTOS:** leitura pelo `entryReader` com o recorte do ator e `created_by` igual a ele, ordenada por data e criação, mais contagem e somas por tipo calculadas pelo banco.
- **Cota:** tabela nova `whatsapp_queries` (`tenant_id`, `user_id`, `inbound_message_id` **único**, `query_kind`, `created_at`), com RLS e teste de isolamento. Uma linha por consulta respondida (atalho ou pergunta livre, inclusive a resposta "sem lançamentos no período"; recusa por permissão e pergunta de volta não contam). O índice único em `inbound_message_id` garante que reprocessar o job não conta duas vezes. Nenhum valor nem texto da pergunta vai para a tabela.
- Contagem do mês pelo calendário de `America/Sao_Paulo`, como os outros limites do RF21.

### Cota (RF21.R3)

Constante única `WHATSAPP_QUERIES_PER_MONTH = 300` com `[PROVISÓRIO – P03]`, junto dos limites de `packages/core/src/media/limits.ts`. A conferência acontece **antes** da segunda chamada de IA (e antes de calcular um atalho). Ao bater 100%, a resposta orienta a usar o painel, que não tem cota.

### Resposta (core, texto `[PROVISÓRIO – P08]`)

Formatação pura no core, com `formatBRL` e as datas em `dd/mm`. Até 12 linhas.

RESUMO, exemplo de gerente sem VER_FOLHA:

```
Resumo de 01/12 a 15/12, Restaurante Centro:
Receita: R$ 48.210,00
Taxas e deduções: R$ 2.930,40
Despesas: R$ 31.004,15
Resultado: R$ 14.275,45 (+8,2% sobre 01/11 a 15/11)
Não inclui valores restritos.
```

As contas (deduções, despesas e resultado) usam `computeIndicators` (`packages/core/src/reports/indicators.ts`), as mesmas do dashboard. A variação vem de `changeOf`. Período sem nenhum lançamento: "Nenhum lançamento de 01/12 a 15/12 no Restaurante Centro."

MEUS_LANCAMENTOS: período e unidades na primeira linha; até 8 lançamentos (data, descrição curta, valor, sinal de receita ou despesa); uma linha de totais (quantidade, receitas e despesas); se houver mais, "e mais N. Veja todos no painel: <link>", com o link para `/lancamentos` filtrado pelo período.

Recusa padronizada (permissão): "Você não tem acesso a resumos pelo WhatsApp. Peça ao dono da conta, se precisar." Cota esgotada: "As consultas pelo WhatsApp deste mês acabaram. Veja os números no painel: <link>."

A resposta é gravada em `outbound_messages` com o propósito novo `report` (não aceita correção por reply, como `help` e `notice`).

### Pergunta de volta (RF20.Obs3)

Quando o interpretador ou o core precisam perguntar (unidade ambígua ou desconhecida, período impossível de entender), a pergunta usa o mecanismo de pergunta pendente que o canal já tem (`pendingAnswer` em `apps/api/src/modules/entries/entry-handlers.ts`), com um rascunho do tipo "consulta" que guarda o texto original. A resposta do usuário reapresenta ao interpretador o texto original mais a resposta, como a extração já faz. A pergunta vence pelo mesmo prazo das outras.

### Mensagem mista (decisão 7)

Com `register` e `also_asked_query` verdadeiro, a confirmação do lançamento ganha uma linha: "Para consultas, mande a pergunta numa mensagem separada." Nenhuma consulta é respondida nessa mensagem.

### Ajuda

A mensagem de `ajuda` passa a listar os três atalhos e um exemplo de pergunta livre. O lançador sem a permissão vê só "o que eu lancei hoje?".

### Evals (`packages/ai`)

- **Extração:** o dataset (`packages/ai/src/evals/dataset.jsonl`) ganha casos de consulta (intenção `query`), casos mistos (`also_asked_query`) e casos de lançamento parecidos com pergunta ("quanto foi o gás? 120"). A acurácia de intenção e a de lançamento exato não podem cair em relação ao `baseline.json`.
- **Interpretador:** conjunto novo de casos (consulta, período simbólico, unidade) com runner e baseline próprios, no mesmo comando `pnpm --filter @app/ai eval` e com a mesma trava de orçamento.
- Rodar os evals gasta crédito e é feito pelo Luís (como a F6c-1).

### Testes que provam a etapa

- Core: resolução de período (incluindo virada de mês, ano bissexto e semana que cruza o mês), mesmo trecho anterior, `whatsappQueryScopeFor` para cada papel, formatação da resposta e o limite de 12 linhas.
- Banco: `periodSums` com `excludeSensitive` reconciliado com SQL independente (conexão admin, `tenant_id` explícito) contra valores esperados feitos à mão (CA05); isolamento de `whatsapp_queries`; reprocessar não conta duas vezes.
- API (integração, interpretador falso): CA02 (gerente sem VER_FOLHA, total sem folha e com o aviso), CA03 (lançador: "o que eu lancei hoje?" responde; "quanto vendemos hoje?" recusa), CA04 (sem período, mês corrente até hoje), duas empresas, cota esgotada sem a segunda chamada de IA, atalho sem nenhuma chamada de IA, mensagem mista.
- Roteiro à mão pelo `pnpm dev:chat` no fim (preferência do Luís: roteiros manuais no fim, sem bloquear a etapa).

## O que fica para quem constrói

- Nomes exatos dos tipos, das ferramentas do tool use e dos arquivos novos.
- O prompt do interpretador (curto, com a lista de unidades de acesso e a data de hoje para entender "ontem"; a data serve só para a IA classificar o período, nunca para calcular).
- Se o `entryReader` ganha uma função nova ou um parâmetro para MEUS_LANCAMENTOS.
- O link do painel usa `APP_URL` (já validada em `packages/config/src/env.ts`) mais `/lancamentos` com o período nos parâmetros que a lista já entende.

## Chamadas minhas (para o Luís conferir)

- Semana de segunda a domingo.
- Com "geral", o "hoje" usa o fuso da unidade atual da pessoa (unidades em fusos diferentes são raras e a F1b-13 ainda trata disso).
- O rascunho de pergunta pendente do tipo "consulta" vai no `draft` (jsonb) que já existe, sem coluna nova, se o schema permitir; senão, quem constrói decide a migration.
- "Restritos" no RESUMO = categoria sensível (`sensitiveExpression`), como diz o RF20.R5, e não o grupo do DRE `pessoal` que a DD-41 usa no indicador de folha do dashboard.
- Na cota, contam só as consultas respondidas (inclusive "sem lançamentos"); recusa e pergunta de volta não contam.
- MEUS_LANCAMENTOS mostra até 8 lançamentos e manda o resto para o painel.
- Período fechado compara com o fechado anterior do mesmo tipo; intervalo explícito compara com o mesmo número de dias imediatamente antes.
