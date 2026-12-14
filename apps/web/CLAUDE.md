# CLAUDE.md do painel (`apps/web`)

Regras deste módulo. As gerais estão no `CLAUDE.md` da raiz; a ordem das etapas, em `docs/planos/painel.md`. Desenho e plano da F0: `docs/superpowers/specs/2026-11-06-f0-fundacao-web-design.md` e `docs/superpowers/plans/2026-11-06-f0-fundacao-web.md`.

## Regras que não podem quebrar

1. **Nunca `use cache` (nem cache compartilhado) em dado de tenant.** O Cache Components está ligado (`cacheComponents` e `partialPrefetching` em `next.config.ts`). `use cache` só para conteúdo público. Dado do tenant vem da API, em `<Suspense>`.
2. **O painel não calcula dinheiro.** Ele formata o que a API devolveu. Use `formatBRL` de `@/lib/format` (reexporta `@app/core`). Dinheiro no JSON é `number` inteiro em centavos (D-F4).
3. **Data de negócio é texto `YYYY-MM-DD`.** Formate com `formatBusinessDate`. Nunca `new Date("YYYY-MM-DD")` (lê como UTC e pode mostrar o dia anterior).
4. **A autorização real é da API.** Esconder botão é conforto. O `proxy.ts` (F1) só redireciona quem não tem cookie.
5. **Toda chamada à API passa por `lib/api`** (`createApiClient`), com schema Zod na resposta. Erro vira `ApiError` (`status` 0 = API fora do ar). Nunca use dado da API sem validar.
6. **Toda chave de query de dado de tenant usa `tenantKey(ctx, ...)`** (`lib/query/keys.ts`), que inclui empresa e unidade. Chave escrita à mão para dado de tenant é proibida. Dado do usuário (perfil) não é do tenant e usa chave própria. No servidor, `getQueryClient()` devolve um cliente novo por chamada.
7. Texto de mensagem de usuário é entrada não confiável: renderize como texto, nunca como HTML.

## Lançamentos (`features/entries`, F3a)

- Contrato da API em `@app/core/contracts` (Zod); o web não redefine schema de lançamento. Cliente em `entries-api.ts`, hooks em `use-entries.ts` (dentro de `EntriesProvider`, que entrega empresa, unidade e cliente).
- **A tela não soma, não subtrai e não reordena.** Totais e resultado vêm de `/api/entries/totals`; a ordenação é pedida ao servidor pela URL (DD-35). O teste "os totais são os do servidor" (`entries-view.test.tsx`) dá um total diferente da soma das linhas e espera o do servidor.
- Centavos do contrato são `number`: formate com `formatCents` (`@/lib/format`), que aceita o resultado negativo. `formatBRL` exige `Money` do core.
- O estado mora na URL: filtros, `sort`, `dir` e o lançamento aberto (`?entry=<id>`). Ler e escrever só por `parseFilters` e `serializeFilters` (`url-filters.ts`); `cursor` e `limit` nunca vão para a URL da tela.
- Campo controlado pela URL que o usuário marca (caixa de marcação) guarda o valor local até a navegação terminar (`useSynced` em `filters-bar.tsx`); sem isso a caixa volta ao estado antigo por um instante e o E2E falha em `check()`.
- TanStack Table instalado é a v9: `useTable`, `tableFeatures` e `table.FlexRender`, com recursos e colunas fora do componente. A API da v8 (`useReactTable`, `getCoreRowModel`) só existe em `@tanstack/react-table/legacy`.
- No jsdom o CSS não se aplica: a tabela do computador e os cartões do celular aparecem juntos no teste de componente. Escopo com `within(screen.getByRole("table"))`.

## Lançamentos: escrita (`features/entries`, F3b)

- Escrita só por `entriesApi` (`update`, `remove`, `restore`, `batchPreview`, `batchDelete`, `trash`); as mutações (`use-entries.ts`) invalidam `tenantKey(ctx, "entries")`. `isEntryStale(e)` devolve o detalhe atual do 409 `entry_stale`, que a tela trata (`StaleNotice`); o 409 `context_changed` continua do `browser-client` e o formulário não perde o digitado. O 409 do lote não traz `current`.
- Dinheiro digitado: `MoneyInput` (`components/money-input.tsx`) emite centavos inteiros; texto colado passa por `parseBRLInput` do core. A tela nunca soma: confirmação do lote usa quantidade e soma de `batch/preview`.
- Formulário (`entry-form.tsx`): React Hook Form, só o que mudou vai no `patch`, com `expectedVersion`; trava síncrona (`useRef`) contra duplo envio. `select` nativo e fornecedor com lista própria (`supplier-field.tsx`), não o `Combobox` do shadcn.
- Seleção de linhas do lote: só na tabela do desktop, só dono e gerente; a chave é `serializeFilters` (abrir o drawer não limpa, mudar filtro ou ordem limpa).
- Link com aparência de botão: `<Link className={buttonVariants(...)}>`, não `<Button render={<Link/>}>` (vira `role=button`).
- No E2E, a tabela de dono e gerente tem a coluna de seleção: não selecione célula por posição nem `getByLabel("Mercearia")` sem `{ exact: true }` (as caixas se chamam "Selecionar Mercearia #n"). A API falsa guarda estado: `POST http://localhost:4010/__reset` no `beforeEach` e no `afterEach` de spec que escreve.

