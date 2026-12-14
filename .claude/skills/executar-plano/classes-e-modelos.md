# Classes de tarefa e política de modelos

Fonte única para `/gerar-plano` (que sugere a classe) e `/executar-plano` (que confirma e executa). Em dúvida entre duas classes, suba.

## Classes

| Classe | Quem faz | Quando |
|---|---|---|
| **HAIKU** | subagente `model: "haiku"`, uma tarefa por vez, com o brief no prompt | Só quando **todas** valem: a tarefa é mecânica (documento com texto exato, mover código sem mudar comportamento, implementar interface já definida, rotas de API falsa, tabelas de progresso, varredura); o plano fixa nomes, assinaturas e comportamento; o erro apareceria num teste ou no typecheck. |
| **NATIVA** | o orquestrador (Sonnet), sem subagente | Tamanho médio, sem risco de segurança: lógica pura no core, telas e formulários, migration sem RLS nova, specs E2E, verificação final. |
| **CRÍTICA** | `superpowers:subagent-driven-development`: implementador Sonnet e revisor Opus por tarefa, antes da próxima | Tudo que toca autenticação, sessão, permissões, RLS ou políticas de banco, dinheiro, dado de cliente, ou interface consumida por várias tarefas seguintes. |

### Regras do HAIKU

- Haiku não decide nada: se faltar uma escolha, para e devolve a dúvida.
- Falhou uma vez: a tarefa sobe para Sonnet. Não repita no Haiku.
- Tarefa que repete regra de permissão (API falsa, fixtures, personas) leva no despacho a lista do que cada papel vê e não vê. Sem isso, o Haiku erra a regra (aconteceu na F3a: cinco desvios na API falsa).
- Mesmo quando entrega, o orquestrador lê o arquivo inteiro e confere contra o desenho.

## Revisor da tarefa CRÍTICA

**Todo revisor de tarefa crítica é Opus** (decisão do Luís em 14/12/2026): subagente `model: "opus"`, somente leitura, que recebe só o diff da tarefa, o brief, o relatório do implementador e as restrições globais. O implementador continua Sonnet. O revisor confere os dois veredictos (conformidade com o brief e qualidade) e, em RLS, `GRANT`/`REVOKE`, `withTenant`, login, sessão, convite, recuperação de senha e guarda de dado sensível, procura falha de segurança.

Motivo: na F13a os revisores Sonnet aprovaram tudo e a revisão final em Opus achou um Critical (sessão e senha que sobreviviam à troca de e-mail). O Opus lê só um diff curto, então o custo por tarefa é pequeno perto de vazar dado entre empresas.

Tarefa NATIVA e HAIKU não têm revisor por tarefa; entram na revisão final.

## Opus como sênior (consulta rara)

Não use Opus para escrever código, revisar tarefa simples nem acompanhar o trabalho. Consulte só quando:

1. houver dúvida técnica real sobre biblioteca ou serviço marcado ⚠️ no plano;
2. um teste de segurança falhar de um jeito que você não entende;
3. um subagente falhar duas vezes na mesma tarefa;
4. o plano conflitar com `docs/requisitos.md`;
5. surgir decisão que o plano não cobre e que muda comportamento.

Como: subagente `model: "opus"`, somente leitura, com a pergunta exata, o trecho de código ou o erro e no máximo 200 palavras de contexto. Peça uma decisão com o motivo, não código. Registre em uma linha no ledger. Se a decisão mudar comportamento de produto, leve ao Luís.

## Revisão final (uma só, obrigatória se houve CRÍTICA)

Um subagente `model: "opus"`, somente leitura, sobre o diff de **todas** as tarefas críticas juntas (a visão do conjunto: o que uma tarefa expõe e outra consome) (de `snap.sh diff` do retrato inicial da etapa até agora, limitado aos caminhos das críticas). Procura:

- enumeração de usuário; oráculo de senha ou de código;
- sessão ou permissão que sobrevive a revogação, troca de e-mail ou troca de papel;
- vazamento entre empresas; RLS ou `GRANT` faltando ou largo demais;
- segredo ou dado pessoal (CPF, salário, texto de mensagem) em log ou auditoria;
- dinheiro fora de centavos inteiros; IA fazendo conta.

Corrija o que ele achar com Sonnet (implementador e revisor como uma tarefa crítica). Sem tarefa crítica, não chame o Opus.

## Outros papéis

- Varredura e recon: `Explore` (Haiku). Regras: `buscador-requisitos` (Haiku).
- Rodar testes e reportar: `verificador` (Haiku) ou você mesmo.
- Em todo despacho de subagente, diga o `model` explicitamente; sem ele o subagente herda o modelo da sessão.
