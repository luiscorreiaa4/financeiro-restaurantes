---
trigger: glob
globs: "**/apps/api/src/http/**, **/apps/api/test/**"
description: "Rota da API com dado de tenant"
---

<!-- Espelho de .claude/rules/rota-de-tenant.md (Claude Code). Ao mudar um, mude o outro: skill espelhar-agentes. -->

# Rota da API com dado de tenant

Regra de negócio por trás: isolamento entre empresas (RNF02), contexto do painel (RF02.R6, DD-31) e permissões (RF06.R2). A autorização real é sempre da API; o painel só esconde botão.

Toda rota que lê ou grava dado de uma empresa:

1. Usa, nesta ordem, `requirePanelContext` (sessão e contexto revalidados), `requireTenantRoute` (cookie inválido dá 403 `context_invalid`; `X-Context` ausente ou diferente dá 409 `context_changed`), `requirePermission(action)` (403 `forbidden`) e, se grava, `requireWritable()` (403 `account_read_only`). Guards em `apps/api/src/http/panel/panel-context.ts`.
2. Lê e grava o dado só dentro de `withTenant(appDb, request.panel.tenantId, ...)`, pelo papel `app`. Nunca confie em `tenantId` vindo do corpo, da URL ou do cabeçalho.
3. Filtra por unidade com `request.panel.actor.units`; `unitId: "all"` só existe para quem tem todas as unidades.
4. Responde erro só com `{ code }`, sem dado, e nunca loga cookie, `X-Context`, e-mail nem nome.
5. Ganha teste de integração com duas empresas (a outra não aparece) e uma linha na matriz papel × ação (RF06.CA06). A matriz das rotas de lançamentos é a `ROUTE_MATRIX` de `apps/api/test/support/route-matrix.ts` (rota × dono, gerente, gerente sem VER_FOLHA, lançador, lançador sem painel, contador, sessão restrita, conta somente leitura): rota nova de lançamento entra lá.
6. O `Origin` das escritas (POST, PUT, PATCH, DELETE) é conferido pelo hook global `originGuard` (`apps/api/src/http/origin-guard.ts`, RNF01.R10): rota de escrita nova já nasce coberta, não repita a checagem. Webhook ou escrita feita por servidor, sem navegador, exige entrada explícita em `ORIGIN_EXEMPT_PATHS`, com o teste da lista exata (`origin-guard.test.ts`) atualizado.
7. Rotas de lançamentos (`/api/entries*`) usam `requireEntryAction(action)` (`apps/api/src/http/entries/entries-routes.ts`) no lugar de `requirePermission`: o lançador só tem as ações de lançamento sobre os próprios, e `requirePermission` chama `can` sem esse contexto e o recusa. O que cada um vê sai de `entryScopeFor` (recorte único, `@app/core`) e, por lançamento, de `entryActions`. Lançamento fora do recorte responde 404 `not_found`, nunca 403. Leitura por id chama `entryReader.find` antes de qualquer outra leitura (`versions`, `source` e `names` não aplicam recorte).
8. Código de erro novo (`{ code }`) só está pronto quando **toda tela que chama a rota** tem texto para ele. Busque o código em `apps/web` antes de fechar. O texto genérico "Tente de novo" não serve para recusa que nunca vai passar (na F9, o teto do plano nas telas de unidades e colaboradores), e ação sem formulário (`mutate` num botão da lista) também precisa mostrar o erro.
