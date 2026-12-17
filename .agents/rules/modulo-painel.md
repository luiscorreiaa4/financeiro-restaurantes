---
trigger: glob
globs: "**/apps/web/**"
description: "Regras do painel (apps/web): ler apps/web/CLAUDE.md antes de editar"
---

<!-- Ponteiro: a fonte é apps/web/CLAUDE.md, lido pelas três IAs. Não copie o conteúdo para cá. -->

# Painel (`apps/web`)

Antes de editar qualquer arquivo em `apps/web/`, leia **inteiro** o `apps/web/CLAUDE.md`. Ele guarda as regras que não podem quebrar no painel (cache por tenant, dinheiro, datas, chaves de query, escrita e E2E) e vale para qualquer IA, apesar do nome do arquivo.

O `apps/web/AGENTS.md` é gerado pelo `next dev` (fica fora do git) e só traz o aviso do Next.js; as regras do projeto estão no `CLAUDE.md` do módulo.
