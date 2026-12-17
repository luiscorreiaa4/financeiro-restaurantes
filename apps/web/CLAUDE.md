# CLAUDE.md do painel (`apps/web`)

Regras deste módulo. As gerais estão no `CLAUDE.md` da raiz; a ordem das etapas, em `docs/planos/painel.md`. Detalhes do E2E ficam em `.claude/rules/e2e-painel.md`. **Não registre aqui estado de etapa nem descrição de arquivo que o código já mostra**: só regra e armadilha.

## Regras que não podem quebrar

1. **Nunca `use cache` (nem cache compartilhado) em dado de tenant.** O Cache Components está ligado (`cacheComponents` e `partialPrefetching` em `next.config.ts`). `use cache` só para conteúdo público. Dado do tenant vem da API, em `<Suspense>`.
2. **O painel não calcula dinheiro.** Ele formata o que a API devolveu. Use `formatBRL` de `@/lib/format` (reexporta `@app/core`). Dinheiro no JSON é `number` inteiro em centavos (D-F4).
3. **Data de negócio é texto `YYYY-MM-DD`.** Formate com `formatBusinessDate`. Nunca `new Date("YYYY-MM-DD")` (lê como UTC e pode mostrar o dia anterior).
4. **A autorização real é da API.** Esconder botão é conforto. O `proxy.ts` só redireciona quem não tem cookie.
5. **Toda chamada à API passa por `lib/api`** (`createApiClient`), com schema Zod na resposta. Erro vira `ApiError` (`status` 0 = API fora do ar). Nunca use dado da API sem validar.
6. **Toda chave de query de dado de tenant usa `tenantKey(ctx, ...)`** (`lib/query/keys.ts`), que inclui empresa e unidade. Chave escrita à mão para dado de tenant é proibida. Dado do usuário (perfil) não é do tenant e usa chave própria. No servidor, `getQueryClient()` devolve um cliente novo por chamada.
7. **Chaves `["internal", ...]` (painel interno, `features/internal/use-internal.ts`) nunca levam `tenantKey`.** O `/interno` olha várias empresas e não tem `X-Context`; `tenantKey` é só para dado de uma empresa. O inverso também vale: dado de tenant (como a faixa de cota do dashboard) nunca usa chave `internal`.
8. Texto de mensagem de usuário (e conteúdo de arquivo enviado) é entrada não confiável: renderize como texto, nunca como HTML.

## Dados, estado e exibição

- O contrato da API vive em `@app/core/contracts` (Zod, `.strict()`); o web não redefine schema. Cada feature tem um cliente validado (`*-api.ts`) e hooks (`use-*.ts`) com escopo explícito (empresa e unidade) ou provedor. Evite importar de outra feature; o que é compartilhado vai para `lib/`.
- **A tela só formata, não soma, não subtrai e não reordena.** Totais, resultado, percentuais e ordenação vêm do servidor (a ordenação é pedida pela URL, DD-35). Cada feature com totais tem um teste "os totais são os do servidor" que dá um total diferente da soma das linhas.
- Formatação: `formatCents` para centavos do contrato (aceita negativo; `formatBRL` exige `Money`), `formatPermille` (123 é "12,3%", `null` é "—"), `formatBusinessDate` para data de negócio e `formatInstant` para instante.
- **O estado de tela mora na URL** (filtros, ordenação, lançamento aberto, período do dashboard), lido e escrito só pelos parsers da feature (`parseFilters`/`serializeFilters`, `parseDashboardParams`/`serializeDashboardParams`); `cursor` e `limit` nunca vão para a URL. Campo controlado pela URL que a pessoa marca (caixa de marcação) guarda o valor local até a navegação terminar (`useSynced` em `filters-bar.tsx`); sem isso a caixa volta ao estado antigo por um instante.
- **`useSuspenseQuery` roda no SSR** do componente de cliente: com `baseUrl` vazio tenta `fetch` de URL relativa no servidor e loga "API indisponível". Renderize o corpo só depois de montar (`useIsClient`). Cada bloco do dashboard tem a sua fronteira de erro e `Suspense` (`BlockBoundary`).
- Permissão na tela: o botão "Novo lançamento" exige `entry:create` **e** `accountAllows(accountStatus, role).write` (`allowedActions` não considera a situação da conta). Exportar é leitura e não depende de `accountAllows` (DD-42). O cartão de folha só existe se `indicators.payrollRatio` vier na resposta (RF27.R5): não esconda por CSS nem por papel.

## Escrita e formulários

