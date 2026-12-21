# IAs no repositório: Claude Code, Codex e Antigravity

Como cada IA encontra as instruções do projeto e onde fica o espelho de cada peça. Conferido em 17/12/2026 com Claude Code 2.1.347, Codex CLI 0.167.0 e Antigravity CLI 1.6.0 (App 2.41.1).

O guia comum é o `AGENTS.md` da raiz: o Codex e o Antigravity o leem direto, e o Claude Code o lê pelo `CLAUDE.md` (`@AGENTS.md`). Regra geral nova entra no `AGENTS.md`.

## Onde cada IA procura

| Peça | Claude Code | Codex | Antigravity |
|---|---|---|---|
| Guia raiz | `CLAUDE.md` → importa `AGENTS.md` | `AGENTS.md` | `AGENTS.md` |
| Regras de módulo | `apps/web/CLAUDE.md`, `apps/api/src/dev/CLAUDE.md` (carregam sozinhos) | os mesmos arquivos, pela tabela "Regras por área" do `AGENTS.md` | os mesmos arquivos, por ponteiro em `.agents/rules/modulo-*.md` |
| Regras por área | `.claude/rules/*.md` (`paths:`) | `.agents/rules/*.md`, pela tabela do `AGENTS.md` (o Codex não tem regra por caminho) | `.agents/rules/*.md` (`trigger: glob`) |
| Skills | `.claude/skills/` | `.agents/skills/` (chamada com `$nome`) | `.agents/skills/` (chamada com `/nome`) |
| Subagentes | `.claude/agents/*.md` | `.codex/agents/*.toml` | `.agents/agents/*.md` |
| Hooks | `.claude/settings.json` | `.codex/hooks.json` | `.agents/hooks.json` |
| Proteção | `.claude/settings.json` e hook | `.codex/config.toml`, `.codex/rules/projeto.rules` e hook | hook e configurações pessoais por cliente |
| Preferências pessoais do Luís | memória do Claude | `~/.codex/AGENTS.md` | `~/.gemini/AGENTS.md` |

O `.claude/dicionario-testes.md` é o mapa de testes das três IAs e não tem cópia.

## Tabela de espelhos

Mudou a coluna da esquerda, mude a da direita na mesma mudança (skill `espelhar-agentes`).

| Fonte (Claude Code) | Espelho | Como espelhar |
|---|---|---|
| `AGENTS.md` | — | Fonte única das três. |
| `.claude/rules/<x>.md` | `.agents/rules/<x>.md` | Mesmo texto. Cabeçalho `trigger: glob` com `globs: "**/<caminho>, ..."` (cada caminho com `**/` na frente, numa string só, separada por vírgula). Regra sem `paths` vira `trigger: always_on`. Trocar `.claude/rules/` por `.agents/rules/`. Atualizar a tabela "Regras por área" do `AGENTS.md`. |
| `apps/web/CLAUDE.md`, `apps/api/src/dev/CLAUDE.md` | `.agents/rules/modulo-painel.md`, `modulo-chat-dev.md` | São ponteiros: só mudam se o caminho do módulo mudar. Módulo novo ganha ponteiro e linha na tabela do `AGENTS.md`. |
| `.claude/skills/testes-direcionados`, `novo-worker-pgboss`, `nova-rota-de-escrita-de-lancamento`, `espelhar-agentes` | `.agents/skills/<mesmo nome>/` | Mesmo texto, trocando `.claude/rules/` e `.claude/skills/` por `.agents/`. |
| `.claude/skills/gerar-plano/`, `executar-plano/`, `revisao-independente/` | `.agents/skills/gerar-plano/`, `executar-plano/`, `revisao-independente/` | **Adaptadas à mão** (modelos, ferramentas, perguntas). Ver "Tradução das skills de etapa". |
| `.claude/agents/<x>.md` | `.codex/agents/<x>.toml` e `.agents/agents/<x>.md` | Preserve o papel e adapte as ferramentas conforme a tabela "Modelos". O `Explore` do Claude vira `explorer` no Codex e `explorador` no Antigravity. |
| `scripts/agentes/` | Três registros de hook | Atualize os eventos e comandos dos clientes afetados e rode os testes. |
| Permissões | Configurações dos três clientes | Confira as diferenças descritas em “Hooks e segurança”. |

