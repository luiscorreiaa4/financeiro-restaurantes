# Mapeamento do painel e reaproveitamento (F9, F11, E13 e F0-1)

> **Papel deste documento:** referência de apoio (retrato de leitura do código em 21/12/2026) para os planejamentos das etapas **F9**, **F11**, **E13a**, **E13b** e **F0-1** pelas IAs executoras. Não substitui [`../requisitos.md`](../requisitos.md), [`../decisoes.md`](../decisoes.md) nem [`../arquitetura.md`](../arquitetura.md) — em conflito, vale a hierarquia de [`../README.md`](../README.md).
>
> **Nenhum componente foi extraído e nenhum endpoint sugerido aqui é contrato aprovado.** Os contratos reais nascem em `packages/core/src/contracts/` durante o desenho/plano aprovado de cada etapa.
>
> **Conferência dos planos.** Na [F9](../superpowers/specs/2026-12-21-f9-assinatura-design.md), considerar também o acesso limitado do dono sem unidade ativa à assinatura e à exportação completa da própria empresa. Na [F11](../superpowers/specs/2026-12-21-f11-pdf-perguntas-design.md), a seção 9 registra quais sugestões foram acolhidas e as divergências, inclusive a geração síncrona com `POST /api/reports/dre/pdf` e a lista com `GET /api/reports/dre/pdfs`. As propostas abaixo preservam o levantamento original.

### Legenda de origem

Use estas marcações ao ler ou citar este documento:

- **[Código existente]** — já implementado e conferido no repositório.
- **[Requisito aprovado]** — regra vigente em [`../requisitos.md`](../requisitos.md), [`../decisoes.md`](../decisoes.md) ou pendência registrada.
- **[Sugestão técnica]** — proposta de reaproveitamento, rota ou desenho de contrato; precisa ser confirmada no plano da etapa.
- **[Decisão dos sócios]** — depende de definição de produto, negócio ou marca (Luís e/ou Matheus).

---

## 1. Componentes e padrões existentes

Todos os itens desta seção são **[Código existente]**.

### 1.1 Primitivos de UI (`apps/web/components/ui/`)

Base **shadcn (preset `base-nova`) sobre `@base-ui/react`**, estilizada com tokens em [`globals.css`](../../apps/web/app/globals.css) e alvo de toque de 44 px apenas em `@media (pointer: coarse)`:

- Disponíveis: `alert-dialog`, `badge`, `button` (com `buttonVariants` e `pointer-coarse:` embutido em [`button.tsx`](../../apps/web/components/ui/button.tsx)), `card`, `chart` (Recharts 3.10), `checkbox`, `combobox`, `dialog`, `input`, `input-group`, `label`, `select`, `sheet`, `skeleton`, `table`, `tabs`, `textarea`.
- Regras do módulo ([`apps/web/CLAUDE.md`](../../apps/web/CLAUDE.md)):
  - Link com aparência de botão usa `<Link className={buttonVariants(...)}>`, nunca `<Button render={<Link/>}>` (vira `role="button"`).
  - Formulários usam `select` nativo em vez do `Combobox` do shadcn.
  - `input type="file"` leva `pointer-coarse:min-h-11` próprio (a regra global exclui `type="file"`).
  - Não usar `--overwrite` ao adicionar componente shadcn (apaga ajustes locais de `pointer-coarse:`).
  - Não adicionar segundo `role="status"` de "Carregando…" em página que já tenha um (os testes buscam por esse papel).

### 1.2 Casca, navegação, sessão e guardas

| Componente / Arquivo | Papel e padrão atual |
|---|---|
| [`app-shell.tsx`](../../apps/web/components/app-shell.tsx) | Casca do grupo `(app)`: barra lateral (`md:block`), topo com `Sheet` no celular (`md:hidden`), `ContextSwitcher`, `NavLinks`, `UserMenu`, `AccountBanner`, faixa offline (`useOnlineStatus`), `ExportNotifier` e aviso de acesso removido. Só monta `children` quando `me.contextSource === "cookie"`. |
| [`session-keeper.tsx`](../../apps/web/components/session-keeper.tsx) | Renova sessão via `GET /api/me`, grava `fr_ctx` com `POST /api/context`, recarrega em `pageshow` (`persisted`/bfcache) e redireciona contador multiempresa de `/` para `/empresas`. |
| [`account-banner.tsx`](../../apps/web/components/account-banner.tsx) | Faixa fixa para `read_only` e `canceled` (esta só para `owner`). Hoje é apenas informativa, sem link para assinatura nem contagem de dias. |
| [`page-guard.tsx`](../../apps/web/components/page-guard.tsx) e [`require-action.tsx`](../../apps/web/components/require-action.tsx) | `<Suspense>` da própria página + `requireCurrentSession()` + checagem de `allowedActions`. Conforto de UX; a autorização real é sempre da API. |
| [`restricted-notice.tsx`](../../apps/web/components/restricted-notice.tsx) | Aviso do grupo `(restricted)` para `owner_no_unit` e `no_membership`, com `SUPPORT_EMAIL` e saída para `/acesso-restrito/nova-empresa`. |
| [`internal-shell.tsx`](../../apps/web/features/internal/internal-shell.tsx) | Casca do `/interno`: trava por `internal_second_factor_required` e `forbidden` (`notFound()`). |
| [`navigation.ts`](../../apps/web/lib/navigation.ts) e [`routes.ts`](../../apps/web/e2e/routes.ts) | `NAV_ITEMS` (filtrado por `action` e `staffOnly`) e `APP_ROUTES` (conferido por `lib/routes-list.test.ts` contra o disco). Item novo de menu também entra no `MENU` de `e2e/context.spec.ts`. |

### 1.3 Dados, contratos, permissões e erros globais

