# Classificação e revisão

Aplique o **maior risco** da tarefa inteira. Em dúvida, suba a classe. Reavalie quando mudar o escopo. O nome do modelo não define a classe.

| Classe | Critério | Responsável |
|---|---|---|
| HAIKU | Transformação exata, sem decisão, nomes e resultado fixados e erro detectável por comparação, teste ou tipos | Delegação mecânica com brief fechado |
| NATIVA | Mudança delimitada que exige julgamento, sem risco crítico | Orquestrador |
| CRÍTICA | Dinheiro, dados de cliente, autenticação, sessão, autorização, RLS, GRANT, integridade ou contrato compartilhado de que outras tarefas dependem | Implementador delegado e revisor independente |

Classifique migrations, mocks de permissão, caches, filas, fixtures e testes pelo que podem comprometer. Uma API falsa que replica permissões e um teste que comprova isolamento ou dinheiro são CRÍTICOS. Inclua a matriz de papéis e negativas no brief. Um movimento puramente mecânico não reduz o risco de quebrar um contrato sensível. O executor leve devolve dúvidas sem decidir. Se falhar, promova e reapresente a mudança. O orquestrador confere o arquivo e as evidências.

## Papéis da sessão

| Trabalho | Codex | Antigravity |
|---|---|---|
| Desenho e conferência | Astra e Sol | Carbon e Neon |
| Busca rápida e execução de testes | Luna | Helium Low |
| Exploração do código | Luna | Helium Medium |
| HAIKU | Luna para busca ou transformação exata sem edição de código. Para editar código delegue a `implementador` em Sol | Helium Medium |
| NATIVA | Sol | Helium High por padrão. Helium XHigh ou Neon para investigação ou implementação difícil sem risco crítico |
| Coordenação de etapa complexa | Sol | Neon |
| CRÍTICA | `implementador` em Sol ou `implementador-senior` em Astra conforme a complexidade | Neon ou Carbon conforme a complexidade |
| Revisão por tarefa e conjunta | Astra em contexto novo | Gemini Carbon em contexto novo |

No Codex, `implementador-leve` usa Luna e `revisor` usa Astra. No Antigravity, use Gemini em todas as fases, inclusive consultas e alternativas. **Nunca use Opus no Antigravity.** Prefira Carbon para a consulta sênior. Se Helium estiver indisponível, Hydrogen é alternativa para buscas, exploração, execução de testes e HAIKU. Use Neon para NATIVA nesse caso. A classificação continua pelo maior risco, inclusive ao escrever testes.

No Antigravity, NATIVA fica com o orquestrador da sessão. `implementador` e `revisor` herdam o modelo. Para uma CRÍTICA em sessão Helium, prepare o repasse a uma sessão Neon ou Carbon antes de delegar. Para revisar, use Carbon confirmado em contexto novo. Se a sessão atual não permitir isso, peça a revisão em outro chat Carbon. Os níveis `flash` e `pro` não comprovam um modelo nominal. Se não puder confirmar Gemini para um papel, use um chat Gemini explícito. Registre a limitação.

Consulte o sênior só em dúvida técnica difícil, dependência ⚠️, falha de segurança sem explicação, duas falhas do agente, conflito com requisitos ou decisão não prevista que altere comportamento. Forneça a pergunta, o trecho mínimo e o erro sanitizado. Registre a decisão e o motivo. Leve ao Luís decisões de produto. Uma consulta não conta como revisão.

## Revisões obrigatórias

O revisor padrão é **Astra no Codex e Gemini Carbon no Antigravity**, tanto por CRÍTICA quanto na conjunta. A aprovação da tabela basta para o padrão. O cliente que executa define os papéis mesmo que o plano tenha sido elaborado em outro. Cada revisão exige contexto novo sem histórico do autor. O revisor nunca implementa a própria correção.

Sem o modelo padrão ou sem delegação independente, prepare o pedido de `reference.md` para outro chat no mesmo ecossistema. Aguarde antes de avançar nas dependências ou na próxima crítica. Apenas mudanças expressamente autorizadas para o escopo valem como exceções. No Antigravity qualquer exceção continua restrita a Gemini. Nunca simule segunda opinião.

Faça a conjunta se houve CRÍTICA, usando as bases originais da etapa, os caminhos de todas as críticas, os contratos e pontos de integração relevantes de outras classes. Sem críticas, mantenha as verificações de fechamento. Para aprovar, cada dimensão aplicável precisa estar aprovada na versão efetiva. Uma correção posterior invalida os pareceres afetados.