## Fluxo de uma etapa ou pendência

Troque F11 pelo ID real, com ou sem maiúsculas. Os comandos aceitam também caminhos exatos e os campos dos textos originais.

| Momento | Codex | Claude Code e Antigravity |
|---|---|---|
| Planejar | `$gerar-plano F11` | `/gerar-plano F11` |
| Classificar e aguardar sua decisão | `$executar-plano F11` | `/executar-plano F11` |
| Revisar em outro chat, quando solicitado | `$revisao-independente F11` | `/revisao-independente F11` |

1. **Planeje.** Abra a raiz do projeto. Use o ID ou `próxima`. Para uma pendência informe a origem se necessário. Acrescente `grilling` para discutir o desenho a fundo. Um leitor independente confere a viabilidade. Depois da aprovação, saia do modo de plano para gravar o desenho, o plano e as referências na tabela de origem.
2. **Execute em um chat novo.** Sem modo, a IA mostra a classificação e para, sem editar. Responda **“Aprovo a tabela, executar”** para aprovar e iniciar no mesmo chat. Só “aprovo” não inicia o trabalho. Também pode usar `/executar-plano F11 executar` ou `$executar-plano F11 executar` e aprovar a tabela que aparecer. O modo `classificar` é só leitura.
3. **Acompanhe.** O orquestrador registra as verificações e os retratos iniciais, delega HAIKU e CRÍTICA, executa NATIVA e confere as evidências. Um único escritor atua em cada conjunto de arquivos e contratos. A classe acompanha o maior risco, inclusive em testes, mocks, cache, migrations e filas.
4. **Revise quando solicitado.** Há uma revisão por CRÍTICA e uma conjunta se houver críticas. Se o próprio cliente puder despachar o revisor correto sem histórico, a revisão acontece durante a execução. Se precisar de intervenção, abra outro chat no mesmo checkout com o modelo de revisão desse cliente, use o comando da tabela e devolva o parecer ao executor. Aguarde correções e nova revisão se necessário. O comando de revisão pode aparecer várias vezes ao longo da etapa.
5. **Retome ou encerre.** Para trocar de IA, use o mesmo checkout, branch e plano. O registro local fica em `.superpowers/sdd/<nome do plano>/progress.md`. O fechamento separa implementação, testes, revisão, validação manual e bloqueios. O roteiro em `docs/planos/<id>-roteiro.md` fica para o fim do desenvolvimento. Commit, push, deploy e migração de desenvolvimento ficam fora dessas skills.

### Como F11 encontra o pedido certo

O executor mantém `.superpowers/sdd/pendentes/F11.md` com os caminhos dos pedidos ativos e a identificação de plano, branch, tarefa e rodada. O índice não contém pareceres. O revisor lê o pedido da versão exata, avalia as mudanças e só depois consulta os relatórios. Se houver mais de uma pendência, escolha na conversa ou especifique `F11 A2` ou `F11 final`. Sem pedido ativo, aguarde o executor ou informe o caminho de um pedido existente. F11a tem seu próprio índice.

### Evidências de revisão

A execução registra **duas árvores** por versão. `node scripts/agentes/snapshot.mjs` captura a pasta e os arquivos novos não ignorados. `node scripts/agentes/snapshot.mjs index` captura o índice preparado. Os modos `diff` e `diff-index` comparam cada estado com a respectiva base anterior, sem alterar o índice real. A revisão conjunta parte das bases da etapa. O orquestrador verifica o que já estava alterado antes de atribuir mudanças à tarefa.