- **Contratos compartilhados `.strict()`** em [`packages/core/src/contracts/`](../../packages/core/src/contracts): `accountants`, `entries`, `exports`, `imports`, `internal`, `period`, `reports`, `settings`, `support-access`, `usage`.
- **Ações já existentes em [`permissions.ts`](../../packages/core/src/permissions/permissions.ts)** (relevantes às próximas etapas):
  - `subscription:manage` — só `owner`.
  - `recurring:manage` — `owner` e `manager` (fora de `staff` e `accountant`).
  - `summary:weekly` — `owner`, e `manager` com permissão adicional `RECEBER_RESUMO_SEMANAL`.
  - `report:view` — `owner`, `manager` e `accountant`.
  - `export:full`, `tax:configure`, `support:grant`, `usage:view` — só `owner`.
- **Situação da conta** em [`panel-context.ts`](../../packages/core/src/access/panel-context.ts) (`accountAllows(status, role)`): `active` lê e escreve; `read_only` só lê; `canceled` só `owner` lê; `closed` ninguém acessa.
- **Cliente da API e cache**: [`browser-client.ts`](../../apps/web/lib/api/browser-client.ts) envia `X-Context`, trata `401` → `/login?next=` e `409 context_changed` (recarrega em leitura; em escrita preserva o formulário com mensagem fixa). Toda query de tenant usa [`tenantKey`](../../apps/web/lib/query/keys.ts) (nunca `["internal", ...]`).
- **SSR / streaming**: nunca usar `use cache` para dado de tenant; `useSuspenseQuery` renderiza após `useIsClient` com fronteira isolada ([`block-boundary.tsx`](../../apps/web/features/dashboard/block-boundary.tsx)).
- **Formatação**: `@/lib/format` (`formatCents`, `formatBRL`, `formatPermille`, `formatBusinessDate`, `formatInstant`). O painel nunca calcula dinheiro, percentual nem ordenação. Datas de negócio (`YYYY-MM-DD`) nunca passam por `new Date("YYYY-MM-DD")`.

### 1.4 Blocos reutilizáveis de tela, escrita, erro e celular

| Padrão / Componente | Onde mora | Comportamento atual |
|---|---|---|
| Fronteira de erro e skeleton por bloco | [`block-boundary.tsx`](../../apps/web/features/dashboard/block-boundary.tsx) | `QueryErrorResetBoundary` + `ErrorBoundary` + `Suspense`; nunca exibe mensagem bruta da exceção. |
| Bloco carregando / erro / conteúdo | [`parts.tsx`](../../apps/web/features/internal/parts.tsx) (`QueryBlock`, `Facts`, `Fact`, `MonthField`, `AlertMark`) | `dl` responsivo (`grid-cols-2 sm:grid-cols-3 lg:grid-cols-5`), alerta de borda vermelha (`border-destructive`, texto normal para contraste), botão "Tentar de novo". *(Hoje vive dentro de `features/internal/` — não importar entre features.)* |
| Aviso de somente leitura | [`read-only-notice.tsx`](../../apps/web/features/settings/shared/read-only-notice.tsx) | `role="note"`, fundo `bg-muted`, usado quando usuário só consulta. |
| Selo de situação | [`status-badge.tsx`](../../apps/web/features/settings/shared/status-badge.tsx) | `Badge` neutro (`secondary` / `outline`), mantendo contraste AA. |
| Entrada de dinheiro e formulário | [`money-input.tsx`](../../apps/web/components/money-input.tsx) e [`entry-form-fields.tsx`](../../apps/web/features/entries/entry-form-fields.tsx) | `MoneyInput` emite centavos inteiros (sem `float`, trata colagem com `parseBRLInput`); `Field` + `NativeSelect`. |
| Escrita segura e idempotência | [`entry-create-form.tsx`](../../apps/web/features/entries/entry-create-form.tsx), [`support-access-screen.tsx`](../../apps/web/features/settings/support-access/support-access-screen.tsx), [`tax-settings-form.tsx`](../../apps/web/features/settings/tax/tax-settings-form.tsx) | Trava síncrona `useRef` contra duplo envio; `clientRequestId` (UUID v4) preservado em erro de rede, 5xx e 409 `already_submitted`; mapas exaustivos de erro por código ([`settings-errors.ts`](../../apps/web/features/settings/shared/settings-errors.ts), [`member-labels.ts`](../../apps/web/features/settings/members/member-labels.ts)). |
| Conflito de edição | [`stale-notice.tsx`](../../apps/web/features/entries/stale-notice.tsx) | Tratamento de `409 entry_stale` com botão "Recarregar". |
| Tabela desktop ↔ cartões celular | [`dre-table.tsx`](../../apps/web/features/dre/dre-table.tsx), [`exports-screen.tsx`](../../apps/web/features/exports/exports-screen.tsx), [`entry-card.tsx`](../../apps/web/features/entries/entry-card.tsx) | `hidden md:block` para tabela e `ul.md:hidden` com cartões (`min-w-0`, `break-words`, `tabular-nums`, sem rolagem horizontal). |
| Gráfico + tabela acessível | [`chart-table.tsx`](../../apps/web/features/dashboard/chart-table.tsx) | `ChartFrame` com `Tabs` "Gráfico \| Tabela", recebendo células já formatadas. |
| Job assíncrono + download seguro | [`exports-screen.tsx`](../../apps/web/features/exports/exports-screen.tsx) e [`export-notifier.tsx`](../../apps/web/features/exports/export-notifier.tsx) | Polling enquanto pendente (`queued`/`generating`), aviso apenas na transição para `ready`/`failed`, link temporário via `POST .../:id/link` (1 h, nunca cacheado nem com `X-Context`). |
| Visão restrita | [`import-summary.tsx`](../../apps/web/features/imports/import-summary.tsx), [`dre-table.tsx`](../../apps/web/features/dre/dre-table.tsx), [`query-quota-banner.tsx`](../../apps/web/features/dashboard/query-quota-banner.tsx) | Evita chamadas inúteis sem permissão; rótulos fixos `"Pessoal (restrito)"` e `"Dedução (restrita)"` ([`reports.ts`](../../packages/core/src/contracts/reports.ts)); indicador de folha só renderiza se vier na resposta. |
| Perfil do usuário | [`profile-view.tsx`](../../apps/web/features/profile/profile-view.tsx) | Seções empilhadas (`max-w-xl`), `Feedback` (`role="alert"` / `role="status"`), chave `PROFILE_KEY` (não `tenantKey`). |
| Índice de configurações | [`settings-pages.tsx`](../../apps/web/features/settings/settings-pages.tsx) | Grade `sm:grid-cols-2` filtrada por `allowedActions`. |
| Páginas globais de erro | [`error.tsx`](../../apps/web/app/error.tsx) e [`not-found.tsx`](../../apps/web/app/not-found.tsx) | Mensagem genérica + "Tentar de novo" / "Voltar ao início". |

