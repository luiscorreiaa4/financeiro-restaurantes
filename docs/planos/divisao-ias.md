# Divisão de trabalho entre Codex, Claude Code e Antigravity

Guia para o Luís a partir da F10 concluída. A sequência e os responsáveis são recomendações. Consulte as tabelas do [painel](painel.md) e do [canal](canal-whatsapp.md) para o estado atual, o [índice de pendências](pendencias.md) para localizar cada item e o [guia das IAs](../agentes-ia.md#modelos) para escolher os modelos. As decisões de produto continuam com os sócios.

## 1. Em que ordem trabalhar

Para executar F9 e F11 em paralelo, siga a seção 3. A ordem abaixo é de integração. Antecipe cada correção da seção 2 quando a etapa tocar o mesmo código.

| Ordem | Entrega | Quem lidera | O que coordenar |
|---|---|---|---|
| 1 | F9 · Assinatura, teste, planos, cobrança e encerramento | Codex | Unificar a regra de somente leitura no painel, canal, importações e automações. Usar P03 provisória. Antigravity assume a tela quando o contrato estiver definido. |
| 2 | E13a · Recorrências, divisão proposta do RF33 | Codex | Reaproveitar a detecção de ausências da DRE. Implementar regras fixas e variáveis, agendamento sem duplicidade e tratamento do lançamento manual. Antigravity cuida do cadastro e das sugestões. |
| 3 | F11 · PDF mensal e perguntas no painel | Claude Code | Desenvolver em paralelo com a F9. Integrar a DRE da F12 com as recorrências e reutilizar as consultas da E12. Conferir permissões, valores calculados pelo banco e equivalência entre PDF e tela. Antigravity cuida da interface. |
| 4 | E13b · Resumo semanal e alertas, divisão proposta do RF34 | Claude Code | Reaproveitar permissões, integrar recorrências, consentimento, limites e preferências. Testar em modo de desenvolvimento até a E10. Antigravity cuida das preferências. |
| 5 | Pendências técnicas restantes | Codex, Claude Code e Antigravity por área | Codex assume dados e segurança. Claude Code assume canal, IA e regras. Antigravity assume interface, erros e testes de navegador. Conferir itens antigos com o [andamento](andamento.md) antes de reabri-los. |
| 6 | F0-1 · Marca e acabamento do painel | Antigravity | Aplicar a identidade aprovada pelos sócios ao painel, PWA, ícones e telas internas. |
| 7 | Refatorações e documentação | Codex e Claude Code | Codex consolida contratos e remove duplicações. Claude Code reconcilia requisitos, arquitetura, planos e pendências, inclusive as anotações de XML da E14a. |
| 8 | Auditorias finais e roteiros manuais | As três IAs e Luís | Codex verifica segurança, qualidade e desempenho. Claude Code confere regras, cálculos e IA. Antigravity audita design, usabilidade e acessibilidade. Luís executa os [roteiros](pendencias.md#antes-de-testar-roteiros-à-mão-luís) ao fim do desenvolvimento. |
| 9 | E10 · Canal real e operação | Claude Code e Codex | Claude Code integra envio, mídia, modelos e estados da Meta. Codex prepara S3, retenção, filas, métricas e recuperação. Luís e Matheus resolvem P15. Validar pelo celular em homologação quando disponível. |
| 10 | F8a · Preparação para produção e CI | Codex e Antigravity | Codex integra e-mail real, proteção contra abuso, cache, cabeçalhos e observabilidade. Antigravity verifica desempenho e acessibilidade no CI. Integrar o envio mensal do PDF com Claude Code. |
| 11 | Implantação e piloto | Codex e Luís | Planejar a implantação separadamente, conforme DD-47. Conferir restauração, E2E, domínio, cookies e WhatsApp real em homologação. Luís autoriza a publicação. Matheus coordena os restaurantes. |

A E13 está aberta. E13a e E13b são uma proposta de divisão para o planejamento. A F13a e a F13b, de contador e importações no painel, já foram entregues. A DD-53 inclui F11 e E13 no MVP. [Decisões do projeto](../decisoes.md).

## 2. O que priorizar entre as pendências

Ordem sugerida pelo risco de exposição de dados, alteração de valores e perda de integridade. A coluna de apoio indica uma segunda leitura opcional ou uma tarefa complementar. Cada tarefa crítica mantém a revisão obrigatória do cliente executor.

| Prioridade | IDs e resultado esperado | IA responsável | Apoio e decisão |
|---|---|---|---|
| 1 | E14b-10 · Impedir que um remapeamento volte a mostrar salários a quem perdeu acesso à folha. | Codex | Luís define a política. Claude Code confere a regra e Antigravity reproduz o fluxo pela tela. |
| 2 | E14b-8 · Detectar separador decimal incompatível antes de gravar um valor arredondado indevidamente. | Codex | Antigravity trata a prévia e o erro. Claude Code confere a interpretação da planilha. |
| 3 | E14c-6 · Evitar que desfazer um lote deixe outro extrato conciliado com lançamento na lixeira. | Codex | Claude Code confere desfazer e restaurar entre lotes. |
| 4 | F4-1 e F12-4 · Tratar a dedução indireta de salários ou receita da empresa por perfis restritos, inclusive no futuro PDF. | Codex | Luís e Matheus definem a visibilidade. Claude Code confere relatórios e Antigravity aplica a apresentação aprovada. |
| 5 | F10b-4 · Definir o acesso do suporte quando o dono que autorizou perde privilégios ou fica com sessão restrita. | Codex | Luís decide quando revogar. Claude Code confere a trilha e os casos de autorização. |
| 6 | F10c-2 · Limitar tentativas de indicação com o mesmo comprovante de cadastro, junto da proteção contra sondagem de contatos. | Codex | Antigravity testa os estados de erro. Integrar com F1b-7 e F8a antes de ir ao ar. |
| Na F9 | E14b-7 · Ao vencer o teste, guardar as mensagens recebidas sem gerar lançamentos. Testar a reativação da conta. | Codex | Claude Code verifica a entrada por WhatsApp. O índice aponta F11, mas o RF37 pertence à F9. Só a F9 corrige o índice em A1 e dá baixa em E1 com evidência. |

Para as correções acima executadas no Codex, a revisão independente é de Astra em contexto novo. No Claude Code é de Opus e no Antigravity é de Gemini Carbon. Revise cada CRÍTICA e faça a revisão conjunta se houver críticas. As auditorias gerais e o teste manual ficam para o fim, sem bloquear etapas ou PRs.

## 3. Como aproveitar as três simultaneamente

Quando os planos estiverem na `main`, partir do mesmo commit em duas branches, cada uma com seu próprio worktree. Conferir `git worktree list` e `git status -sb` antes de editar. Instalar as dependências em cada pasta sem copiar credenciais. Manter testes de banco em Testcontainers e alternar os E2E que usam as portas 3100 e 4010.

| Chat | Modelo inicial | Pedido para colar |
|---|---|---|
| Codex · F9 | Sol | `$executar-plano F9` — Classifique o [plano de assinatura](../superpowers/plans/2026-12-21-f9-assinatura.md). Reserve DD-55 e requisitos 1.33. A F9 assume E14b-7 e integra as migrations primeiro. Preserve leituras autorizadas da F11. Aguarde aprovação da tabela. |
| Claude Code · F11 | Opus | `/executar-plano docs/superpowers/plans/2026-12-21-f11-pdf-perguntas.md` — Classifique o [plano do servidor e contratos](../superpowers/plans/2026-12-21-f11-pdf-perguntas.md). Reserve DD-56 e requisitos 1.34. Coordene as migrations com a F9. Aguarde aprovação da tabela. |
| Antigravity · painel | Gemini Neon | Consulte o [mapeamento](mapeamento-painel.md) como proposta. Aguarde o repasse da F9 antes de D1 e os contratos e APIs falsas antes do [plano de interface da F11](../superpowers/plans/2026-12-21-f11-interface-antigravity.md). Classifique o recorte recebido e aguarde aprovação. |

Em chats novos, confira cada tabela separadamente. “Aprovo a tabela, executar” autoriza a execução daquele recorte. Os números ficam reservados até as respectivas tarefas A1. A F9 passa de 1.32 a 1.33 e a F11 de 1.33 a 1.34. Na integração, preservar as duas decisões, o histórico de versões e os links de ambas as etapas.

Mantenha um escritor por conjunto de arquivos e contratos. Na transferência ao Antigravity, entregue a base revisada e o progresso local da etapa. Evite misturar alterações de duas IAs no diff de uma revisão.

Integre a F9 primeiro. Antes da revisão conjunta definitiva da F11, atualize a branch com a `main`, confira os arquivos compartilhados e siga a seção de migrations do plano do servidor. Valide novamente o SQL, as permissões, o encerramento e as leituras em `read_only`. Refaça as revisões afetadas. Worktrees separam arquivos, mas serviços, portas e bancos externos podem continuar compartilhados.