## Lançamentos: criação (`features/entries`, F3c)

- Escrita só por `entriesApi.create` (`POST /api/entries`, `useCreateEntry`, invalida `tenantKey(ctx, "entries")`). `isAlreadySubmitted(e)` reconhece o 409 `already_submitted`; o 409 `context_changed` continua do `browser-client` e o formulário não perde o digitado.
- **A chave de tentativa (`clientRequestId`, UUID v4) só muda depois de sucesso**: erro de rede, 5xx e 409 reenviam a mesma (RF26.R3). Trava síncrona (`useRef`) contra duplo clique, como na edição.
- `create-form-values.ts` tem as regras do formulário (valores iniciais, `buildCreateBody`, `createLocalErrors`, `keepForNext`); `entry-create-form.tsx` é o formulário e `entry-create-screen.tsx` liga à API e ao contexto. A tela não calcula taxa nem líquido: a mensagem de "Salvar e lançar outro" usa os valores do servidor.
- Erros: o 422 `invalid_entry` traz `field` (lista `ENTRY_FIELD_NAMES`) e `reason`; `DOMAIN_ERRORS` (`entry-form.tsx`) tem os textos e serve à criação e à edição.
- Unidade de medida é lista fechada (`QUANTITY_UNITS`, RF12.R4); valor antigo fora da lista continua escolhido na edição e não vai no patch.
- O seletor de unidade da casca também se chama "Unidade": no E2E use `#create-unit` para o do formulário. Specs que escrevem rodam com **um worker** (a API falsa guarda estado e o `__reset` de um derruba o outro).
- O botão "Novo lançamento" exige `entry:create` **e** `accountAllows(accountStatus, role).write` (`allowedActions` não considera a situação da conta).

## Dashboard (`features/dashboard`, F4)

- Contrato em `@app/core/contracts` (`reports.ts`, `.strict()`); cliente `reports-api.ts`, hooks `use-reports.ts` (`ReportsProvider`, `useSummary`, `useMonthly`, `useBreakdown`, chave `tenantKey(ctx, "reports", ...)`). **A tela só formata**: cartões, gráficos e tabelas usam `formatCents` e `formatPermille` (123 é "12,3%", `null` é "—"); os mapeadores (`chart-mappers.ts`) só copiam e rotulam. Quem decide a cor de "bom" ou "ruim" é um mapa fixo por indicador (`indicator-cards.tsx`), não conta.
- O estado mora na URL (`from`, `to`, `unitIds`, `compare`), lido e escrito só por `parseDashboardParams` e `serializeDashboardParams`. O padrão é o dia 1 do mês até hoje; parâmetro inválido volta ao padrão.
- **`useSuspenseQuery` roda no SSR** do componente de cliente: com `baseUrl` vazio ele tenta `fetch` de URL relativa no servidor e loga "API indisponível". Por isso o corpo do dashboard só renderiza depois de montar (`useIsClient` em `dashboard-screen.tsx`). Bloco novo que busca dado de tenant com `useSuspenseQuery` segue o mesmo caminho.
- Cada bloco tem a sua fronteira de erro e `Suspense` (`BlockBoundary`, componente de classe próprio, sem `react-error-boundary`). Os gráficos começam a buscar junto com o resumo (`prefetchChartBlocks`) para o estado vazio não criar fila.
- O cartão de folha só existe se `indicators.payrollRatio` vier na resposta; a API omite a chave para quem não vê folha (RF27.R5). Não esconda por CSS nem por papel no web.
- `pnpm dlx shadcn@latest add chart` **pode trocar a versão do `recharts`** no `package.json`: confira o `git diff package.json` e o lockfile e desfaça. O `chart.tsx` gerado ganhou `biome-ignore` justificados; no jsdom o `ChartContainer` precisa de `initialDimension`.
- `/` não renderiza página: redireciona por `allowedActions` (`report:view` vai a `/dashboard`, o resto a `/lancamentos`). O item "Início" saiu do menu.