---

## 2. Reaproveitamento para F9 (Assinatura, plano, teste e encerramento — RF37)

- **[Requisito aprovado]** (`RF37`, [`painel.md`](painel.md)): só o Dono vê e gerencia a assinatura e os valores cobrados (`RF37.Obs1`); conta em `read_only` mantém painel consultável e volta a lançar ao contratar (`RF37.Obs2`, `RF37.CA01`); `canceled` mantém leitura e exportação completa por 90 dias, reversível antes de `closed` (`RF37.R6`, `RF37.Obs4`, `RF37.Obs5`, `RF37.CA02`, `RF37.CA03`); mudança para cima imediata e para baixo no próximo ciclo bloqueando se exceder limites (`RF37.CA04`); dados de cartão ficam exclusivamente no provedor de pagamento (`RF37.R4`).
- **[Requisito aprovado]** (**Pendência `E14b-7` a tratar no planejamento da F9**): hoje o canal do WhatsApp não recusa conta `read_only` ou `canceled` ([`andamento.md`](andamento.md), seção 5). Na `F9`, o planejamento deve unificar a regra de `read_only`/`canceled` no painel, canal, importações e automações para cumprir `RF37.Obs2` e `RF37.Obs3` (guardar mensagens recebidas sem gerar lançamentos e testar reativação). *Nota:* [`pendencias.md`](pendencias.md) aponta `E14b-7` para a F11, divergindo de `RF37` e de [`divisao-ias.md`](divisao-ias.md).
- **[Código existente]**: ação `subscription:manage` (só `owner`), `accountAllows` e `AccountBanner`, `POST /api/exports` com `content: "full"` (`export:full`), `exports-screen.tsx`, `SettingsIndex`, `PageGuard`, `AlertDialog`, `Card`, `Badge`/`StatusBadge`, `NativeSelect`, `Textarea`.
- **[Sugestão técnica]** — **rota e composição**:
  - Nova rota `/configuracoes/assinatura` (card em `SettingsIndex` e entrada em `APP_ROUTES`), protegida por `PageGuard action="subscription:manage"`.
  - Evoluir `AccountBanner` para incluir `<Link>` para `/configuracoes/assinatura` só quando `userRole === "owner"` e, se vier da API, exibir o prazo do teste ou a data limite dos 90 dias.
  - Resumo da assinatura com `Card` + lista de fatos no padrão visual de `Facts`/`Fact` (sem importar de `features/internal/` — manter local até extração aprovada) + `Badge`/`StatusBadge`.
  - Troca de plano/ciclo com grade de `Card` ou `NativeSelect`, exibindo preços e limites enviados pelo servidor (zero cálculo de preço/desconto no front).
  - `AlertDialog` para confirmar downgrade agendado, cancelamento (motivo `RF37.R5` em `NativeSelect` + texto opcional em `Textarea`) e reversão do cancelamento.
  - Botão "Exportar todos os dados" reaproveitando o fluxo de exportação `content: "full"` ([`exports-screen.tsx`](../../apps/web/features/exports/exports-screen.tsx)).
  - Histórico de faturas/cobranças no padrão tabela desktop (`hidden md:block`) + cartões celular (`md:hidden`).
  - Trava síncrona `useRef` + chave de tentativa (`clientRequestId`) em ações de troca, cancelamento e reversão.
- **Estados restritos**:
  - Gerente, lançador e contador: `RequireAction` bloqueia a rota e o card não aparece em `/configuracoes`.
  - `read_only`: mantém acesso à tela de assinatura para regularizar/contratar; demais escritas permanecem bloqueadas.
  - `canceled` (só `owner`): exibe data limite de 90 dias, reversão de cancelamento e exportação completa.
  - `closed`: já bloqueado por `accountAllows`; não abre `(app)`.
  - `owner_no_unit`: permanece em `/acesso-restrito` ([`restricted-notice.tsx`](../../apps/web/components/restricted-notice.tsx)). **[Decisão dos sócios]** / desenho da F9: avaliar se o modo restrito deve exibir situação da assinatura ou link para regularização.
- **Erros**: mapa exaustivo por código — `403`, `422` de downgrade com limites excedidos (mostrando exatamente quantas unidades/usuários precisam ser ajustados, `RF37.CA04`), `409` de estado/concorrência, `503`/provedor indisponível (preservando o formulário), `status 0` offline.
- **Celular**: planos empilhados em 1 coluna; faturas em lista de cartões; botões e `AlertDialog` com alvos de 44 px (`pointer-coarse:`).

---

## 3. Reaproveitamento para F11 (PDF do fechamento mensal e Perguntas em linguagem natural)

### 3.1 F11a · Fechamento mensal em PDF (`RF28`)

