---
name: gerar-plano
description: Planeja uma etapa ou pendência pelo ID ou fonte. Só por pedido do Luís. Aguarda aprovação antes de gravar o desenho, o plano e os links.
---

# Planejar uma etapa ou pendência

Leia os argumentos no pedido do Luís. No Codex use `$gerar-plano` e no Antigravity `/gerar-plano`. Prefira Astra, Sol e Luna para desenho, conferência e buscas no Codex. No Antigravity prefira Carbon para o desenho, Neon para a conferência e Helium para buscas (Low) e exploração (Medium). Os níveis `pro` e `flash` não confirmam modelos específicos.

Trabalhe em pt-BR. Só planeje. Não faça alterações de código, branch, commit, push, deploy, migração ou acesso a produção. Nunca abra, copie ou exponha segredos e arquivos de ambiente. Até a aprovação expressa do desenho e do plano, mantenha tudo no chat ou artefato de plano da ferramenta, sem gravar no checkout. Isso vale também ao usar Superpowers.

## Localizar o trabalho

1. Leia `AGENTS.md` e `CLAUDE.md` da raiz, os guias dos módulos envolvidos e as regras por área. Leia `.agents/skills/executar-plano/classes-e-modelos.md` antes de classificar. Use o nome de skill exibido pelo cliente, com ou sem o prefixo `superpowers:`. Se faltar uma, consulte `docs/agentes-ia.md` para localizar a instalação.
2. Aceite o campo ETAPA OU PENDÊNCIA ou texto livre com ID e origem. Resolva o ID, a origem indicada e o estado atual. Para E e F use a seção e a tabela de `docs/planos/canal-whatsapp.md` e `docs/planos/painel.md` respectivamente. Para pendência, siga o link de `docs/planos/pendencias.md` até a fonte. Confira heranças em `docs/planos/andamento.md`. Diferencie um ID de etapa de um ID como `F10-1`. Não reabra item encerrado sem solicitação.
3. Para `próxima` ou sem ID, ofereça as primeiras candidatas “A fazer” com dependências resolvidas. Exclua etapas adiadas, bloqueadas, só listadas e v1.1. Confirme a escolha. Havendo mais de uma fonte ou revisão plausível, pergunte qual usar. Localize planos e desenhos da família. Se o item já foi planejado, confirme se é revisão ou novo desenho.
4. Registre versão de `docs/requisitos.md`, origem e recorte. Busque títulos `### RFnn` e leia só os RF, regras, CA, RNF e DD pertinentes. Cite os IDs sem copiar as regras. Em conflito, pare, mostre os trechos e indique a precedência dos requisitos. Uma mudança de regra aprovada entra como primeira tarefa futura em `docs/decisoes.md` e `docs/requisitos.md`, com incremento de versão.

## Levantar e conferir

Delegue em paralelo as buscas independentes, só leitura, com escopos delimitados. Use `buscador-requisitos` para regras e `explorer` no Codex ou `explorador` no Antigravity para código. Solicite caminhos, linhas e evidências. Confira pessoalmente o ponto decisivo. Use `brainstorming` ou, a pedido, `grilling`. Separe o atual comprovado, o esperado e o que falta medir. Se não houver evidência, explique como obtê-la. Escolha só as verificações pertinentes.

| Risco | Evidência solicitada |
|---|---|
| Bug | Reprodução mínima ou caracterização, resultado atual e resultado esperado |
| Desempenho | Cenário, volume e dados sintéticos, ambiente, métrica, comparação antes/depois no mesmo cenário |
| Financeiro | Valor esperado em centavos e origem independente da rotina testada |
| Autorização | Papel e unidade, caso permitido e negativa cruzada com duas empresas fictícias |

Confira pontos ⚠️ nos tipos instalados ou documentação oficial com `conferente` e registre fonte, incerteza e alternativa. Descreva o desenho com escopo, contratos, dependências e riscos. **Antes da aprovação**, peça a um novo `conferente` uma avaliação de viabilidade. Envie apenas o desenho em texto, em contexto novo sem histórico ou conclusões da discussão. Peça as dúvidas que impedem construir, com os trechos correspondentes. Sem delegação independente, informe o limite, entregue no chat o texto para outra sessão e aguarde o retorno. Não registre uma leitura que não ocorreu.

Resolva dúvidas pela base. Registre escolhas técnicas reversíveis e os motivos. Traga ao Luís apenas ambiguidades reais e decisões de produto, risco ou escopo, incluindo os itens 🧭 relevantes. Use perguntas com opções e recomendação primeiro ou o chat se a ferramenta faltar.

## Elaborar com `writing-plans`

- Cabeçalho com Goal, Architecture, Tech Stack, Spec (caminho exato), origem, versão de requisitos e escopo excluído. Em Global Constraints cite as fontes. Em Review Focus associe cenários de falha às tarefas e testes responsáveis.
- Use `### Task N: <título> — <CLASSE>`. Para subtarefas como `Task A1`, extraia os briefs à mão. Cada tarefa contém **RF/CA ou pendência → risco → comportamento esperado → teste ou verificação → comando → evidência de conclusão**. Especifique dependências, arquivos Create/Modify/Test, Interfaces (Consumes/Produces), assinaturas, casos e asserções, saída esperada e sugestão de commit. Identifique o maior risco, classe e papel executor, inclusive em testes e simulações.
- Conte HAIKU, NATIVA e CRÍTICA. Planeje revisão independente de cada CRÍTICA e uma conjunta das críticas e integrações. A execução usa o revisor padrão do cliente em que ocorrer, Astra no Codex e Gemini Carbon no Antigravity. Nunca use Opus no Antigravity. Só uma troca do padrão requer autorização específica.
- Aplique `testes-direcionados` ao plano. Por comportamento indique casos, controles de segurança e comandos filtrados conhecidos. Separe reprodução, correção e conclusão da tarefa. Reserve comandos globais aos gatilhos na versão consolidada ou no fechamento da etapa.
- Para migrations, use `tabela-nova.md` e deixe `pnpm db:migrate` para o Luís. Evals pagos exigem autorização. Inclua verificações iniciais e finais, dependências da revisão conjunta e fechamento com roteiro `docs/planos/<id>-roteiro.md`, incluindo celular quando aplicável. A validação humana fica para o fim do desenvolvimento.
- Confira cobertura do desenho, nomes, dependências, riscos, desvios e itens não verificados. Apresente desenho e plano juntos e aguarde aprovação expressa de ambos.

## Entrega após aprovação

Quando a ferramenta permitir escrita, grave **somente** `docs/superpowers/specs/AAAA-MM-DD-<id>-<assunto>-design.md`, `docs/superpowers/plans/AAAA-MM-DD-<id>-<assunto>.md` e os links na linha correspondente da tabela de origem, sem mudar o status. Se não houver linha própria, mantenha a referência à fonte no plano. Verifique os links e informe os caminhos concretos e o comando de classificação em chat novo, `$executar-plano <caminho> classificar` no Codex ou `/executar-plano <caminho> classificar` no Antigravity. Encerre sem implementar.