Em `.superpowers/sdd/<plano>/` ficam briefs, relatórios, diffs por rodada e arquivos `revisao-independente-<id ou final>-r1.md`. O material é local. Clones não recebem esse registro e as árvores sem referência podem expirar na manutenção do Git. As instruções para preparar as evidências estão em [reference.md](../.agents/skills/executar-plano/reference.md).

## Modelos

| Papel | Claude Code | Codex | Antigravity |
|---|---|---|---|
| Desenho | Opus | Astra | Carbon |
| Conferência de viabilidade | Sonnet | Sol | Neon |
| Buscas delimitadas e execução de testes | Haiku | Luna | Helium Low |
| Exploração do código | Haiku | Luna | Helium Medium |
| HAIKU | Haiku | Luna para transformação exata sem código, Sol para editar código | Helium Medium |
| NATIVA | Sonnet | Sol | Helium High por padrão, Helium XHigh ou Neon para trabalho difícil sem risco crítico |
| Coordenação de etapa complexa | Sonnet | Sol | Neon |
| CRÍTICA | Sonnet | Sol ou Astra | Neon ou Carbon |
| Revisão por tarefa e conjunta | Opus | Astra | Gemini Carbon |

A política é do cliente em uso, mesmo para planos antigos ou escritos em outro cliente. Os revisores da tabela já são os padrões aprovados. O Antigravity usa apenas Gemini. **Nunca selecione Opus no Antigravity**, inclusive para subagentes ou alternativas. Para consulta sênior, prefira Carbon. Sem Helium, use Hydrogen nas buscas, exploração, execução de testes e HAIKU, e Neon em NATIVA. Ao escrever testes, classifique pelo risco do que eles protegem.