- **[Requisito aprovado]** (`RF28`, DD-53): mesmo conteúdo e mesmas permissões da DRE na tela (`RF28.CA01`, `RF28.CA02`); cabeçalho com empresa, unidades, mês, data/hora de emissão e aviso `"Relatório gerencial, sem valor fiscal"` (`RF28.Obs2`); folha consolidada como `"Pessoal (restrito)"` para quem não vê sensíveis (`RF28.Obs4`, `RF28.CA02`); lista dos PDFs gerados por mês e unidade (`RF28`, Pesquisa). Envio automático por e-mail no dia 1 (`RF34.Obs4`) depende do e-mail real (`F8`).
- **[Código existente]**: [`dre-screen.tsx`](../../apps/web/features/dre/dre-screen.tsx), [`dre-table.tsx`](../../apps/web/features/dre/dre-table.tsx), [`reports.ts`](../../packages/core/src/contracts/reports.ts) (`dreReportSchema`, `DRE_RESTRICTED_PAYROLL_LABEL`, `DRE_RESTRICTED_DEDUCTION_LABEL`), padrão assíncrono de [`exports-screen.tsx`](../../apps/web/features/exports/exports-screen.tsx) e [`export-notifier.tsx`](../../apps/web/features/exports/export-notifier.tsx), e [`exports.ts`](../../packages/core/src/contracts/exports.ts).
- **[Sugestão técnica]**:
  - Botão "Gerar PDF" na própria `DreView` (mantendo `month`, `unitIds` e `detail` da URL).
  - Lista de PDFs gerados no mesmo padrão de `ExportsTable` (`hidden md:block`) + `ExportCard` (`md:hidden`), com polling de 3 s só enquanto houver item `queued`/`generating`.
  - Download apenas por link temporário (`POST .../:id/link`), sem cachear a URL nem enviar `X-Context`, com chave `clientRequestId` queimada em falha definitiva (`503 queue_unavailable` ou item `failed`).
  - Opcional: aviso de PDF pronto na casca seguindo o molde de `ExportNotice` (anuncia só a transição).
- **Estados restritos**:
  - Gerente sem `VER_FOLHA`: API gera o PDF com `"Pessoal (restrito)"` / `"Dedução (restrita)"`, sem nome de categoria nem `children`; seguir também o que for decidido em `F4-1` e `F12-4`.
  - Contador: tem `report:view` e lê folha no MVP — pode gerar e baixar.
  - Lançador: bloqueado por `report:view`.
  - `read_only` e `canceled` (dono): manter liberado como leitura/exportação (mesmo critério de DD-42), a confirmar no contrato.
- **Erros**: mapa exaustivo (`forbidden`, `generation_failed`, `410` link expirado, `503 queue_unavailable`, `429`/limite se houver, `status 0` offline).
- **Celular**: botão com `pointer-coarse:min-h-11`, lista de PDFs em cartões sem rolagem horizontal, situação visível em texto (sem depender de hover).

### 3.2 F11b · Perguntas em linguagem natural (`RF30`)

- **[Requisito aprovado]** (`RF30`, DD-53, matriz 2.3 de [`../requisitos.md`](../requisitos.md)):
  - **O contador pode perguntar sobre os dados no painel** — linha `"Ver dashboard, DRE e perguntar sobre os dados"` da seção 2.3 de [`../requisitos.md`](../requisitos.md): Dono = Sim, Gerente = Suas unidades, Lançador = Não, **Contador = Sim**.
  - Limite de 500 caracteres; a IA só escolhe e parametriza consultas do `RF20` (até 3 encadeadas) e o banco calcula (`RF30.R1`).
  - Resposta exibe números calculados, parâmetros usados e link para a tela com filtros aplicados (`RF30.R2`).
  - Mesmas permissões do `RF20` e `RF06` (`RF30.Obs1`, `RF30.CA02`); perguntas não cobertas respondem `"Ainda não sei responder isso com os dados do sistema"` com sugestões, sem nenhum número (`RF30.Obs2`, `RF30.CA03`).
  - Histórico de 90 dias do próprio usuário, que pode limpá-lo (`RF30.Obs3`, Exclusão).
  - Sem cota no painel para o Dono (`RF30.Obs4`).
- **[Código existente]**: `report:view` (já cobre `owner`, `manager` e `accountant`), `ChartFrame` ([`chart-table.tsx`](../../apps/web/features/dashboard/chart-table.tsx)), `BlockBoundary`, `useIsClient`, `Textarea`, `Card`, `AlertDialog`, parsers/serializadores de URL de `/lancamentos`, `/dashboard` e `/dre`.
- **[Sugestão técnica]**:
  - Nova rota `/perguntas` em `NAV_ITEMS` (ação `report:view`), `APP_ROUTES` e `MENU` de `e2e/context.spec.ts`.
  - Caixa de pergunta com `Textarea` + contador de 500 caracteres + trava síncrona `useRef` + `clientRequestId`.
  - Renderizar respostas com gráfico/tabela via `ChartFrame` (alternador "Gráfico \| Tabela", células já formatadas pela API).
  - Exibir parâmetros usados (período, unidades) no padrão visual `Facts`/`Fact` e `<Link className={buttonVariants({ variant: "outline", size: "sm" })}>` apontando para `/lancamentos`, `/dashboard` ou `/dre` com filtros na URL.
  - Histórico em `BlockBoundary` + `useIsClient`, com `AlertDialog` para confirmar "Limpar histórico".
  - Botões/chips (`variant="outline"`) com sugestões de perguntas no estado vazio e após recusa `not_supported`.
  - Chave de query com `tenantKey` (trocar de empresa/unidade nunca reaproveita respostas nem histórico em cache).
- **Estados restritos**:
  - Lançador: bloqueado por `report:view`.
  - Gerente sem `VER_FOLHA` perguntando folha (`RF30.CA02`): recusa por permissão, sem exibir nenhum número.
  - Gerente com unidades parciais: recorte aplicado na API; respeitar também o que for decidido em `F4-1` e `F12-4`.
  - Pergunta fora do financeiro ou não coberta (`RF30.CA03`): nenhum número exibido.
  - Texto da pergunta e da resposta sempre renderizados como texto puro (nunca HTML).