## Exportações (`features/exports`, F5)

- Contrato em `@app/core/contracts` (`exports.ts`, `.strict()`); cliente `exports-api.ts`, hooks `use-exports.ts` com **escopo explícito** (`ExportsScope = { ctx, api }`, montado por `useExportsScope(me)`), chave `tenantKey(ctx, "exports")`. Não há provedor: a casca, a lista e a página montam o mesmo escopo.
- **O pedido nunca leva ordenação.** `toExportFilters(query)` (`export-filters.ts`) tira `sort`, `dir`, `cursor` e `limit` dos filtros da URL: o contrato da exportação é estrito e a API recusa. O teste do diálogo confere que o corpo não tem `sort`.
- **Chave de tentativa por pedido exato** (`clientRequestId`): vale para uma assinatura `formato + conteúdo + filtros`; só troca depois de sucesso, mas é **queimada no 503** (`queue_unavailable`) e no 200 com item `failed`, porque a API gravou aquela chave como falha e o reenvio devolveria o pedido falho. Trava síncrona (`useRef`) contra duplo clique.
- **Download só pela API.** `useDownloadExport` faz `POST /api/exports/:id/link` e leva o navegador até a `url` (`window.location.assign`, injetável nos testes). A tela nunca guarda a URL (o token vale 1 hora) e cada clique pede um link novo. O download é **navegação**: não leva `X-Context` (a API lê o contexto do cookie `fr_ctx`); a API falsa do E2E reproduz isso (só o download dispensa o `X-Context`).
- **Aviso de pronta na casca** (`export-notifier.tsx`, montado em `app-shell.tsx` só com `contextSource === "cookie"` e `export:data`, com `key` por empresa e unidade): guarda em `useRef` os ids que estavam `queued` ou `generating` e anuncia só a **transição** para `ready` ou `failed`. Carregar a página com algo já pronto não anuncia. A consulta se repete a cada 3 s só enquanto houver pedido pendente (`refetchInterval` função; `staleTime: 0`).
- O COMPLETO só aparece no diálogo com `export:full` (só o dono); a conta somente leitura também exporta (DD-42): o botão não depende de `accountAllows`.
- No E2E (`e2e/exports.spec.ts`) a fila da API falsa anda um passo por consulta: `queued → generating → ready` leva cerca de 6 s (use timeout de 25 s para a faixa). O gerente da API falsa não tem `export:data` (igual ao core: exige a permissão EXPORTAR_DADOS). A spec escreve na API falsa, então roda com um worker e `POST /__reset`.

## Contador e empresas (F13a)

- Contrato em `@app/core/contracts` (`accountants.ts`, `.strict()`). A seção "Contador" (`features/settings/accountants`) aparece em colaboradores para quem tem `user:view`; só o dono escreve. O aviso de folha (`PayrollNotice`) é obrigatório no convite e na reativação.
- `/empresas` (`features/companies`) lista as empresas do `/api/me`; a busca (`filterCompanies`) é no navegador. Não tem `PageGuard` de ação.
- O contador de duas ou mais empresas que entra em `/` sem empresa escolhida vai para `/empresas`. A decisão mora no `SessionKeeper`, não em `app/(app)/page.tsx`: no primeiro acesso a casca só mostra a página depois de gravar o contexto, e um `redirect()` ali nunca chega ao navegador.
- Bloco novo numa página não usa `role="status"` para "Carregando…" se a página já tem um: os E2E procuram esse papel e falham com dois.

## Importações (`features/imports`, F13b)