**Seleção no Antigravity.** Para execução normal, selecione Gemini Helium High no aplicativo ou inicie o CLI na raiz com `agy --model gemini-helium-high`. Confira os nomes disponíveis com `agy models`. A tabela orienta a escolha e não muda uma sessão já aberta. Os [níveis dos subagentes](https://antigravity.google/docs/subagents/?tab=cli) `flash` e `pro` não confirmam o nome nem o esforço do modelo. Informe apenas o que o cliente confirmar.

Se a etapa misturar NATIVA e CRÍTICA, prefira iniciar a coordenação com Neon. NATIVA fica com o orquestrador. Como `implementador` herda a sessão, em Helium repasse a CRÍTICA para Neon ou Carbon antes de delegar. O agente `revisor` também herda a sessão. Despache-o apenas em Carbon confirmado e contexto novo ou use outro chat Carbon. Veja [classes e modelos](../.agents/skills/executar-plano/classes-e-modelos.md).

No Codex, `implementador` usa Sol, `implementador-senior` usa Astra e `implementador-leve` usa Luna. No Antigravity o implementador herda a sessão e o agente leve usa `flash`. O agente `senior` é um consultor distinto do implementador. Revisor e escritor são independentes mesmo quando usam o mesmo modelo.

### Tradução das skills de etapa

A chamada é explícita. No Claude Code a entrada usa `$ARGUMENTS` e `disable-model-invocation`. No Codex `agents/openai.yaml` define `allow_implicit_invocation: false`. No Antigravity as descrições restringem o uso ao pedido do Luís. Perguntas usam opções quando disponíveis, com aprovação por chat como alternativa.

`buscador-requisitos` pesquisa o domínio. `Explore`, `explorer` e `explorador` localizam código no Claude, Codex e Antigravity, respectivamente. O `conferente` ou um leitor Sonnet analisa o desenho sem histórico. Os agentes de leitura que usam o terminal dependem também das instruções do projeto para limitar os comandos.

## Instalação e descoberta

- **Codex.** Instale o Superpowers com `codex plugin add superpowers@openai-curated`. Confira as skills em um chat novo. Se o plugin estiver instalado mas ausente da lista, procure o `SKILL.md` em `~/.codex/plugins/cache/openai-curated/superpowers/<versão>/skills/<skill>/`. No Windows desta máquina, uma junção em `~/.codex/skills/superpowers` aponta para a pasta `skills` da instalação. Após atualizar o plugin, verifique o destino da junção e possíveis duplicatas.
- **Antigravity.** Instale com `agy plugin install https://github.com/obra/superpowers`. O diretório das skills é `~/.gemini/config/plugins/superpowers/skills/`. Confira a lista de modelos com `agy models` antes de escolher o modelo da sessão.
- **Matt Pocock.** As duas ferramentas leem `~/.agents/skills/`. Para instalar apenas a seleção usada no projeto, rode `npx skills add mattpocock/skills -g -a codex -a antigravity -y -s grilling writing-for-agents tdd diagnosing-bugs prototype research domain-modeling codebase-design code-review pr wizard`.
- **Claude Code.** Mantenha os plugins habilitados em `.claude/settings.json`. O TypeScript LSP é específico dessa instalação.

## Hooks e segurança

O evento [PreInvocation do Antigravity](https://antigravity.google/docs/hooks/) consulta `modelName` antes da chamada. O script `scripts/agentes/modelo-antigravity.mjs` encerra a chamada se detectar Opus ou não receber a identificação do modelo. A restrição é exclusiva do Antigravity. O registro de projeto fica em `.agents/hooks.json`. Nesta máquina há também uma cópia pessoal do script com registro em `~/.gemini/config/hooks.json`, independente da pasta do projeto. Selecione Gemini diretamente. Hooks desativados, falhas na inicialização e roteamento oculto pelo provedor ficam fora dessa verificação.

Os três clientes usam Node 24 e Git para localizar a raiz a partir da pasta do hook ou da sessão. O registro fica em cada cliente. A lógica comum está em `scripts/agentes/`.

- `proteger.mjs` verifica caminhos, patches e comandos diretos antes da execução. Bloqueia o arquivo de ambiente e suas variantes privadas, `pnpm db:migrate`, pushes para main, forçados ou com destino implícito, `git clean` e `git reset --hard`. O exemplo público `.env.example` permanece disponível. Para um push autorizado, explicite remoto e branch de trabalho.
- `pos-edicao.mjs` aplica o Biome aos arquivos editados dentro do projeto. Ignora links para fora e avisa se o Biome falhar. Relembra o checklist ao editar uma migration relevante ou chamar a geração com `pnpm db:generate` ou `drizzle-kit generate`. No Antigravity App 2.38+ e CLI 1.5.22+, preserva o texto recebido em `result` e acrescenta o aviso. Sem esse campo, mantém a saída original e registra o aviso em stderr. A regra `tabela-nova.md` continua valendo.
- Hooks dependem de confiança e só veem as chamadas capturadas. Comandos indiretos, aliases, scripts e ferramentas fora dos eventos monitorados podem escapar da análise textual. Mantenha as proibições do projeto mesmo sem automação. Não registre entradas brutas do hook.

### Codex

Confie apenas em projetos revisados. Em `/hooks` no CLI ou em Configurações → Hooks no aplicativo, revise e aprove separadamente `PreToolUse` e `PostToolUse`. Repita após alterações nas definições. As regras de prefixo de `.codex/rules/projeto.rules` pedem confirmação de push e proíbem algumas formas diretamente. A avaliação do hook complementa os prefixos com argumentos em outras posições.

O arquivo `.codex/config.toml` define explicitamente `default_permissions = ":workspace"`. O Codex exige um padrão quando há perfis personalizados. No Windows, o perfil opcional `financeiro` requer o sandbox MXC ou elevado provisionado. Ele adiciona negações de leitura e escrita para os nomes comuns listados no TOML. Para testar em uma sessão isolada, use `codex -c 'default_permissions="financeiro"'`. Se o sandbox falhar antes de ler o guia, mantenha o padrão e confira a [configuração do Windows](https://learn.chatgpt.com/docs/windows/windows-sandbox). O acesso total e as opções antigas de sandbox podem substituir o perfil. A configuração de sandbox do agente pai vale para os subagentes.

### Antigravity

No App, abra Settings → Projects → financeiro-restaurantes. Confira o caminho e o indicador de confiança de cada pasta. Se aparecer Restricted Mode, revise as pastas e escolha Trust nas que reconhecer. A alteração vale na próxima mensagem. Confira as permissões do projeto no App separadamente. No CLI, abra `agy` na raiz, confirme o caminho se houver solicitação de confiança e confira `PreInvocation`, `PreToolUse` e `PostToolUse` com `/hooks`. O CLI usa `~/.gemini/antigravity-cli/settings.json`. Em `/permissions`, confira a negação de leitura para cada arquivo privado deste checkout. No App, em permissões do projeto, confira a lista Deny. Por exemplo, `read_file(/Users/<usuario>/Documents/financeiro-restaurantes/.env)`. Não coloque o exemplo público nessa lista. Negar leitura também nega escrita. O Windows normaliza as barras e a letra da unidade. Se mudar o checkout, revise os caminhos. Evite copiar regras globais de permissão de comandos entre projetos.

Para reproduzir no App as dez negações de leitura configuradas no CLI do Luís, use uma regra por entrada em Deny. Substitua `<usuario>` pelo nome da pasta do usuário Windows e confira o caminho antes de colar. Se a tela pedir ação e alvo separados, escolha `read_file` e informe somente o caminho dentro dos parênteses.

```text
read_file(/Users/<usuario>/Documents/financeiro-restaurantes/.env)
read_file(/Users/<usuario>/Documents/financeiro-restaurantes/.env.local)
read_file(/Users/<usuario>/Documents/financeiro-restaurantes/.env.development)
read_file(/Users/<usuario>/Documents/financeiro-restaurantes/.env.development.local)
read_file(/Users/<usuario>/Documents/financeiro-restaurantes/.env.test)
read_file(/Users/<usuario>/Documents/financeiro-restaurantes/.env.test.local)
read_file(/Users/<usuario>/Documents/financeiro-restaurantes/.env.production)
read_file(/Users/<usuario>/Documents/financeiro-restaurantes/.env.production.local)
read_file(/Users/<usuario>/Documents/financeiro-restaurantes/.env.staging)
read_file(/Users/<usuario>/Documents/financeiro-restaurantes/.env.staging.local)
```

A confiança do App é descrita pelo [Google](https://antigravity.google/docs/workspace-trust/). Desde o CLI 1.5.8 no Windows, regras `command(...)` exigem a linha inteira por padrão. Para padrões, use `command(regex:...)`. O hook versionado verifica comandos Git sem depender de prefixos pessoais. Uma falha de inicialização de hook de workspace pode deixar a chamada prosseguir.

### Verificação local

Rode `node --test scripts/agentes/*.test.mjs` na raiz. Os testes usam chamadas sintéticas e arquivos descartáveis. Não acessam segredos nem fazem push. `codex execpolicy check --rules .codex/rules/projeto.rules -- git push -u origin main` verifica só o prefixo. O estado de confiança dos hooks deve ser conferido no cliente.

Referências oficiais de [hooks do Codex](https://learn.chatgpt.com/docs/hooks), [perfis de permissão](https://learn.chatgpt.com/docs/permissions), [subagentes do Codex](https://learn.chatgpt.com/docs/agent-configuration/subagents), [hooks do Antigravity](https://antigravity.google/docs/hooks/), [permissões do Antigravity](https://antigravity.google/docs/permissions/) e [hooks do Claude Code](https://code.claude.com/docs/en/hooks).