- **Erros**: validação (vazia, > 500 caracteres), `403`, `429`/indisponibilidade da IA (`503`), falha de rede preservando o texto digitado.
- **Celular**: `ChartFrame` com aba Tabela legível em 360 px sem rolagem horizontal; histórico em lista de cartões (`break-words`); campo e botões com `pointer-coarse:min-h-11`.

---

## 4. Reaproveitamento para E13a e E13b

### 4.1 E13a · Lançamentos recorrentes (`RF33`)

- **[Requisito aprovado]** (`RF33`, DD-53): atores Dono e Gerente (sem categorias sensíveis para Gerente salvo `VER_FOLHA`, `RF33.Obs1`); tipos `FIXO` (valor obrigatório, pode ter lançamento automático) e `VARIAVEL` (valor vazio, nunca automático, `RF33.R1`, `RF33.R3`); dia 1–31 ajustado para o último dia em meses mais curtos (`RF33.R2`, `RF33.CA02`); sem exclusão física — encerra mantendo lançamentos já gerados (`RF33`, Exclusão); edição de valor/dia vale a partir do próximo mês (`RF33`, Alteração); sugestões automáticas no painel, nunca por mensagem (`RF33.Obs2`); variáveis sem lançamento no mês aparecem de forma informativa na DRE e no resumo semanal (`RF33.Obs3`, `RF33.CA03`).
- **[Código existente]**: ação `recurring:manage` (já existe para `owner` e `manager`, negada a `staff` e `accountant`), `useCatalogMutation` ([`use-catalog-mutation.ts`](../../apps/web/features/settings/shared/use-catalog-mutation.ts)), `SettingsIndex`, `MoneyInput`, `Field`/`NativeSelect`, `StatusBadge`, `ReadOnlyNotice`, `Sheet`/`Dialog`, `AlertDialog`, e bloco `"Sem lançamento este mês"` já presente em [`dre-screen.tsx`](../../apps/web/features/dre/dre-screen.tsx#L53-L65) (`report.recurringMissing`).
- **[Sugestão técnica]**:
  - Nova rota `/configuracoes/recorrentes` (novo card em `CARDS` de [`settings-pages.tsx`](../../apps/web/features/settings/settings-pages.tsx) e entrada em `APP_ROUTES`), protegida por `PageGuard action="recurring:manage"`.
  - Lista no padrão `hidden md:block` (tabela) + `md:hidden` (cartões), com status (`Ativa` / `Pausada` / `Encerrada`), selo `Automático` só para `FIXO`, e coluna/campo de próximo lançamento previsto.
  - Formulário em `Sheet`/`Dialog` com `Field` + `NativeSelect`, exibindo `MoneyInput` e checkbox `Lançar automaticamente` somente quando tipo = `FIXO`, e nota fixa "Alterar valor ou dia vale a partir do próximo mês".
  - `AlertDialog` para confirmar **encerramento** (nunca exclusão física).
  - Faixa/card de sugestões do `RF33.Obs2` no topo da tela, com ações de "Acompanhar" (abre o formulário pré-preenchido) e "Dispensar".
  - Invalidar `tenantKey(ctx, "settings", "recurring")` e `"reports"` após mutações que afetem a DRE.
- **Estados restritos**:
  - Gerente sem `VER_FOLHA`: não vê nem cria recorrência em categoria sensível (filtro na API).
  - Conta `read_only`: exibe `ReadOnlyNotice` e oculta ações de criar/editar/pausar/encerrar.
  - Lançador e contador: bloqueados por `recurring:manage`.
- **Erros**: mapa exaustivo (`validation` por campo — dia fora de 1–31, valor obrigatório em `FIXO`, fim anterior ao início, categoria sensível negada — `403`, `409`, `account_read_only`, rede).
- **Celular**: cartões empilhados sem rolagem horizontal; formulário em `Sheet` com alvos `pointer-coarse:`.

### 4.2 E13b · Resumo semanal e alertas por exceção (`RF34`)

- **[Requisito aprovado]** (`RF34`, DD-53): disponível para Dono e quem tem `RECEBER_RESUMO_SEMANAL`, exigindo consentimento ativo (`"parar"`, `RF34.R1`, `RF34.CA02`); 4 tipos de alerta (`ALTA_PRECO_INSUMO`, `CATEGORIA_ACIMA_DO_PADRAO`, `QUEDA_DE_MARGEM`, `PESO_DOS_APLICATIVOS`, `RF34.R2`); canais `WHATSAPP`, `EMAIL` ou `AMBOS`; padrão segunda às 8h; cada colaborador ajusta as próprias preferências no perfil e o Dono ajusta as de todos (`RF34`, Alteração); histórico de envios no painel (`RF34`, Pesquisa); gerente recebe só suas unidades e sem folha (`RF34.Obs3`, `RF34.CA01`); até a E10, envio real fora de 24 h depende dos modelos da Meta (`RF34.Obs1`, [`canal-whatsapp.md`](canal-whatsapp.md)).
- **[Código existente]**: ação `summary:weekly` (`owner` e `manager` com `RECEBER_RESUMO_SEMANAL`), `PERMISSION_LABELS.RECEBER_RESUMO_SEMANAL` em [`member-labels.ts`](../../apps/web/features/settings/members/member-labels.ts), [`profile-view.tsx`](../../apps/web/features/profile/profile-view.tsx) (`Feedback`, seções empilhadas `max-w-xl`), `Checkbox`, `NativeSelect`, `Badge`, `ReadOnlyNotice`, padrão de tabela/cartões de [`exports-screen.tsx`](../../apps/web/features/exports/exports-screen.tsx).
- **[Sugestão técnica]** — dois pontos de entrada:
  1. **Perfil (`/perfil`)**: nova seção em `ProfileView` para ajustar as próprias preferências (dia, horário, canal, resumo e tipos de alerta), visível para quem é elegível (por empresa quando o usuário tiver múltiplas).
  2. **Gestão do Dono e histórico (`/configuracoes/resumo-e-alertas` ou seção em colaboradores)**: lista colaboradores elegíveis para o Dono ajustar, mais tabela/cartões do histórico de resumos e alertas enviados.
  - Exibir aviso informativo enquanto `deliveryMode` estiver em modo log (antes da E10/Meta).
  - Trava síncrona `useRef` em todos os botões de salvar.
- **Estados restritos**:
  - Quem não tem `summary:weekly` (nem é `owner`): seção não aparece / rota bloqueada.
  - Quem mandou `"parar"` no WhatsApp (`RF34.CA02`): opção de WhatsApp bloqueada com aviso de consentimento inativo (sem permitir forçar envio).
  - Gerente: nota clara de que o resumo traz só suas unidades e sem folha.
  - Conta `read_only`: exibe `ReadOnlyNotice` e bloqueia alterações (alinhar na F9 se preferências seguem bloqueadas em `read_only`).
- **Erros**: `403`, `422` (dia/hora/canal inválido, sem telefone ou e-mail para o canal escolhido, consentimento revogado), rede preservando seleções locais.
- **Celular**: formulário em coluna única (`max-w-xl`), checkboxes com `pointer-coarse:size-6`, histórico em cartões sem rolagem horizontal.

---

## 5. Identidade visual F0-1

### 5.1 Decisões dos sócios (pendentes)

Todos os itens abaixo são **[Decisão dos sócios]** (pendência `F0-1` em [`andamento.md`](andamento.md) e [`pendencias.md`](pendencias.md)):

1. **Nome oficial e nome curto** (para `<title>`, PWA `name`/`short_name`, iOS, offline, e-mails e PDFs).
2. **Símbolo / logotipo** (versão completa, ícone quadrado 512×512 e versão `maskable` com margem segura para Android).
3. **Paleta de cores** (claro e escuro — ou confirmar se o lançamento sai apenas no claro): `primary`, `background`, `foreground`, `muted`, `accent`, `border`, `ring`, `destructive` (mantendo contraste WCAG AA) e série de gráficos (`--chart-1` a `--chart-5`).
4. **Cores do PWA/navegador**: `THEME_COLOR`, `BACKGROUND_COLOR`, `ICON_BG`, `ICON_FG`.
5. **Tipografia**: manter pilha do sistema (zero download no build) ou definir fonte (e estratégia compatível com CSP/offline).
6. **Contatos e institucional**: endereço real para `SUPPORT_EMAIL` (hoje `suporte@provisorio.com`), nome de remetente dos e-mails/PDFs e texto/versões finais dos Termos e Privacidade (`LEGAL_VERSIONS`).

### 5.2 Inventário exato dos pontos de troca no código (**[Código existente]**)

- **Fonte central de identidade**:
  - [`app-identity.ts`](../../apps/web/lib/app-identity.ts) (`APP_NAME`, `APP_SHORT_NAME`, `THEME_COLOR`, `BACKGROUND_COLOR`, `ICON_BG`, `ICON_FG`, `ICONS`), consumida por [`layout.tsx`](../../apps/web/app/layout.tsx) e [`manifest.ts`](../../apps/web/app/manifest.ts).
- **Tokens visuais**:
  - [`globals.css`](../../apps/web/app/globals.css) (`:root`, `.dark`, `--font-sans`, `--chart-1..5`, `--radius`, `--sidebar-*`).
- **Ícones e offline**:
  - [`icon.svg`](../../apps/web/assets/icon.svg) → gera os PNGs de `apps/web/public/icons/` via [`generate-icons.mjs`](../../apps/web/scripts/generate-icons.mjs) (não roda no build; os PNGs vão para o git).
  - [`offline.html`](../../apps/web/public/offline.html) (duplica nome e cores estáticos).
  - [`sw.js`](../../apps/web/public/sw.js): incrementar `VERSION` sempre que `offline.html` ou `icon-192.png` mudar.
- **Suporte**:
  - [`support.ts`](../../apps/web/lib/support.ts) (`SUPPORT_EMAIL`).
- **Ocorrências chumbadas de `"Finanças para restaurantes"` fora de `app-identity.ts`** (**[Sugestão técnica]**: centralizar em `app-identity.ts` ao executar a F0-1):
  - Casca/layouts (2): [`app-shell.tsx`](../../apps/web/components/app-shell.tsx#L110) e [`app/(restricted)/layout.tsx`](../../apps/web/app/(restricted)/layout.tsx#L11). *(No `/interno`, o cabeçalho já exibe `"Painel interno"`.)*
  - `metadata.title` (18 arquivos):
    - `(app)`: [`bem-vindo`](../../apps/web/app/(app)/bem-vindo/page.tsx), [`acesso-do-suporte`](../../apps/web/app/(app)/configuracoes/acesso-do-suporte/page.tsx), [`imposto`](../../apps/web/app/(app)/configuracoes/imposto/page.tsx), [`dashboard`](../../apps/web/app/(app)/dashboard/page.tsx), [`dre`](../../apps/web/app/(app)/dre/page.tsx), [`empresas`](../../apps/web/app/(app)/empresas/page.tsx), [`nova-empresa`](../../apps/web/app/(app)/nova-empresa/page.tsx), [`perfil`](../../apps/web/app/(app)/perfil/page.tsx).
    - `(internal)`: [`interno/layout.tsx`](../../apps/web/app/(internal)/interno/layout.tsx), [`interno/ativar`](../../apps/web/app/(internal)/interno/ativar/page.tsx).
    - `(public)`: [`cadastro`](../../apps/web/app/(public)/cadastro/page.tsx), [`login`](../../apps/web/app/(public)/login/page.tsx), [`privacidade`](../../apps/web/app/(public)/privacidade/page.tsx), [`recuperar-senha`](../../apps/web/app/(public)/recuperar-senha/page.tsx), [`redefinir-senha`](../../apps/web/app/(public)/redefinir-senha/page.tsx), [`termos`](../../apps/web/app/(public)/termos/page.tsx).
    - `(restricted)`: [`acesso-restrito`](../../apps/web/app/(restricted)/acesso-restrito/page.tsx), [`acesso-restrito/nova-empresa`](../../apps/web/app/(restricted)/acesso-restrito/nova-empresa/page.tsx).
  - Testes E2E (2): [`pwa.spec.ts`](../../apps/web/e2e/pwa.spec.ts) (`line 46`) e [`smoke.spec.ts`](../../apps/web/e2e/smoke.spec.ts) (`line 26`).

---

## 6. Necessidades de dados e contratos sugeridos

> **Aviso:** todos os caminhos HTTP e formatos de payload marcados como **[Sugestão técnica]** abaixo **não são contratos aprovados**. Os contratos definitivos serão fechados em `packages/core/src/contracts/` durante o planejamento e aprovação de cada etapa.

### F9 · Assinatura (`RF37`) — só `owner` (`subscription:manage`)

- **[Código existente]**: `context.accountStatus` e `context.role` em `GET /api/me` ([`me-contract.ts`](../../apps/web/lib/api/me-contract.ts)); exportação completa via `POST /api/exports` com `content: "full"` ([`exports.ts`](../../packages/core/src/contracts/exports.ts)).
- **[Sugestão técnica]** (a fechar no plano da F9):
  - **Leitura da assinatura** (ex.: `GET /api/subscription`): `accountStatus`, `trialEndsAt`, `dataAvailableUntil` (90 dias em `canceled`), `plan` (`trial` | `essential` | `professional` | `founder`), `billingCycle` (`monthly` | `annual` | `null`), `contractedUnits`, `paymentStatus` (`up_to_date` | `pending` | `overdue` | `null`), `nextBillingOn` (`YYYY-MM-DD | null`), rótulo não sensível do meio de pagamento, uso atual vs. limites do plano, catálogo de planos (valores P03 isolados no backend, centavos inteiros), mudança agendada e cancelamento registrado (`requestedAt`, `requestedBy`, `reason`, `reasonText`).
  - **Histórico de cobranças** (ex.: `GET /api/subscription/invoices`): `id`, data (`YYYY-MM-DD`), valor em centavos, situação, plano/ciclo e link de fatura/comprovante se o provedor fornecer.
  - **Mutações** (com `clientRequestId`): troca de plano/ciclo/unidades (em `422`, retornar detalhe estruturado dos limites excedidos para `RF37.CA04`), cancelamento (`reason` + texto opcional) e reversão do cancelamento.
  - **Opcional no `/api/me`**: data resumida para o `AccountBanner` (só quando `owner`), se desejado exibir contagem regressiva.

### F11a · PDF do fechamento mensal (`RF28`) — `report:view`

- **[Código existente]**: `GET /api/reports/dre` ([`reports.ts`](../../packages/core/src/contracts/reports.ts)) com `month`, `unitIds`, `detail`, `lines`, `recurringMissing`, `estimatedTax?`. Padrão de link temporário em [`exports.ts`](../../packages/core/src/contracts/exports.ts) (`url`, `expiresAt`).
- **[Sugestão técnica]** (a fechar no plano da F11):
  - **Criar job de PDF** (ex.: `POST /api/reports/dre/pdf`): entrada `{ month, unitIds, detail, clientRequestId }`; retorno com item de job (`id`, `status`: `queued` | `generating` | `ready` | `failed`, `errorCode`, `createdAt`, `finishedAt`, `available`).
  - **Listar PDFs gerados** (ex.: `GET /api/reports/dre/pdf`): filtros por mês e unidade (`RF28`, Pesquisa), trazendo `month`, unidades, `detail`, `createdAt`, `status`, `errorCode`, `available`, `fileSize`.
  - **Link temporário** (ex.: `POST /api/reports/dre/pdf/:id/link`): mesmo formato de [`exportLinkResponseSchema`](../../packages/core/src/contracts/exports.ts#L45-L47).

### F11b · Perguntas em linguagem natural (`RF30`) — `report:view` (`owner`, `manager`, `accountant`)

- **[Código existente]**: consultas parametrizadas do `RF20` no backend (`E12`) e permissão `report:view` incluindo `accountant` (matriz 2.3 de [`../requisitos.md`](../requisitos.md)).
- **[Sugestão técnica]** (a fechar no plano da F11):
  - **Enviar pergunta** (ex.: `POST /api/ask`): entrada `{ question (1..500), unitIds?, clientRequestId }`; resposta discriminada:
    - `answered`: `id`, `answerText`, `queriesExecuted` (até 3: nome da consulta + parâmetros usados), blocos de tabela/gráfico compatíveis com `ChartFrame` (células formatadas ou valores do banco sem cálculo no cliente) e links tipados com filtros para `/lancamentos`, `/dashboard` ou `/dre`.
    - `refused_permission`: código fixo, **sem números**.
    - `not_supported` / `out_of_scope`: código fixo + `suggestions` (strings), **sem números**.
  - **Histórico** (ex.: `GET /api/ask/history`): últimos 90 dias do próprio usuário, paginação por cursor.
  - **Limpar histórico** (ex.: `DELETE /api/ask/history`): apaga apenas o histórico do próprio usuário.

### E13a · Recorrências (`RF33`) — `recurring:manage` (`owner` e `manager`)

- **[Código existente]**: `recurringMissing` em `GET /api/reports/dre` ([`reports.ts`](../../packages/core/src/contracts/reports.ts)); opções de unidade/categoria/fornecedor/forma em `GET /api/entries/options` (a confirmar filtragem para quem não vê folha).
- **[Sugestão técnica]** (a fechar no plano da E13a):
  - **Listar recorrências** (ex.: `GET /api/settings/recurring`): `id`, `description`, `unitId`/`unitName`, `categoryId`/`categoryName`, `supplierId`/`supplierName?`, `paymentMethodId`/`paymentMethodName?`, `valueKind` (`fixed` | `variable`), `amountCents` (`null` se `variable`), `dayOfMonth` (1–31), `autoPost`, `startMonth`, `endMonth`, `status` (`active` | `paused` | `ended`), `nextExpectedOn` (`YYYY-MM-DD | null`), `effectiveFromMonth` (quando houver edição agendada). Filtrar categorias sensíveis na API.
  - **Sugestões** (ex.: `GET /api/settings/recurring/suggestions`): `supplierId`/`supplierName`, `categoryId`/`categoryName`, unidade/dia/tipo/valor sugeridos e meses detectados.
  - **Mutações**: criar, editar (valendo no próximo mês), pausar/retomar, encerrar (sem exclusão física) e dispensar sugestão.

### E13b · Resumo semanal e alertas (`RF34`) — `summary:weekly` / `owner`

- **[Código existente]**: ação `summary:weekly` e permissão adicional `RECEBER_RESUMO_SEMANAL` ([`permissions.ts`](../../packages/core/src/permissions/permissions.ts), [`member-labels.ts`](../../apps/web/features/settings/members/member-labels.ts)).
- **[Sugestão técnica]** (a fechar no plano da E13b):
  - **Próprias preferências** (ex.: `GET`/`PUT` ou `PATCH /api/profile/notifications`, com escopo de empresa): `eligible`, `whatsappOptIn` (falso após `"parar"`), `hasEmail`, `hasPhone`, `weeklySummaryEnabled`, `weeklySummaryDay` (0–6), `weeklySummaryTime` (`HH:mm`), `alertsEnabled`, `alertKinds` (`ALTA_PRECO_INSUMO`, `CATEGORIA_ACIMA_DO_PADRAO`, `QUEDA_DE_MARGEM`, `PESO_DOS_APLICATIVOS`), `channel` (`whatsapp` | `email` | `both`), `deliveryMode` (ex.: modo log antes da E10).
  - **Gestão pelo Dono** (ex.: `GET /api/settings/notifications/members` e `PATCH .../:membershipId`): apenas elegíveis (`owner` e quem tem `RECEBER_RESUMO_SEMANAL`), com `displayName`, `role`, `whatsappOptIn` e preferências atuais.
  - **Histórico de envios** (ex.: `GET /api/notifications/history`): cursor, período, `id`, `sentAt`, `kind`, `channel`, `recipientName`, `status` (`queued` | `sent` | `failed` | `logged` | `skipped_opt_out`) e prévia textual gerada a partir do banco.

---

## 7. Decisões técnicas ainda pendentes

| Tema | Tipo | Onde afeta | O que precisa ser decidido |
|---|---|---|---|
| Reaproveitar `Facts`/`Fact` e `QueryBlock` fora de `features/internal/` | **[Sugestão técnica]** | F9, F11, E13 | Não foram extraídos agora. Definir no primeiro plano que reutilizá-los se sobem para `apps/web/components/` (mantendo a regra de não importar entre features). |
| Dedução indireta de folha e receita (`F4-1`, `F12-4`) | **[Decisão dos sócios]** | F11 (PDF e Perguntas) | Política de visibilidade para gerente sem `VER_FOLHA` e gerente com unidade parcial (ver [`pendencias.md`](pendencias.md) e [`andamento.md`](andamento.md)). |
| Fila/lista de PDFs da DRE (`RF28`) | **[Sugestão técnica]** | F11a | Reaproveitar a infraestrutura/tabela de `exports` ou manter recurso e tela de histórico próprios na `/dre`. |
| Escopo de `read_only` e `canceled` (`E14b-7`) | **[Requisito aprovado]** / alinhamento | F9, E13 | Garantir regra única entre painel, canal WhatsApp, importações e automações; corrigir a referência de [`pendencias.md`](pendencias.md) (que aponta `E14b-7` para F11). |
| Tela `/acesso-restrito` vs. assinatura | **[Decisão dos sócios]** / desenho | F9 | Definir se `owner_no_unit` vê situação da assinatura/CTA para regularizar ou só reativação de unidade e criação de outra empresa. |
| Biblioteca de PDF (`RF28`) | **[Sugestão técnica]** | F11a | Escolher no desenho da F11 (sem adicionar dependência sem aprovação do Luís, conforme [`painel.md`](painel.md)). |
| Preços, limites, duração do teste e provedor de pagamento (`P03`) | **[Decisão dos sócios]** | F9 | Seguir isolado em configuração única até definição definitiva (DN-11). |
| Preferências de `RF34` para usuário em múltiplas empresas | **[Sugestão técnica]** | E13b | Definir se `/perfil` edita por empresa ativa (`X-Context`) ou lista todas as empresas elegíveis do usuário. |
| Identidade visual (`F0-1`) e centralização do nome | **[Decisão dos sócios]** | Todo o painel, PWA, e-mails, PDFs | Fechar as 6 decisões da seção 5.1 e substituir os 18 arquivos de `metadata.title`, 2 layouts/casca e 2 specs E2E usando [`app-identity.ts`](../../apps/web/lib/app-identity.ts). |
| Limite/comportamento de `read_only` para `RF30` e `RF34` | **[Sugestão técnica]** | F11b, E13b | Confirmar se `RF30` (leitura) segue livre em `read_only`/`canceled` (dono) e se alteração de preferências em `RF34` fica bloqueada em `read_only`. |
