---
name: executar-plano
description: Executa o plano já aprovado de uma etapa (E# ou F#) em docs/superpowers/plans/, com Sonnet como orquestrador, tarefas classificadas em HAIKU, NATIVA ou CRÍTICA, revisor por tarefa crítica, revisão final em Opus, sem commit até o Luís pedir, e o fechamento de etapa. Retoma pelo ledger se a execução já começou. Invocada pelo Luís com /executar-plano <etapa>, /executar-plano próxima ou /executar-plano <etapa> classificar.
argument-hint: "[F13b | E14c | próxima] [classificar]"
disable-model-invocation: true
---

# Executar o plano de uma etapa

Argumento recebido: `$ARGUMENTS`. Responda sempre em português do Brasil. Use AskUserQuestion (opções clicáveis, recomendada primeiro) sempre que precisar perguntar ou pedir aprovação.

Você é o orquestrador. A execução foi pensada para Sonnet: se o modelo desta sessão for Opus, avise uma vez no início (custo) e siga se o Luís confirmar. Material de apoio nesta pasta:

- `classes-e-modelos.md`: as três classes, quando chamar o Opus e a revisão final. Leia antes de classificar.
- `reference.md`: diff sem commit, briefs, limite de uso, verificação final e fechamento.
- `scripts/snap.sh`: retrato da árvore de trabalho sem commit.

## 1. Resolver o plano

- `E<n>[letra]` ou `F<n>[letra]`: Glob `docs/superpowers/plans/*-<id em minúsculas>-*.md`. Mais de um (revisões): pergunte qual. Nenhum: pare e sugira `/gerar-plano <etapa>`.
- `próxima` ou vazio: entre os planos de `docs/superpowers/plans/`, os de etapa ainda não "Feita" nas tabelas de `docs/planos/canal-whatsapp.md` e `docs/planos/painel.md`, mais recentes primeiro. Confirme pelo AskUserQuestion antes de seguir.
- O desenho é o arquivo citado na linha "Spec" do cabeçalho do plano; se faltar, Glob `docs/superpowers/specs/*-<família>*-design.md` (a F13b usa o desenho da F13).
- Ledger: `.superpowers/sdd/<nome do plano sem .md>/progress.md`. Se existir, é **retomada**: leia o ledger e `git status`, diga ao Luís de onde vai continuar e não refaça tarefa marcada "complete".
- Palavra `classificar` no argumento: faça só as seções 2 e 3 (leitura e tabela de classes) e pare. Não crie branch nem edite arquivo.

## 2. Leitura inicial (obrigatória)

`CLAUDE.md` da raiz; o `CLAUDE.md` do módulo que o plano toca; as regras de `.claude/rules/` que o plano citar, mais `testes-integracao-ambiente.md` e `sensivel-falha-fechado.md` se ele tocar banco, rotas ou dado sensível; o desenho e o plano inteiros.

Nunca leia, mostre ou edite o `.env`. Em conflito entre o plano e `docs/requisitos.md`, vale `requisitos.md`: pare e avise.

Antes da primeira tarefa: `docker info` (a integração usa Testcontainers; se o Docker estiver desligado, peça ao Luís para abrir) e um branch para a etapa (`feat/<etapa>-<assunto>`, a partir do branch atual; nunca trabalhe em `main`).

## 3. Classificação (o Luís aprova)

Monte a tabela `tarefa | classe | modelo do implementador | revisor (Opus nas críticas)` pelo critério de `classes-e-modelos.md`, partindo da classe que o plano sugere. Discorde do plano só com motivo em uma linha. Mostre a tabela e peça aprovação pelo AskUserQuestion. Registre a tabela aprovada no topo do ledger.

## 4. Execução

TDD sempre (`superpowers:test-driven-development`): teste falhando, implementação, teste passando. Verificação de cada tarefa pela skill `testes-direcionados` (nível 1 no ciclo, nível 2 ao concluir).

- **NATIVA**: você mesmo, seguindo `superpowers:executing-plans`.
- **CRÍTICA**: `superpowers:subagent-driven-development`, com estes ajustes do projeto: implementador `model: "sonnet"`; revisor `model: "opus"` (somente leitura); o implementador **não commita** (diga isso no despacho) e o revisor recebe o diff entre dois retratos (`reference.md`, "Diff sem commit"). Críticas que tocam arquivos diferentes podem andar em paralelo; nunca duas no mesmo arquivo.
- **HAIKU**: subagente `model: "haiku"`, uma tarefa por vez, com o brief da tarefa no prompt. Depois, você mesmo roda os testes e o typecheck da tarefa, lê o diff e confere o arquivo inteiro contra o desenho. Em tarefa de mover código, a contagem de testes tem que ser igual à de antes. Falhou uma vez: a tarefa sobe para Sonnet.

Entre tarefas:

- Requisito que nasce da revisão de uma tarefa e vale para a próxima vai escrito no despacho da próxima e no ledger ("Para A6: …").
- Achado "Menor" que protege a tarefa seguinte (contrato, recorte) pode ser corrigido antes de seguir; registre. Os outros "Menores" vão para o ledger como "deferred" e entram em `andamento.md` no fechamento.
- Não confie em relatório de subagente: confira testes e diff você mesmo antes de marcar "complete".
- Ao fim de cada tarefa, registre no ledger a mensagem de commit sugerida (Conventional Commits) e siga.

## 5. Quando parar e perguntar

- Desvio do plano descoberto na execução: pare e pergunte; não improvise.
- Dependência que o plano não nomeia: não adicione.
- Decisão que o plano não cobre e muda comportamento, conflito com `requisitos.md`, subagente que falha duas vezes na mesma tarefa, teste de segurança que falha sem explicação, ⚠️ com comportamento de biblioteca em dúvida: consulte o Opus como sênior (`classes-e-modelos.md`) e registre a decisão em uma linha no ledger; se mudar comportamento de produto, leve ao Luís.
- Prompt ou schema de extração em `packages/ai` mudou: peça ao Luís antes de rodar `pnpm --filter @app/ai eval` (gasta crédito).

## 6. Regras fixas

- Regras inegociáveis do `CLAUDE.md` valem sempre. Itens do "Review Focus" do plano precisam de teste e têm que passar.
- **Sem commit e sem push** até o Luís pedir. Quando ele pedir: um commit por tarefa, juntando as que dividem arquivo, com a mensagem do ledger e as linhas de atribuição do ambiente; antes, `git diff --stat` e `git diff --ignore-cr-at-eol --stat` com o mesmo conjunto (`.claude/rules/biome-escopo.md`).
- Não apague arquivo que você não criou. Biome só nos arquivos tocados.
- Erro de shell no Windows: use Write/Edit e caminhos absolutos; não trave.
- Migration nova: não rode `pnpm db:migrate`; entregue o comando ao Luís.

## 7. Fim da etapa

Siga `reference.md`, seções "Verificação final" e "Fechamento". Resposta final, curta:

1. O que foi feito, tarefa a tarefa, com a classe.
2. Decisões tomadas na sessão e as que você tomou por padrão e o Luís precisa conferir.
3. Pendências que ficaram (com o ID novo em `andamento.md`), separando "bloqueia desenvolvimento" de "auditoria final".
4. Contagem por classe e quantas vezes o Opus foi chamado, e por quê.
5. Propostas do fechamento (regra, skill, hook, `CLAUDE.md` de módulo), sem criar.
6. Comandos para o Luís: `pnpm db:migrate` se houve migration, evals se houver, e onde está o roteiro à mão (é dele, para depois; não bloqueia).
7. A lista de commits sugeridos, na ordem.
