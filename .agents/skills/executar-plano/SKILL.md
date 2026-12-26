---
name: executar-plano
description: Classifica por padrão um plano aprovado por caminho ou ID. Só por pedido do Luís. Executa apenas em modo executar após aprovação da tabela.
---

# Classificar ou executar um plano aprovado

Leia os argumentos no pedido do Luís. No Codex use `$executar-plano` e no Antigravity `/executar-plano`. Prefira Sol no Codex. No Antigravity, use Helium High para execução normal e Neon para coordenar etapas complexas. Aplique `classes-e-modelos.md` por tarefa antes de delegar, inclusive quando o agente herdar a sessão. Diferencie o modelo proposto do confirmado.

Trabalhe em pt-BR. Aceite caminho exato ou ID, inclusive pendência, e os campos `PLANO OU ETAPA` e `MODO`. **Sem modo, use `classificar`.** Só o modo explícito `executar` permite escrever após aprovação da tabela. Resolva o modo pelo argumento isolado ou campo MODO, nunca por uma palavra no nome do plano ou da skill. Se houver conflito de modos, só leia e esclareça. Se faltar a ferramenta de pergunta, use o chat. Preserve alterações de terceiros. Não leia segredos ou arquivos de ambiente. Não faça commit, push, deploy, acesso a produção nem migração no banco de desenvolvimento.

## 1. Identificar e conferir em leitura

- Leia `AGENTS.md`, `CLAUDE.md` da raiz e dos módulos envolvidos, regras por área e os arquivos `classes-e-modelos.md` e `reference.md` desta pasta. Leia o plano e o desenho referenciado em Spec. Localize Superpowers conforme `docs/agentes-ia.md` se necessário.
- Prefira o caminho fornecido. Para ID, confira a linha da etapa ou a fonte vinculada em `docs/planos/pendencias.md` e os planos em `docs/superpowers/plans/`. Para `próxima` ofereça planos aprovados ainda pendentes com pré-requisitos atendidos. Não escolha entre revisões pelo nome mais recente. Sem plano, indique `gerar-plano`. Peça esclarecimento se a identificação ou aprovação for incerta.
- Compare a versão dos requisitos e os RF/CA pertinentes, dependências e contratos atuais com o plano. Identifique qualquer divergência material e pare antes de executar. Em conflito, prevalecem os requisitos. Não leia `docs/requisitos.md` inteiro.
- Confira branch, HEAD, `git status --short --branch --untracked-files=all`, mudanças preparadas e fora do índice. Consulte `.superpowers/sdd/<nome do plano sem .md>/progress.md` se existir. Confira o plano, versão, hashes, arquivos, testes e pareceres registrados antes de aceitar uma conclusão anterior. Não refaça automaticamente tarefas concluídas. Se faltarem evidências, identifique o que falta revalidar.

## 2. Tabela e autorização

Mostre `tarefa | risco | classe | executor | revisor | evidência de conclusão`. Identifique executor efetivo ou proposto e justifique reclassificações pelo maior risco. Inclua linha de revisão conjunta quando houver críticas. Marque Astra no Codex e Gemini Carbon no Antigravity. A escolha padrão de cada cliente já está autorizada. No Antigravity nunca use Opus, nem como alternativa ou subagente. Destaque substituições propostas por tarefa e para a conjunta, com modelo, motivo e escopo. Não presuma capacidade de delegação.

**Modo classificar termina aqui.** Apenas leia e mostre a tabela, divergências e pendências. Nenhum teste, snapshot, branch, criação de arquivo, escrita de registro ou despacho de implementação. Encerre o turno. Para prosseguir, aceite no mesmo chat “Aprovo a tabela, executar” como pedido explícito de execução e aprovação da tabela exibida. Só “aprovo” não inicia execução. Reconfira plano, Git e tabela antes de retomar.

**Modo executar.** Peça aprovação da tabela antes de editar, salvo se ela já foi aprovada com o pedido de execução e continua válida. Uma aprovação geral mantém o revisor padrão da ferramenta. Obtenha autorização específica para cada substituição ou conjunto de linhas identificado, inclusive a conjunta. Aceite pelo chat. Se o contexto mudar, reapresente as linhas afetadas. Não trate aprovação do plano como autorização para executar.

## 3. Execução autorizada

1. Confirme uma branch de trabalho. Reutilize a da retomada ou crie a branch da etapa a partir da base conferida, respeitando a convenção do cliente. Nunca implemente em `main`. Em conflito com trabalho existente, preserve-o e resolva o recorte antes de prosseguir. Confira Docker se houver integração.
2. **Antes da primeira alteração**, use `testes-direcionados` para delimitar a verificação inicial pelo risco, sem antecipar a suíte de fechamento. Em planos antigos ajuste filtros amplos preservando todas as garantias e registre a adaptação. Registre no chat comandos e resultados iniciais da versão encontrada. Diferencie falhas prévias de falhas de ambiente. Registre as duas bases da etapa, depois abra ou atualize o registro local conforme `reference.md`. Não substitua as bases originais em retomadas.
3. Tire as duas bases de cada tarefa. Delegue explicitamente HAIKU e CRÍTICA conforme a tabela. NATIVA fica com o orquestrador. Use `executing-plans` e `subagent-driven-development` conforme a classe. Forneça escopo, arquivos, contratos, dependências, critérios e limites, com os caminhos do brief e das regras do implementador. Se a ferramenta não puder delegar, apresente a limitação e o pedido para uma sessão separada. **Um escritor por vez por conjunto de arquivos e contratos relacionados.** Só paralelize trabalho independente com recorte verificável. Aguarde a revisão de cada crítica antes de iniciar a próxima.
4. Para mudanças funcionais use `test-driven-development`. Registre o teste vermelho pelo motivo esperado, a implementação e o verde. Para movimentação compare casos, asserções e contagem. Para documentação confira conteúdo, links e referências. Use `testes-direcionados`. Ambiente indisponível não demonstra defeito. Separe testes executados, pulados e bloqueados.
5. Confira pessoalmente os diffs e as verificações, incluindo resultados brutos. Compare a árvore atual com a testada conforme `testes-direcionados`. Cite a origem das provas válidas e solicite ou execute apenas as faltantes ou invalidadas. Registre comandos, resultados, hashes, decisões, pendências, revisor efetivo e mensagem sugerida em Conventional Commits. Requisitos de uma tarefa que afetem outra entram também no brief seguinte.
6. Submeta cada CRÍTICA e depois o conjunto ao procedimento `revisao-independente`. Mantenha o índice de revisões pendentes por etapa conforme `reference.md`, para permitir a chamada só com o ID. Parecer ausente ou inconclusivo mantém a revisão pendente. Corrija defeitos e repita verificações e revisões afetadas sobre novos hashes. Não marque concluída uma tarefa com verificação obrigatória bloqueada.
7. Não improvise em desvio material, dependência nova ou alteração de produto. Consulte o sênior nos casos previstos. Alterou prompt/schema de extração, peça autorização antes de `pnpm --filter @app/ai eval`. Entregue `pnpm db:migrate` ao Luís se necessário.

## 4. Fechamento

Siga `reference.md`. Separe **implementado**, **testado automaticamente**, **revisado**, **validado à mão** e **bloqueado**, com evidências de cada situação. Não atribua testes humanos sem registro. Informe classes, desvios, decisões, consultas ao sênior, revisores e substituições autorizadas, riscos, o que falta para o piloto, bloqueios de desenvolvimento, auditoria final, comandos pendentes, roteiro e sugestões de commits. Não declare sucesso se uma verificação exigida foi pulada.
