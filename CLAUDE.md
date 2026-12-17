# CLAUDE.md

O guia do projeto, comum às três IAs (Claude Code, Codex e Antigravity), está no `AGENTS.md` e é importado aqui. Edite regras gerais lá, não aqui.

@AGENTS.md

## Só no Claude Code

- Regras por área: `.claude/rules/` (carregam pelo `paths` do cabeçalho). Skills: `.claude/skills/` (`/gerar-plano`, `/executar-plano` e `/revisao-independente` por pedido explícito). Subagentes: `.claude/agents/` (`buscador-requisitos`, `Explore`, `verificador`, `revisor` em Opus). Os hooks em `.claude/settings.json` chamam os scripts compartilhados de `scripts/agentes/`.
- Toda mudança em qualquer um desses tem espelho em `.agents/` ou `.codex/`: siga `.claude/rules/espelho-agentes.md`.