- Contrato em `@app/core/contracts` (`imports.ts`, `.strict()`); cliente `imports-api.ts` (`ImportsApi`, que inclui `entrySummary` para os candidatos da conciliação sem importar `features/entries`), hooks em `use-imports.ts` com escopo explícito (`ImportsScope`, `useImportsScope(me)`) e chave `tenantKey(ctx, "imports", ...)`. As páginas `/importacoes`, `/importacoes/nova` e `/importacoes/[id]` são do grupo `(app)` e exigem `import:data` (`PageGuard`).
- **O arquivo vai como corpo bruto**: `ApiClient.postBinary` (`application/octet-stream`), com a query `kind`, `unitId` e `fileName` e o cabeçalho `X-Client-Request-Id`. O proxy do Next (rewrite de `/api/*`) **corta o corpo em silêncio** acima de `experimental.proxyClientMaxBodySize` (10 MiB por padrão): `next.config.ts` sobe para 12 mb, a tela recusa arquivo acima de `DOCUMENT_MAX_BYTES` e arquivo vazio antes de enviar, e a API recusa com 413. O E2E `imports.spec.ts` prova que 10 MiB + 1 byte chega inteiro (a API falsa registra o tamanho em `GET /__imports/last-upload-bytes`).
- **Chave de tentativa** (`use-upload.ts`): uma por pedido exato (tipo, unidade e arquivo); só troca depois de um pedido que a API registrou (lote enfileirado, XML registrado ou recusado); erro de rede, 5xx e 409 `already_submitted` reenviam a mesma. Trava `useRef` e promessa em andamento contra duplo clique.
- **Polling** só com o lote `analyzing` ou `importing` (`useImportDetail`, 3 s); depois de "Aplicar mapeamento" o lote volta a `analyzing` e o polling recomeça sozinho. A lista não tem polling.
- **Visão restrita** (`canSeeRows` falso, RF35.Obs8): a tela mostra só situação, contagens e quem enviou (mais "Desfazer" no lote concluído; a API decide). Não monta mapeamento, prévia, linhas nem "Confirmar" e não chama `rows` nem `/api/entries/:id`. As linhas só são pedidas com `enabled = canSeeRows` e o lote fora de `analyzing` e `importing`.
- **Texto puro**: nome do arquivo, descrição, cabeçalho e células do arquivo, nomes de candidatos e `registeredBy` entram só como filhos de JSX. Erro vira texto fixo por código (`import-texts.ts`, mapas exaustivos por código; `apiErrorCode` e `actionErrorText` em `api-error-code.ts`), nunca a mensagem da API.
- **A tela não soma**: totais por mês e direção vêm de `detail.totals`; valores por `formatCents`, datas por `formatBusinessDate`. O resultado do XML mostra só a quantidade de lançamentos (a resposta do upload não traz o total).
- Candidatos da conciliação: `GET /api/entries/:id` um a um (`entrySummary`; 404 vira "Lançamento indisponível"), com a chave sob `tenantKey(ctx, "entries", "summary", id)`. `useUndoImport` e `useRefreshEntryDataOnCompleted` invalidam `entries` e `reports`.
- A API falsa do E2E (`e2e/fake-imports.mjs`) é mantida fiel ao contrato por `features/imports/fake-imports-contract.test.ts`. O gerente dela vê o lote `...0003` sem linhas (`canSeeRows` falso).
- O `input type="file"` leva `pointer-coarse:min-h-11` próprio: a regra global de `min-height` do `globals.css` exclui `type="file"`. `formatInstant` mora em `lib/format` (reexportado por `features/entries/field-labels.ts`).

## Estrutura e UI

- `app/(app)/` é a área com a casca (`components/app-shell.tsx`); `app/(public)/` é para login (F1). Navegação em `lib/navigation.ts` (`NAV_ITEMS`).
- Componentes de `components/ui/` vêm do shadcn (preset `base-nova`, sobre `@base-ui/react`, pacote `cn`). Adicione com `pnpm dlx shadcn@latest add <componente>` dentro de `apps/web`; `--overwrite` apaga edição local.
- `button.tsx` e `input.tsx` (e qualquer outro de `components/ui` que a F7 ajustar) têm `pointer-coarse:` local (F7, DD-44); `shadcn add --overwrite` apaga isso.
- **Sem identidade visual por enquanto (D-F8).** Tema neutro, fonte do sistema, cores só pelos tokens de `app/globals.css`. Não invente paleta nem fonte.
- Ambiente do web: `lib/env.ts` (`parseWebEnv`). Não use `loadEnv` de `@app/config` aqui. `API_URL` é obrigatória em produção (padrão `http://localhost:4000` só fora dela).

## PWA (F7)