- Escrita só pelos métodos do cliente da feature; as mutações invalidam `tenantKey(ctx, "entries")` (e `"reports"` onde o dado entra nos totais). O 409 `entry_stale` traz o detalhe atual (`isEntryStale`, `StaleNotice`); o 409 `context_changed` é do `browser-client` e o formulário não perde o digitado.
- Dinheiro digitado: `MoneyInput` emite centavos inteiros; texto colado passa por `parseBRLInput` do core. Formulário com React Hook Form: só o que mudou vai no `patch`, com `expectedVersion`; `select` nativo e fornecedor com lista própria, não o `Combobox` do shadcn. Unidade de medida é lista fechada (`QUANTITY_UNITS`, RF12.R4).
- **Trava síncrona contra duplo envio** (`useRef`) em todo botão que escreve, além do `disabled`.
- **Chave de tentativa** (`clientRequestId` ou `X-Client-Request-Id`, UUID v4) por pedido exato, em criar lançamento, exportar e enviar arquivo: só troca depois de um pedido que a API registrou; erro de rede, 5xx e 409 `already_submitted` reenviam a mesma (RF26.R3). **Queime a chave onde a API gravou o pedido como falho** (exportação no 503 `queue_unavailable` e no 200 com item `failed`).
- Erros: o 422 `invalid_entry` traz `field` e `reason` (`DOMAIN_ERRORS`, em `entry-form.tsx`, tem os textos). Erro de ação vira texto fixo por código; nunca mostre a mensagem bruta da API.

## Exportação, importação e arquivos

- **Exportação:** o pedido nunca leva ordenação (`toExportFilters` tira `sort`, `dir`, `cursor`, `limit`; a API recusa). O download é só pela API: `POST /api/exports/:id/link` e navegação até a `url` (token de 1 h; nunca guarde a URL; a navegação não leva `X-Context`). O aviso de pronta da casca anuncia só a **transição** para `ready` ou `failed`. O COMPLETO só aparece com `export:full` (dono).
- **Arquivo vai como corpo bruto** (`ApiClient.postBinary`, `application/octet-stream`; parâmetros na query e `X-Client-Request-Id` no cabeçalho). O proxy do Next (rewrite de `/api/*`) **corta o corpo em silêncio** acima de `experimental.proxyClientMaxBodySize` (10 MiB por padrão): `next.config.ts` sobe para 12 mb, a tela recusa arquivo vazio ou acima de `DOCUMENT_MAX_BYTES` antes de enviar e a API recusa com 413. O E2E prova que 10 MiB + 1 byte chega inteiro.
- **Importação (`features/imports`):** polling de 3 s só com o lote `analyzing` ou `importing`; depois de "Aplicar mapeamento" o lote volta a `analyzing` e o polling recomeça. **Visão restrita** (`canSeeRows` falso, RF35.Obs8): só situação, contagens e quem enviou (mais "Desfazer" no lote concluído; a API decide); não monta mapeamento, prévia, linhas nem "Confirmar" e não chama `rows` nem `/api/entries/:id`. Textos de erro em mapas exaustivos por código (`import-texts.ts`); candidatos da conciliação lidos um a um (`entrySummary`, 404 vira "Lançamento indisponível"). A API falsa do E2E é mantida fiel ao contrato por `fake-imports-contract.test.ts`.
- **Contador e empresas:** O contador de duas ou mais empresas que entra em `/` sem empresa escolhida vai para `/empresas`; a decisão mora no `SessionKeeper`, não em `app/(app)/page.tsx` (um `redirect()` ali nunca chega ao navegador no primeiro acesso). O aviso de folha (`PayrollNotice`) é obrigatório no convite e na reativação.

## Componentes e UI

