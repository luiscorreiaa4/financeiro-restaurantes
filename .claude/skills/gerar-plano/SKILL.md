---
name: gerar-plano
description: Desenha e planeja uma etapa do canal (E#) ou do painel (F#) pelo fluxo Superpowers (DD-18) e grava o desenho em docs/superpowers/specs/ e o plano em docs/superpowers/plans/, com cada tarefa classificada como HAIKU, NATIVA ou CRÍTICA para a execução híbrida. Não implementa nada. Invocada pelo Luís com /gerar-plano <etapa> ou /gerar-plano próxima.
argument-hint: "[F12 | E13 | F13b | próxima] [grilling]"
disable-model-invocation: true
---

# Gerar o desenho e o plano de uma etapa

Argumento recebido: `$ARGUMENTS`. Responda sempre em português do Brasil. Use AskUserQuestion (opções clicáveis, recomendada primeiro, uma pergunta por vez) em toda escolha e aprovação.

O modelo desta fase é o da sessão. O esperado é modo de plano com Opus ("Opus in plan mode"). Se a sessão não estiver em modo de plano, trabalhe só lendo e desenhando e não grave nada no repositório até a aprovação do plano.

## 1. Resolver a etapa

- `E<n>[letra]` → `docs/planos/canal-whatsapp.md`; `F<n>[letra]` → `docs/planos/painel.md`. Outro nome (por exemplo "pós-F2"): pergunte qual é a origem (andamento.md, pendencias.md).
- `próxima`, ou argumento vazio: leia só a tabela de progresso dos dois planos (Grep `^\| [EF]\d` ). Candidatas são as linhas com status "A fazer" que não estejam marcadas "(v1.1)", "Só listada", "Bloqueada" ou "Adiada", com as dependências feitas. Mostre as candidatas pelo AskUserQuestion, com a recomendada primeiro e o motivo em uma linha. Nunca escolha sozinho: o `CLAUDE.md` registra que a próxima etapa do painel está "a definir" (DD-47).
- Se a palavra `grilling` vier no argumento, use `mattpocock-skills:grilling` no lugar do `superpowers:brainstorming`.
- Se já existir desenho ou plano da etapa em `docs/superpowers/specs/` ou `plans/`, avise e pergunte se é para revisar o existente ou recomeçar.

## 2. Leitura inicial (obrigatória, nesta ordem)

O recon pesado vai para subagentes (seção 5); você lê o que for decisão.

1. `CLAUDE.md` da raiz e o `CLAUDE.md` do módulo que a etapa toca (`apps/web/CLAUDE.md`, `apps/api/src/dev/CLAUDE.md`), mais as regras de `.claude/rules/` pertinentes (os cabeçalhos dizem o assunto).
2. No plano de origem: a seção da etapa (Objetivo, Entregas, Testes, Pronto quando), a tabela de progresso e as pendências que a etapa herda em `docs/planos/andamento.md` e `docs/planos/pendencias.md`.
3. Desenhos e planos anteriores da mesma família em `docs/superpowers/specs/` e `plans/`. Não reabra o que já foi decidido.
4. As regras em `docs/requisitos.md`: Grep `^### RFnn` dos RFs que o plano lista e leia só a faixa (nunca o arquivo inteiro). Decisões DD-xx relacionadas em `docs/decisoes.md` (Grep pelo ID). O subagente `buscador-requisitos` faz isso bem.

Nunca leia, mostre ou copie o `.env`. Em conflito entre o plano de origem e `requisitos.md`, vale `requisitos.md`: avise e proponha a correção, não escolha sozinho.

## 3. Desenho

1. Rode `superpowers:brainstorming` (ou `mattpocock-skills:grilling`). Não pergunte o que o código, os requisitos ou as decisões já respondem: proponha um padrão e o motivo. Pergunte primeiro o que muda o tamanho da etapa (dividir em subetapas a, b, c é uma resposta válida).
2. Itens 🧭 (decisão nossa) e ⚠️ (não verificado) da etapa: liste todos. Os 🧭 viram perguntas; os ⚠️ viram passo de conferência (seção 5).
3. Conferência por um construtor independente: com o desenho escrito, despache um subagente (`Plan` ou `general-purpose`, `model: "sonnet"`) que lê só o desenho e devolve as perguntas que ainda precisaria responder para construir. Responda as que o projeto já responde, decida as pequenas marcando "chamada minha" e traga ao Luís, numa mensagem só, as que são dele.

Regra nova ou mudança de regra entra primeiro em `docs/decisoes.md` e `docs/requisitos.md` (subindo a versão no topo): isso é a **primeira tarefa** do plano. O desenho e o plano citam RF, CA e DD; não copiam regra.

## 4. Plano

Use `superpowers:writing-plans`. Além do cabeçalho dele (Goal, Architecture, Tech Stack, Spec), o plano traz:

- **Global Constraints**: valores copiados do requisito (limites, textos, prazos), com o `RFnn.Rn` ao lado.
- **Review Focus**: cinco entradas ou falhas prováveis que nenhuma tarefa exercita; cada linha vira teste na tarefa dona.
- **Desvios do desenho aprovado**, se houver, com o motivo.
- **Tarefas pequenas**, cada uma com entregável testável: arquivos exatos (Create/Modify/Test); bloco "Interfaces" (Consumes/Produces com assinaturas exatas); testes com nome e asserções; comando e saída esperada (níveis da skill `testes-direcionados`); último passo "sugerir commit" (nunca commitar).
- **Classe e modelo em cada tarefa**, pelo critério de `.claude/skills/executar-plano/classes-e-modelos.md` (fonte única; leia antes de classificar). Toda CRÍTICA tem revisor Opus (política do arquivo); em dúvida entre duas classes, suba.
- **Itens ⚠️**: um passo para conferir na documentação ou nos tipos instalados (`node_modules/<pacote>/dist/*.d.ts`, não só a faixa de versão), com o plano B se a premissa cair.
- **Migration**: seguir `.claude/rules/tabela-nova.md` (RLS, REVOKE/GRANT, fixtures, contagem em `schema.test.ts`). A tarefa termina com o comando `pnpm db:migrate` para o Luís rodar.
- **Prompt ou schema de extração em `packages/ai`**: tarefa de evals marcada "pedir ao Luís antes de rodar" (gasta crédito).
- **Contagem por classe** (tabela HAIKU, NATIVA, CRÍTICA).
- **Última tarefa: fechamento** (verificação final, tabelas de progresso, `andamento.md` e `pendencias.md`, `CLAUDE.md`, roteiro à mão em `docs/planos/<etapa>-roteiro.md`). O roteiro não bloqueia a etapa.

Títulos de tarefa no formato `### Task N: <título> — <CLASSE>`, para o `task-brief` do `superpowers:subagent-driven-development` achar cada uma. Se o plano tiver subetapas, use `### Task A1:` e avise que a execução vai extrair os briefs à mão.

Autorrevisão antes de entregar: cobertura do desenho (cada decisão tem tarefa), nomes consistentes entre tarefas, e proporção (plano muito maior que o desenho é transcrição de código, não plano).

## 5. Subagentes (poupe o modelo principal do que não é decisão)

- Recon de código: `Explore` (`model: "haiku"`; `"sonnet"` se a área for intrincada), em paralelo quando as áreas forem independentes. Peça relatório curto com caminhos e linhas.
- Regras e decisões: `buscador-requisitos` com o tema ou os RFs.
- Confirmar ⚠️: subagente `model: "sonnet"` com a pergunta exata e onde olhar (documentação oficial ou `node_modules`).
- Você fica com: ler o que voltou, decidir, perguntar, desenhar e escrever o plano. Não cole arquivos grandes no contexto sem necessidade.

## 6. Gravação e entrega

Em modo de plano, escreva desenho e plano no arquivo de plano da sessão. Com a aprovação (saída do modo de plano), grave:

- desenho: `docs/superpowers/specs/AAAA-MM-DD-<etapa>-<assunto>-design.md`
- plano: `docs/superpowers/plans/AAAA-MM-DD-<etapa>-<assunto>.md`

e acrescente na linha da etapa, na tabela de progresso, o caminho dos dois. Não implemente nada, não crie branch e não commite.

Respeite as regras inegociáveis do `CLAUDE.md`. Não adicione dependência sem aprovação do Luís. Não reabra decisões marcadas ✅.

Resposta final, curta: o que o desenho decide; as "chamadas minhas" para o Luís conferir; os desvios; a contagem por classe e as CRÍTICAS (todas com revisor Opus); o que fica para a execução. Feche com: "Para executar: `/executar-plano <etapa>` numa sessão nova, fora do modo de plano."