- **`public/sw.js` nunca guarda resposta nem age em `/api/`.** Ele só guarda `/offline.html` e `/icons/icon-192.png` (no `install`, recusando resposta redirecionada ou não ok) e só responde navegação GET da mesma origem fora de `/api/`; o resto sai antes do `respondWith`. Dado de empresa e resposta da API nunca entram no cache (regra 1). `lib/service-worker.test.ts` carrega o arquivo num `vm` e prova isso.
- `/offline.html` é caminho **exato** público no `proxy.ts` (`.html` continua fora de `STATIC_FILE`). `VERSION` do `sw.js` muda quando o `offline.html` ou o ícone de 192 mudar. Os cabeçalhos (`/sw.js` sem cache, CSP própria) moram em `lib/security-headers.ts`.
- Identidade provisória em `lib/app-identity.ts` (D-F8, F0-1); os PNG de `public/icons/` saem de `assets/icon.svg` por `pnpm --filter @app/web exec node scripts/generate-icons.mjs` e vão para o git (o script não roda no build). Não use `app/icon.tsx`: `/icon` não tem extensão e o proxy o mandaria ao login.
- Alvo de toque: `pointer-coarse:` (44 px) só em tela de toque; o computador com mouse não muda. Vale em `button.tsx`, `input.tsx`, `tabs.tsx`, na regra de `min-height` do `globals.css` para campos nativos e nos links do menu. Componente novo com altura fixa leva o `pointer-coarse:` junto.
- E2E: `e2e/helpers/layout.ts` tem `expectNoHorizontalScroll` e `smallTouchTargets(page, 44)` (ignora campo `aria-hidden`; diálogo se mede depois da animação de abertura). `e2e/mobile-review.spec.ts` varre todas as rotas (`APP_ROUTES` mais as públicas) em 360 px: página nova entra na varredura sozinha. `e2e/pwa.spec.ts` roda só no `Mobile Chrome` (instalabilidade pelo CDP, `setOffline`, download com o worker ativo, cache só com a tela de aviso).
- Item "Instalar o app" (`install-menu-item.tsx`): no menu do usuário do desktop e no menu lateral do celular; o cabeçalho do celular não tem espaço (`UserMenu showInstall={false}`). O evento `beforeinstallprompt` é capturado na raiz (`providers.tsx`, `lib/install-prompt.ts`) porque pode vir no `/login`. A faixa "Sem conexão" da casca vem de `useOnlineStatus`.

## Testes

- Unitários e de componente: Vitest com jsdom, `*.test.ts(x)` ao lado do código. O Vitest ignora `e2e/` e o JSX é transformado pelo `oxc` (o tsconfig usa `jsx: "preserve"`).
- E2E: Playwright em `e2e/*.spec.ts`, projetos `Desktop Chrome` e `Pixel 7`. `pnpm --filter @app/web test:e2e`. Sobe o web em `:3100` e uma API falsa em `:4010` (`e2e/fake-api.mjs`); com `CI=true` faz `next build` + `next start`, sem `CI` usa `next dev`. Instalar o navegador uma vez: `pnpm --filter @app/web exec playwright install chromium`.
- Durante a tela, rode só a spec dela (`... exec playwright test <spec> --project="Desktop Chrome"`) e, ao concluir, a mesma spec nos dois projetos. Todas as specs com `CI=true` são nível 3 (skill `testes-direcionados`): mudança estrutural, fechamento de etapa, PR.
- Selecione por papel e texto acessível, não por classe CSS. Toda tela nova precisa de teste no celular (sem rolagem horizontal).
- Se o `typecheck` acusar `Cannot find module '../../app/...'` em `.next/types`, apague `apps/web/.next` (saída de build ignorada pelo git).
- Biome precisa de `css.parser.tailwindDirectives` (já ligado) para ler o `globals.css`.

## Rotas por estado de sessão

A API (`/api/me`) classifica a sessão; o `proxy.ts` só olha se há cookie. O E2E `e2e/routes.spec.ts` prova cada célula.

| Rota | Sem sessão | Sessão completa | Sessão restrita | Cookie inválido ou vencido |
|---|---|---|---|---|
| Grupo `(app)` | `/login?next=` | abre | `/acesso-restrito` | `/login` |
| `/acesso-restrito*` | `/login?next=` | `/` | abre | `/login` |
| `/login`, `/cadastro`, `/recuperar-senha` | abre | `safeNext(next)`, padrão `/` | `/acesso-restrito` (via `/`) | abre, sem laço |
| `/redefinir-senha` | abre | abre; ao concluir, sai e vai a `/login` | idem | abre |
| `/termos`, `/privacidade` | abre | abre | abre | abre |

`/lancamentos/lixeira` é do grupo `(app)` (linha 1 da tabela) e exige `entry:restore` (`PageGuard`): quem não tem vê "Você não tem acesso a esta página". `/lancamentos/novo` também é do grupo `(app)` e exige `entry:create` (`PageGuard`); a conta somente leitura vê "Conta somente leitura: não é possível lançar."

- Página nova em `app/(app)/` entra em `APP_ROUTES` (`e2e/routes.ts`). `lib/routes-list.test.ts` compara a lista com o disco e falha se faltar.
- Escrita feita pelo servidor do Next, ou webhook novo, exige entrada explícita em `ORIGIN_EXEMPT_PATHS` da API (`apps/api/src/http/origin-guard.ts`; ver `.claude/rules/rota-de-tenant.md`, regra 6). Sem isso a API recusa por `origin_forbidden`.

