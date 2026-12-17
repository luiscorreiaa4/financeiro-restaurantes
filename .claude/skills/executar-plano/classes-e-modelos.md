# Classificação e revisão

Aplique o **maior risco** da tarefa inteira. Em dúvida, suba a classe. Reavalie quando mudar o escopo. O nome do modelo não define a classe.

| Classe | Critério | Responsável |
|---|---|---|
| HAIKU | Transformação exata, sem decisão, nomes e resultado fixados e erro detectável por comparação, teste ou tipos | Delegação mecânica com brief fechado |
| NATIVA | Mudança delimitada que exige julgamento, sem risco crítico | Orquestrador |
| CRÍTICA | Dinheiro, dados de cliente, autenticação, sessão, autorização, RLS, GRANT, integridade ou contrato compartilhado de que outras tarefas dependem | Implementador delegado e revisor independente |

Classifique migrations, mocks de permissão, caches, filas, fixtures e testes pelo que podem comprometer. Uma API falsa que replica permissões e um teste que comprova isolamento ou dinheiro são CRÍTICOS. Inclua a matriz de papéis e negativas no brief. Um movimento puramente mecânico não reduz o risco de quebrar um contrato sensível. O executor leve devolve dúvidas sem decidir. Se falhar, promova e reapresente a mudança. O orquestrador confere o arquivo e as evidências.

## Papéis da sessão

No Claude Code use Haiku para levantamentos e transformação exata, Sonnet para conferir e executar, Opus para desenhar, revisar ou aconselhar. Delegue HAIKU a Haiku e CRÍTICA a Sonnet. Para cada revisão use `revisor` em Opus com o pedido delimitado e sem histórico. Se não puder garantir esse isolamento, use chat novo com `/revisao-independente`.

Consulte o sênior só em dúvida técnica difícil, dependência ⚠️, falha de segurança sem explicação, duas falhas do agente, conflito com requisitos ou decisão não prevista que altere comportamento. Forneça a pergunta, o trecho mínimo e o erro sanitizado. Registre a decisão e o motivo. Leve ao Luís decisões de produto. Uma consulta não conta como revisão.

## Revisões obrigatórias

O padrão é **Opus independente em cada CRÍTICA e na revisão conjunta**. Cada revisão tem contexto novo, sem histórico do autor. O revisor nunca implementa a própria correção. Não troque Opus com base em custo, disponibilidade, aprovação genérica ou aprovação anterior de outro escopo.

Use o modelo efetivamente disponível. Se Opus estiver indisponível e não houver substituição expressa, gere o pedido descrito em `reference.md` para um chat separado com Opus. Aguarde o parecer antes de avançar nas dependências ou na próxima crítica. Se faltar delegação, proponha o equivalente em outro chat, sem simular segunda opinião. Um parecer de modelo diferente do autorizado é apenas consultivo.

Faça a conjunta se houve CRÍTICA, usando as bases originais da etapa, os caminhos de todas as críticas, os contratos e pontos de integração relevantes de outras classes. Sem críticas, mantenha as verificações de fechamento. Para aprovar, cada dimensão aplicável precisa estar aprovada na versão efetiva. Uma correção posterior invalida os pareceres afetados.
