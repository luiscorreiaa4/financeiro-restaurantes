# Apoio da execução

## Diff sem commit

Não há commit por tarefa, então o diff de cada tarefa sai de dois retratos da árvore de trabalho, sem tocar no índice real:

1. No início da etapa, copie `scripts/snap.sh` (desta pasta) para a pasta do ledger, `.superpowers/sdd/<plano>/snap.sh`, se ainda não existir.
2. Antes de despachar a tarefa: `bash .superpowers/sdd/<plano>/snap.sh` imprime o hash da árvore. Anote no ledger como `base <tarefa>`.
3. Depois: `bash .superpowers/sdd/<plano>/snap.sh diff <base> .superpowers/sdd/<plano>/<tarefa>.diff` grava o diff e imprime o hash novo.
4. O revisor recebe o caminho do `.diff` (limite aos caminhos da tarefa se outra tarefa andou em paralelo).

Não use `scripts/review-package` do subagent-driven-development com esses hashes: ele espera commits. Não use `HEAD~1`.

Guarde também o retrato inicial da etapa (`base etapa`) para a revisão final.

## Briefs

O `scripts/task-brief` do subagent-driven-development só acha títulos `### Task N`. Se o plano usar outro formato (`### Tarefa A1:`), extraia cada tarefa para `.superpowers/sdd/<plano>/task-<id>-brief.md`, com as Global Constraints coladas no fim. Regras que valem para todo implementador vão num arquivo `implementer-rules.md` na mesma pasta; o despacho só aponta para ele e para o brief, mais as notas "Para <tarefa>" do ledger.

`implementer-rules.md` mínimo: não commitar; não ler `.env`; TDD; verificação pela skill `testes-direcionados` (nível 2 ao concluir); Biome só nos arquivos tocados; não adicionar dependência; parar e perguntar em desvio.

## Dependência ou biblioteca ⚠️

Confira a API instalada (`node_modules/<pacote>/package.json` e `dist/*.d.ts`, mais a documentação que vem no pacote), não só a faixa de versão aceita. Na F3a a versão instalada tinha outra API.

## Limite de uso

Se um subagente parar por limite de uso ("You've hit your … limit"), anote no ledger e, quando o limite renovar, retome o **mesmo** agente com SendMessage ("continue de onde parou, não repita o que já leu"). Não abra agente novo para a mesma tarefa. Se o Luís pedir para concluir antes, faça você a parte que faltou e diga no resumo que saiu sem revisor independente.

## Verificação final (`superpowers:verification-before-completion`)

Nível 3 da skill `testes-direcionados`: `pnpm typecheck && pnpm lint && pnpm test`, mais `pnpm test:int` se tocou banco e o E2E com `CI=true` se mudou o painel. Rode de novo se uma correção entrar depois. Se algo falhar, ache a causa real e diga qual era; não enfraqueça teste. Confira o "Pronto quando" da etapa, item por item.

## Fechamento

1. Tabela de progresso do plano de origem (`canal-whatsapp.md` ou `painel.md`): etapa "Feita (DD/MM/AAAA)", observação curta e caminhos do desenho e do plano; "Atualizado em" no topo. Pode ir para Haiku com o texto exato.
2. `docs/planos/andamento.md`: baixar com `[x]` e data o que a etapa fechou; abrir pendências novas com ID `<etapa>-n` (inclui os "Menores deferred" do ledger). Em `docs/planos/pendencias.md`, tirar as linhas fechadas e acrescentar as novas (só links).
3. Não registre estado de etapa no `CLAUDE.md` da raiz nem no do módulo: a situação mora em `andamento.md` e nas tabelas de progresso. Atualize o `CLAUDE.md` só se nasceu uma regra ou armadilha que vale em toda sessão.
4. Roteiro à mão em `docs/planos/<etapa>-roteiro.md`: comando, URL ou mensagem, contas do seed e o que cada papel deve e não deve ver. É do Luís, para depois; não bloqueia a etapa.
5. Revisão do contexto do Claude: o que repetiu ou deu errado e vale virar regra (`.claude/rules`), skill, hook, `CLAUDE.md` de módulo ou subagente. Critério: erro repetido duas vezes vira regra ou `CLAUDE.md`; procedimento colado pela terceira vez vira skill; o que precisa acontecer sempre vira hook. **Propor e esperar aprovação; não criar.**
6. Lista de commits sugeridos, na ordem, a partir do ledger. Não commitar.
