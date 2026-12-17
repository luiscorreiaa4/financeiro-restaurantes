---
name: espelhar-agentes
description: Leva para as outras IAs (Claude Code, Codex, Antigravity) uma mudança em regra, skill, agente, hook, permissão, AGENTS.md ou CLAUDE.md. Use ao criar, editar, renomear ou apagar qualquer arquivo em .claude/, .agents/, .codex/ ou scripts/agentes/, e no fechamento de etapa quando ele propuser regra, skill ou hook.
---

<!-- Espelho de .claude/skills/espelhar-agentes/SKILL.md (Claude Code). Ao mudar um, mude o outro: skill espelhar-agentes. -->

# Espelhar uma mudança entre as IAs

Tabela de correspondência e tradução de modelos: `docs/agentes-ia.md`. Leia antes de começar.

1. **Liste o que mudou** (`git status` e `git diff --stat`) entre `AGENTS.md`, `CLAUDE.md`, `apps/**/CLAUDE.md`, `.claude/`, `.agents/`, `.codex/` e `scripts/agentes/`.
2. **Ache o espelho de cada arquivo** na "Tabela de espelhos" de `docs/agentes-ia.md`. A mudança pode ter nascido em qualquer lado: o espelho é sempre o outro.
3. **Aplique pelo tipo:**
   - Regra (`.claude/rules/` ↔ `.agents/rules/`): mesmo texto; só o cabeçalho muda (`paths:` ↔ `trigger: glob` + `globs: "**/<caminho>, ..."`; sem caminho é `trigger: always_on`). Regra nova, renomeada ou com caminho novo também muda a tabela "Regras por área" do `AGENTS.md`, que é o que o Codex lê.
   - Skill simples: mesmo texto, trocando `.claude/rules/` e `.claude/skills/` por `.agents/rules/` e `.agents/skills/`.
   - `gerar-plano`, `executar-plano` e `revisao-independente` (e os arquivos de apoio): adaptação à mão. Leve o sentido, mantendo o que é de cada ferramenta: modelos pela tabela "Modelos", perguntas, modo de plano, nomes dos agentes.
   - Agente: preserve a função e adapte as ferramentas. Claude usa Read/Grep/Glob. Para pesquisa local, Codex e Antigravity precisam de comandos de leitura. Confira os modelos na tabela e os nomes em cada cliente.
   - Hook: altere a implementação compartilhada em `scripts/agentes/`. Se mudar eventos, ferramentas ou comandos, atualize `.claude/settings.json`, `.codex/hooks.json` e `.agents/hooks.json`. Avise sobre a revisão em `/hooks` do Codex quando a definição mudar.
   - Exceção de modelo do Antigravity. Preserve o bloqueio de Opus em `PreInvocation`. O script `modelo-antigravity.mjs` é exclusivo desse cliente. Se mudar a lógica, atualize também a cópia pessoal instalada em `~/.gemini/config/`.
   - Permissão: confira o hook de proteção, as regras do Claude, `.codex/config.toml`, `.codex/rules/projeto.rules` e o guia do Antigravity. Preserve o acesso ao exemplo público.
   - Peça nova sem linha na tabela: acrescente a linha em `docs/agentes-ia.md`.
4. Rode `node --test scripts/agentes/*.test.mjs` se mudou um script ou hook. **Confira:** cada arquivo alterado tem o espelho alterado ou um motivo para não ter; o `.codex/agents/*.toml` e o `.codex/rules/projeto.rules` continuam válidos (`codex execpolicy check --pretty --rules .codex/rules/projeto.rules -- git status`); `pnpm exec biome check` nos `.json` tocados.
5. **Relate ao Luís** em uma lista: arquivo de origem → espelhos alterados, e o que ficou de fora com o motivo.