- `app/(app)/` é a área com a casca (`components/app-shell.tsx`); `app/(public)/` é para login. Navegação em `lib/navigation.ts` (`NAV_ITEMS`): item novo de menu entra também no `MENU` do `e2e/context.spec.ts`.
- Componentes de `components/ui/` vêm do shadcn (preset `base-nova`, sobre `@base-ui/react`). Adicione com `pnpm dlx shadcn@latest add <componente>` dentro de `apps/web`; `--overwrite` apaga edição local (inclusive o `pointer-coarse:` de `button.tsx`, `input.tsx` e `tabs.tsx`). `shadcn add chart` **pode trocar a versão do `recharts`**: confira `git diff package.json` e o lockfile e desfaça.
- **Sem identidade visual por enquanto (D-F8).** Tema neutro, fonte do sistema, cores só pelos tokens de `app/globals.css`. Não invente paleta nem fonte.
- Alvo de toque de 44 px só em tela de toque (`pointer-coarse:`): componente novo com altura fixa leva o `pointer-coarse:` junto. O `input type="file"` leva `pointer-coarse:min-h-11` próprio (a regra global do `globals.css` exclui `type="file"`).
- Link com aparência de botão: `<Link className={buttonVariants(...)}>`, não `<Button render={<Link/>}>` (vira `role=button`).
- TanStack Table instalado é a v9: `useTable`, `tableFeatures` e `table.FlexRender`, com recursos e colunas fora do componente. A API da v8 só existe em `@tanstack/react-table/legacy`.
- Ambiente: `lib/env.ts` (`parseWebEnv`); não use `loadEnv` de `@app/config` aqui. `API_URL` é obrigatória em produção.
- **PWA:** `public/sw.js` nunca guarda resposta nem age em `/api/`: só guarda `/offline.html` e `/icons/icon-192.png` e só responde navegação GET da mesma origem fora de `/api/` (`lib/service-worker.test.ts` prova). `VERSION` do `sw.js` muda quando o `offline.html` ou o ícone de 192 mudar. `/offline.html` é caminho exato público no `proxy.ts`. Não use `app/icon.tsx` (`/icon` iria ao login); os PNG de `public/icons/` saem de `assets/icon.svg` por `scripts/generate-icons.mjs`, vão para o git e o script não roda no build. O evento `beforeinstallprompt` é capturado na raiz (`providers.tsx`) porque pode vir no `/login`.

## Testes

- Unitários e de componente: Vitest com jsdom, `*.test.ts(x)` ao lado do código; o Vitest ignora `e2e/`. No jsdom o CSS não se aplica: tabela do computador e cartões do celular aparecem juntos (escope com `within(screen.getByRole("table"))`).
- E2E: Playwright em `e2e/*.spec.ts`, projetos `Desktop Chrome` e `Mobile Chrome` (o Pixel 7 emulado), contra uma API falsa (`e2e/fake-*.mjs`); regras e armadilhas em `.claude/rules/e2e-painel.md`. Durante a tela, rode só a spec dela; a suíte inteira com `CI=true` só em mudança estrutural, fechamento de etapa e PR. Instalar o navegador uma vez: `pnpm --filter @app/web exec playwright install chromium`.
- Selecione por papel e texto acessível, não por classe CSS. Toda tela nova precisa de teste no celular (sem rolagem horizontal). Bloco novo numa página não usa `role="status"` para "Carregando…" se a página já tem um: os testes procuram esse papel e falham com dois. No jsdom o `ChartContainer` do Recharts precisa de `initialDimension`.
- Se o `typecheck` acusar `Cannot find module '../../app/...'` em `.next/types`, apague `apps/web/.next`. O Biome precisa de `css.parser.tailwindDirectives` (já ligado).

## Rotas por estado de sessão

A API (`/api/me`) classifica a sessão; o `proxy.ts` só olha se há cookie. O E2E `e2e/routes.spec.ts` prova cada célula.

| Rota | Sem sessão | Sessão completa | Sessão restrita | Equipe sem empresa (`internal`) | Cookie inválido ou vencido |
|---|---|---|---|---|---|
| Grupo `(app)` | `/login?next=` | abre | `/acesso-restrito` | `/interno` | `/login` |
| `/acesso-restrito*` | `/login?next=` | `/` | abre | `/interno` | `/login` |
| `/login`, `/cadastro`, `/recuperar-senha` | abre | `safeNext(next)`, padrão `/` | `/acesso-restrito` (via `/`) | `/interno` (via `/`) | abre, sem laço |
| `/interno*` | `/login?next=` | da equipe: abre; os outros: não encontrada | idem | abre | `/login` |
| `/redefinir-senha` | abre | abre; ao concluir, sai e vai a `/login` | idem | idem | abre |
| `/termos`, `/privacidade` | abre | abre | abre | abre | abre |

- Página nova em `app/(app)/` entra em `APP_ROUTES` (`e2e/routes.ts`); `lib/routes-list.test.ts` compara com o disco. Exigem ação via `PageGuard`: `/lancamentos/lixeira` (`entry:restore`), `/lancamentos/novo` (`entry:create`; a conta somente leitura vê "Conta somente leitura: não é possível lançar.") e `/importacoes*` (`import:data`).
- Escrita feita pelo servidor do Next, ou webhook novo, exige entrada explícita em `ORIGIN_EXEMPT_PATHS` da API (`apps/api/src/http/origin-guard.ts`; ver `.claude/rules/rota-de-tenant.md`, regra 6).
