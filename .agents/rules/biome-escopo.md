---
trigger: always_on
description: "Biome só nos seus arquivos"
---

<!-- Espelho de .claude/rules/biome-escopo.md (Claude Code). Ao mudar um, mude o outro: skill espelhar-agentes. -->

# Biome só nos seus arquivos

`pnpm lint` da raiz passa desde o bloco pós-F2. Mesmo assim:

- Rode `pnpm exec biome check <arquivos que você tocou>`, nunca `--write` numa pasta inteira: ele reformata arquivos alheios e mistura ruído no diff.
- Se um arquivo alheio foi reformatado sem querer, desfaça com `git checkout -- <arquivo>` antes de commitar.
- Antes de commitar, `git diff --stat` e `git diff --ignore-cr-at-eol --stat` devem mostrar o mesmo conjunto de arquivos.
- Edite arquivo pela ferramenta de edição da IA e confira que o fim de linha ficou LF. Script que grava arquivo precisa gravar LF: Python em modo texto no Windows e `Set-Content` do PowerShell gravam CRLF (ou BOM) e o Biome reclama; use `newline="\n"` ou Node.
