---
trigger: glob
globs: "**/AGENTS.md, **/CLAUDE.md, **/.claude/**, **/.agents/**, **/.codex/**, **/scripts/agentes/**"
description: "Espelhos entre IAs: mudou regra, skill, agente ou hook, mude as cópias"
---

<!-- Espelho de .claude/rules/espelho-agentes.md (Claude Code). Ao mudar um, mude o outro: skill espelhar-agentes. -->

# Espelhos entre IAs

O repositório é usado por Claude Code, Codex e Antigravity. Regras, skills, agentes, hooks e permissões existem em até três lugares (`.claude/`, `.agents/`, `.codex/`), e cada IA só enxerga o seu.

- **Mudou um, mude os espelhos na mesma mudança**, pela skill `espelhar-agentes`. A tabela do que espelha o quê está em `docs/agentes-ia.md`.
- Regra geral entra no `AGENTS.md`, que as três leem; o `CLAUDE.md` só o importa.
- As skills `gerar-plano`, `executar-plano` e `revisao-independente` de `.agents/skills/` são adaptadas à mão (modelos e ferramentas): leve o sentido da mudança, não o texto.
- Ao terminar, diga ao Luís quais espelhos mudou e quais ficaram de fora, com o motivo.
