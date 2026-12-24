# Evidências e fechamento

## Registro e retratos

Somente em modo executar e após aprovação, use `.superpowers/sdd/<nome do plano sem .md>/` na raiz do mesmo checkout. Mantenha `progress.md` com plano e desenho exatos, versão dos requisitos, branch, HEAD, estado prévio, bases da etapa, testes iniciais, tabela aprovada, autorizações específicas e dependências. Por tarefa registre estado, arquivos e contratos, pares de hashes, comandos/resultados, caminhos dos diffs, brief, relatório, parecer, revisor efetivo, pendências e sugestão de commit. Nunca grave segredos.

Antes da etapa e antes de cada tarefa, sem outro escritor no recorte, guarde os dois hashes retornados separadamente. Execute a partir da raiz.

```text
node scripts/agentes/snapshot.mjs
node scripts/agentes/snapshot.mjs index
```

O primeiro representa a pasta com arquivos novos não ignorados. O segundo representa o índice preparado para commit. Compare com o estado prévio e `git status --short --untracked-files=all`. Preserve edições anteriores, inclusive no mesmo arquivo. Se não for possível separar a autoria, pare e delimite os trechos antes de alterar. Os retratos usam índice temporário, excluem arquivos de ambiente e a pasta de revisão. Não use `HEAD~1` nem ferramentas que exijam commits.

Depois da tarefa, substitua os marcadores e registre os dois hashes de saída como versões revisadas. A pasta deve existir. Use caminhos relativos à raiz, incluindo os dois lados de renomeações, remoções e arquivos novos.

```text
node scripts/agentes/snapshot.mjs diff <base-pasta> .superpowers/sdd/<plano>/<id>-r1.diff <caminhos...>
node scripts/agentes/snapshot.mjs diff-index <base-indice> .superpowers/sdd/<plano>/<id>-r1-index.diff <caminhos...>
```

Confira a lista completa de mudanças entre as bases e os hashes de saída para não esquecer arquivos. Identifique separadamente alterações concorrentes. Recorte os caminhos da tarefa para a revisão. Na conjunta, parta das bases da etapa, inclua as críticas e integrações, e use `final-r1`. Use nomes novos a cada rodada. Não sobrescreva evidências. Se o script ou Git falhar, proponha outro meio que prove os dois estados e a inclusão de arquivos novos. Não use um diff vazio como prova suficiente.

## Briefs e pedidos separados

Use `task-brief` do Superpowers para `### Task N` ou extraia à mão, inclusive `Task A1`. Grave `task-<id>-brief.md` com as restrições globais e `implementer-rules.md` com limites, TDD, critérios e filtros de `testes-direcionados` para o risco da tarefa, evidências válidas anteriores e provas pendentes, registro de vermelho/verde e conclusão quando aplicável, Biome só nos arquivos tocados e suportados, nenhum segredo, dependência nova, commit, push, deploy ou migração. Passe as notas relevantes do registro e o recorte exclusivo ao escritor. Para premissas ⚠️ confira a API instalada e os tipos, além da faixa de versão.

O orquestrador salva a resposta do implementador em `<id>-r1-relatorio.md`. Mantenha os resultados dos testes separados do pedido. Para cada revisão gere `revisao-independente-<id ou final>-r1.md`. Use a estrutura abaixo preenchida, sem conclusões do autor ou de outro revisor.

```text
TIPO = por tarefa ou conjunta
ESCOPO = IDs, caminhos, restrições, integrações e dependências
REVISOR = cliente, modelo padrão desse cliente e eventual exceção aprovada para este escopo
PLANO E DESENHO = caminhos exatos, origem, versão, RF/CA
BRIEFS = caminhos e restrições globais
PASTA = hash inicial → hash revisado, caminho do diff
ÍNDICE = hash inicial → hash revisado, caminho do diff
COBERTURA = novos, removidos, renomeados e alterações anteriores excluídas
SEGUNDA LEITURA = caminhos dos relatórios e resultados, abrir só após avaliação própria
```

### Revisão pelo ID da etapa

1. Confira os arquivos e hashes. Antes de despachar, registre o pedido em `.superpowers/sdd/pendentes/<ID>.md`. Use o ID exato em maiúsculas, por exemplo `F11.md` ou `F11A.md`. Crie a pasta se necessário. Um único orquestrador atualiza esse índice. Preserve as linhas das outras tarefas e planos.
2. Cada linha contém apenas `plano | branch | tarefa ou final | rodada | caminho relativo à raiz do pedido`. Mantenha só pedidos pendentes, sem relatórios, conclusões ou comentários. Ao substituir uma rodada, retire a anterior do índice e preserve o arquivo original.
3. Entregue ao revisor apenas o pedido e a skill. Se precisar de outro chat, forneça o comando com o ID real, por exemplo `/revisao-independente F11` no Claude Code ou Antigravity e `$revisao-independente F11` no Codex. Havendo várias pendências, inclua a tarefa ou `final`. O caminho exato do pedido também funciona. O revisor não escreve no índice.
4. Receba o parecer no chat de execução. Verifique tipo, hashes, modelo efetivo, exceções e veredictos. Se o recorte mudou durante a espera, invalide o pedido e gere nova rodada. Registre o resultado no progresso. Remova a linha após receber um parecer conclusivo e válido. Se houver correções, abra novo pedido depois dos testes. Um parecer inconclusivo mantém a pendência.

## Interrupções

Registre o que foi feito, a causa da interrupção e o próximo passo. Retome o mesmo escritor se possível ou envie o brief e as evidências a outro, sem concorrência. Para um revisor use contexto limpo. Se faltar a capacidade de revisar, aguarde parecer em outra sessão. Não substitua revisão por autoavaliação.

## Verificação final

Use `verification-before-completion` e nível 3 de `testes-direcionados` no fechamento de etapa. Confira a cobertura acumulada da etapa e complete as provas obrigatórias ainda sem evidência válida na árvore final. Em pendência isolada use o nível pertinente. Registre bloqueios. Compare com os testes iniciais. Confira “Pronto quando” item por item e repita as verificações afetadas por correções, sem enfraquecer as asserções.

## Fechamento

1. Só marque a etapa Feita após cumprir os critérios de desenvolvimento, verificações exigidas e revisões aplicáveis. Atualize data, observação, caminhos e tabela de origem. Para pendência isolada atualize a fonte e o índice sem encerrar a etapa inteira.
2. Registre em `docs/planos/andamento.md` as conclusões e pendências técnicas com ID. Ajuste os links de `docs/planos/pendencias.md`. Separe bloqueios do desenvolvimento, itens do piloto e auditoria final.
3. Entregue `docs/planos/<id>-roteiro.md` com passos, comandos, URLs ou mensagens, contas sintéticas, permissões esperadas e cenário no celular se aplicável. Auditoria e teste humano ficam para depois. Indique validação manual pendente sem bloquear etapa ou PR.
4. Proponha melhorias recorrentes de regras, skills, agentes, hooks e guias de módulo, incluindo espelhos. Não as crie durante o fechamento. Mantenha o estado da etapa fora de `AGENTS.md`.
5. Entregue o resumo da skill e a lista ordenada de commits sugeridos. Não faça commit.
