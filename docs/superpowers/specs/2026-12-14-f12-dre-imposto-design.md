# F12 — DRE na tela e imposto estimado (desenho)

> Etapa F12 do painel (`docs/planos/painel.md`). Plano: `docs/superpowers/plans/2026-12-14-f12-dre-imposto.md`. Este desenho **cita** RF, CA e DD de
> `docs/requisitos.md` e `docs/decisoes.md`; regra nova entra antes lá (Tarefa A1).

## 1. Contexto e porquê

A F12 é a última funcionalidade de produto do painel no MVP que não depende da Meta nem da
cobrança. Ela entrega o RF28 (DRE gerencial na tela; PDF fica na v1.1, DD-11) e o RF39 (imposto
estimado por regime, DD-05), e fecha a pendência F4-3 (cartão do imposto no dashboard, DD-41).
Para o dono, a DRE é a visão "fechei o mês com quanto?". O imposto estimado diz "quanto devo
separar de imposto", sempre como **estimativa gerencial** (RF39.R7). Somos aliados do contador e
não fazemos apuração.

**O que já existe** e muda o tamanho da etapa:
- O cálculo puro é `estimateTax`, `validateTaxSettings` e `TAX_DISCLAIMER`, em `packages/core/src/tax/tax.ts`. É mensal, usa a regra vigente no último dia do mês e tem cinco tipos de fórmula.
- No banco já existem `tax_settings` (por empresa, com RLS) e `tax_rules` (global, só SELECT para `app`), criadas na migration 0010. Também existe `createTaxRepo` (`packages/db/src/tax-repo.ts`), com `loadSettings`, `loadRules` e `saveSettings`, que grava em `audit_log`. **Nada disso está ligado na API, e `tax_rules` está vazia.**
- `categories.dre_group` já existe, com os 11 grupos e `DRE_GROUP_LABELS` em `packages/core/src/reports/indicators.ts`. O `reportReader` (`packages/db/src/report-reader.ts`) faz `periodSums`, e o `computeIndicators` define o Resultado (`gross − (fees + dedução) − operacionais`).
- O contrato `dashboardSummarySchema.estimatedTax` está reservado e nunca é enviado.

## 2. Decisões do Luís nesta sessão

1. **Duas subetapas:** a F12a é a DRE e a F12b é o imposto. A DRE pronta dá o lugar onde o imposto entra.
2. **Regras provisórias com valores públicos** para os quatro regimes, cada valor conferido na fonte oficial e marcado `[PROVISÓRIO – P16]`. CBS e IBS ficam fora (P17).
3. **Linha "Impostos sobre faturamento (estimado)" logo abaixo das Deduções**, fora da soma e com o aviso. As Deduções ganham sublinhas, para que o imposto lançado e o estimado fiquem lado a lado (RF39.R6). O RF28.R2 ganha essa linha.
4. **"Despesas recorrentes ainda sem lançamento" (RF28.R2) pelo histórico**, sem depender do RF33.
5. **Exportação:** com a opção ligada, o XLSX ganha a aba "Imposto estimado". O CSV não muda.
6. **"Pessoal (restrito)" com valor**, igual ao dashboard (DD-41). O RF28.CA02 ("sem valor") será corrigido nos requisitos.
7. **Abordagem A:** o imposto é calculado na hora a cada pedido, sem tabela de estimativas nem job.
8. **RBT12 do Simples:** vem do histórico de 12 meses. Quando o histórico está incompleto, usa o valor informado pelo dono (§6.2).

## 3. Metas, não metas e antimetas

**Metas:**
- RF28: R1 (GRUPOS ou CATEGORIAS), R2 (recorrentes), Obs1 (valor, % da bruta, comparação com o mês anterior), Obs4 e CA01 (Resultado igual ao do dashboard).
- RF39: R1 a R8 e CA01 a CA04.
- RF27.R9 e CA08 (cartão).
- Folha conforme DD-41.

**Não metas:**
- PDF da DRE (v1.1).
- Fluxo de caixa.
- CBS e IBS (P17).
- ICMS e ISS do Presumido e do Real, que variam por estado e município (P16).
- IRPJ e CSLL do Lucro Real, que dependem do lucro real.
- Adicional de 10% do IRPJ no Presumido (lucro presumido acima de R$ 20 mil por mês) e acréscimo de presunção acima de R$ 5 milhões (LC 224/2025 e LC 239/2026). Os dois ficam anotados na P16.
- Estimativa dentro do Resultado (RF39.R6, P16).
- Edição de `tax_rules` pela tela.

**Antimetas:**
- A tela calcular qualquer valor.
- Imposto estimado entrar no Resultado.
- Nome de categoria sensível vazar na DRE.
- Valor estimado aparecer com a opção desligada, mesmo em JSON (RF39.CA01, RF27.CA08).
- Editar uma linha antiga de `tax_rules` (RF39.R4).

## 4. Abordagens consideradas

- **DRE:** uma consulta nova de agregação, mais `buildDre` puro no core (escolhida). Descartadas: montar a DRE com `summary` + `breakdown`, porque o breakdown não traz nomes nem o detalhe das deduções; e calcular na tela, proibido (`apps/web/CLAUDE.md`).
- **Imposto:** (A) calcular na hora (escolhida pelo Luís), ou (B) uma tabela `tax_estimates` com job de recálculo. A B foi descartada porque o número ficaria velho quando um lançamento é corrigido (RF28, "Alteração").

## 5. Desenho da F12a — DRE na tela

### 5.1 API

`GET /api/reports/dre?month=AAAA-MM&detail=groups|categories`
- O recorte de unidades é o mesmo do dashboard: contexto mais `reportScopeFor`.
- Guards na ordem `requirePanelContext`, `requireTenantRoute` e `requirePermission("report:view")`. O lançador recebe 403.
- Um único `withTenant`.
- Valem todas as regras de `.claude/rules/rota-de-relatorio.md` e de `sensivel-falha-fechado.md`.

**Consulta nova `reportReader.dreSums(tx, scope, period, { detail })`.** Soma por **chave de linha**, com as mesmas definições de `periodSums`, para que o CA01 bata por construção:
- **Receita bruta por canal:** `sales_channel_id`, com o nome do canal. Receita sem canal vira "Sem canal".
- **Deduções:**
  - `fees`: a soma de `fee_cents` das receitas, rotulada "Taxas sobre as vendas".
  - Despesas com `c.kind = 'deduction'`, por categoria (nome), quando forem visíveis.
- **Operacionais:** usa o mesmo `OPERATING` de `periodSums`, por `dre_group`, e por categoria no modo CATEGORIAS.
  - Despesa sem categoria vira a linha "Sem categoria".
  - Grupo desconhecido ou `impostos` vira "Outros" (`dreGroupLabel`).
- **Restrito para quem não tem `canSeePayroll`:** se `sensitiveExpression` for verdadeira, ou se `dre_group = 'pessoal'`, a soma vai para a linha "Pessoal (restrito)". A linha mostra o valor, mas nenhum nome e nenhuma categoria aberta (decisão 6, DD-41).
  - Vale o mesmo para dedução sensível: a soma vai ao balde restrito, falhando fechado.
- **Investimentos:** `c.kind = 'investment'`, linha informativa.
- **Recorrentes sem lançamento (decisão 4):** uma categoria de despesa (operacional ou dedução) que teve lançamento em cada um dos `RECURRING_LOOKBACK_MONTHS` (= 3) meses anteriores e não teve nenhum no mês.
  - É constante única, com comentário citando a DD-52. Ver §8.
  - É uma lista de nomes, no recorte de unidades.
  - Categoria restrita para o ator não entra pelo nome. Se houver alguma, entra uma linha "Pessoal (restrito)" sem nome.

**Core `buildDre(current, previous, options)`** (`packages/core/src/reports/dre.ts`, puro e em BigInt):
- Monta as linhas na ordem do RF28 (com a linha da decisão 3).
- Calcula os subtotais Receita Líquida, Lucro Bruto e Resultado Operacional.
- Para cada linha, calcula o % sobre a receita bruta (`ratioPermille`) e a variação contra o mês anterior (`changeOf`).
- **Resultado Operacional == `computeIndicators(periodSums).resultCents`** para o mesmo período e recorte. Esse é um teste do core e de integração.

**Contrato** `dreReportSchema` (`packages/core/src/contracts/reports.ts`, `.strict()`):
- `month`, `detail`, `isEmpty`.
- `lines[]`, cada uma com `key` (estável), `label`, `kind` (`line | subtotal | informative | restricted`), `level` (0 = grupo, 1 = sublinha), `amountCents`, `revenueSharePermille | null`, `previousAmountCents | null`, `change` e `children?` (categorias no modo CATEGORIAS).
- `recurringMissing[]`, cada item com `label` e `restricted`.
- `estimatedTax?`, chave reservada na F12a e preenchida só na F12b.
- Nenhum `name` de categoria restrita aparece. A resposta passa por `schema.parse`.

### 5.2 Web

- Rota `/dre` em `app/(app)/dre/page.tsx`, com `PageGuard action="report:view"`.
- Item "DRE" em `NAV_ITEMS`. Também entra em `MENU` do `e2e/context.spec.ts` e em `APP_ROUTES`.
- Feature `features/dre/`, com `dre-api.ts` (cliente validado), `use-dre.ts` (`tenantKey(ctx,"reports","dre",…)`), `dre-screen.tsx` e `parseDreParams`/`serializeDreParams`. O estado fica na URL: `month` (padrão: mês corrente no fuso da unidade) e `detail`.
- Layout:
  - No computador, uma tabela com colunas Linha | Valor | % da receita | Mês anterior | Variação.
  - No celular, cartões por linha, sem rolagem horizontal.
  - Os subtotais ficam em negrito, e as linhas informativas ficam separadas e com a etiqueta "informativo".
  - O cabeçalho traz o aviso "Relatório gerencial, sem valor fiscal" (RF28.Obs2, que também vale na tela, chamada minha).
- A tela só formata (`formatCents` e `formatPermille`). Há um teste de que os totais são os do servidor.
- Estados vazio, carregando e erro seguem o `BlockBoundary` do dashboard.
- Um link "Ver DRE" no dashboard (chamada minha, barato) abre o mês do período quando o período é um mês só.

### 5.3 Esboço da tela (computador)

```
DRE gerencial — Novembro/2026   [‹ mês ›] [Grupos | Categorias]
Relatório gerencial, sem valor fiscal.
                                     Valor     % rec.  Mês ant.  Var.
Receita bruta                     52.300,00   100,0%  48.100,00  +8,7%
   Salão                          30.000,00    57,4%   ...
   iFood                          22.300,00    42,6%   ...
(−) Deduções                       6.900,00    13,2%   ...
   Taxas sobre as vendas           3.100,00
   Impostos sobre faturamento      2.500,00
   Comissões de aplicativos        1.300,00
   Impostos sobre faturamento (estimado)  2.950,00  ⓘ Estimativa gerencial…   ← F12b
(=) Receita líquida               45.400,00
(−) CMV                           18.000,00
(=) Lucro bruto                   27.400,00
(−) Pessoal (restrito)            11.000,00          ← gerente sem VER_FOLHA
(−) Ocupação … (−) Financeiras
(=) Resultado operacional          6.100,00   11,7%
Informativo: Investimentos do mês 4.000,00
Sem lançamento este mês: Energia, Internet e telefone
```

## 6. Desenho da F12b — Imposto estimado

### 6.1 Regras provisórias (migration 0032, só INSERT em `tax_rules`)

`tax_rules` é global, e o `app` não tem INSERT nela. A migration é a fonte única dos valores, com comentário `[PROVISÓRIO – P16]` em cada linha e a fonte ao lado. Uma mudança futura entra como migration nova com linhas novas, sem nunca editar uma linha existente (RF39.R4).

| Regime | Vigência | Componentes (fórmula) | Situação |
|---|---|---|---|
| MEI | 2025-01-01 a 2025-12-31 | DAS: `fixed_monthly` 7.690 (5% de R$ 1.518 + ICMS R$ 1) | ⚠️ conferir o salário mínimo de 2025 |
| MEI | 2026-01-01 a 2026-12-31 | DAS: `fixed_monthly` 8.205 (R$ 81,05 + ICMS R$ 1) | ✅ Receita Federal, 02/01/2026; restaurante com ICMS é ⚠️ |
| Simples Nacional | 2025-01-01 a 2026-12-31 | Anexo I, `simples_brackets`: até 180 mil, 4,00%, 0; até 360 mil, 7,30%, 5.940; até 720 mil, 9,50%, 13.860; até 1,8 mi, 10,70%, 22.500; até 3,6 mi, 14,30%, 87.300; até 4,8 mi, 19,00%, 378.000 | ⚠️ tabela e anexo em fonte secundária |
| Simples Nacional | 2027-01-01 a 2028-12-31 | Igual, com a 6ª faixa a 18,90% | ✅ Senado, LC 123 consolidada |
| Lucro Presumido | 2025-01-01, sem fim | PIS 0,65% e COFINS 3,00% (`percent_of_revenue`); IRPJ 15% sobre presunção de 8% e CSLL 9% sobre presunção de 12% (`presumed_profit`) | ⚠️ a conferir (Lei 9.249/1995, arts. 15 e 20) |
| Lucro Real | 2025-01-01, sem fim | PIS 1,65% + COFINS 7,60% menos créditos (`revenue_minus_credits` 925 bp) | ⚠️ a conferir (Leis 10.637 e 10.833) |

Mês sem regra (por exemplo, MEI em 2027) gera o erro `TaxRuleNotFound`. A tela mostra "Sem regra de cálculo para <mês>". Não aparece zero.

### 6.2 Parâmetros por regime (`[PROVISÓRIO – P16]`, constante única no core)

**RBT12 do Simples (decisão 8 do Luís):** vem do histórico, e o valor informado é a reserva.
- Para cada mês M, a API soma a receita bruta da **empresa inteira** (todas as unidades, ignorando o recorte do ator) nos 12 meses anteriores a M.
- O histórico está completo se o lançamento de receita mais antigo da empresa for de antes do 1º dia de M−12. Nesse caso vale `source: "history"`.
- Com histórico incompleto, usa `params.rbt12Cents`, informado pelo dono (`source: "informed"`). Sem ele, o mês vira `issue: param_missing`.
- A função pura no core é `resolveRbt12({ historyCents, historyComplete, informedCents })`, que devolve `{ cents, source } | null`.
- A tela mostra só a origem ("calculado pelo histórico" ou "informado"), nunca o valor do RBT12 para quem não é dono, porque ele é a receita da empresa inteira.
- Na ativação, o Simples exige `rbt12Cents` só se o histórico estiver incompleto naquele momento.


`TAX_REQUIRED_PARAMS`:
- MEI: nenhum.
- Simples Nacional: `rbt12Cents`, a receita dos 12 meses anteriores, informada pelo dono.
- Lucro Presumido: nenhum.
- Lucro Real: `creditsCents`, os créditos mensais de PIS e COFINS; 0 é válido.

`validateTaxSettings` passa a recusar a ativação sem os parâmetros exigidos e devolve a lista do que falta (RF39.CA04).

### 6.3 Configuração (`/configuracoes/imposto`, só o dono)

- Ação nova `tax:configure`, só do dono. A matriz 2.3 do `requisitos.md` ganha a linha. A `fiscal:configure` é do certificado e da captura de notas, outra coisa.
- `GET /api/settings/tax` devolve `enabled`, o período vigente (regime, `validFrom` e `params`), o histórico de períodos e `requiredParams` por regime.
- `PUT /api/settings/tax` recebe `{ enabled, regime, validFrom (1º dia do mês "a partir de"), params }`. Usa `saveSettings`, que faz upsert por `validFrom` e grava auditoria (RF39.R8).
  - Desligar grava `enabled = false` na linha mais recente.
  - Responde 422 `tax_settings_invalid` com `missing[]` (CA04).
  - A escrita é idempotente por natureza (upsert por `tenant_id`, `validFrom`), então não usa `clientRequestId`. A tela tem a trava de duplo envio. Ver §8.
- O formulário tem a chave liga e desliga, o regime (sem "Não sei" para ativar), o mês "a partir de" e os campos do regime.
  - Dinheiro entra pelo `MoneyInput`.
  - O aviso do R7 aparece fixo.
  - O cartão entra no índice de `settings-pages.tsx` com `action: "tax:configure"`.

### 6.4 Cálculo na hora (serviço da API)

`estimateForPeriod(tx, tenantId, scope, period)` fica num serviço da API (`apps/api/src/modules/reports/tax-estimate.ts`). Para cada mês civil tocado pelo período:
- Soma a receita bruta do mês dentro do período e do recorte.
- Chama `estimateTax`.
- Soma os totais (o core ganha `sumEstimates`, puro).

Regras do resultado:
- Com `enabled = false`, a chave `estimatedTax` **não existe** na resposta (CA01, CA08).
- Mês anterior ao início do regime não entra.
- Se algum mês falhar (`TaxRuleNotFound` ou `TaxParamMissing`), o resultado traz `issues[]`, com mês e motivo, e o total é `null`. Não aparece estimativa parcial disfarçada de total.
- O gerente vê a estimativa sobre a receita das suas unidades. A alíquota efetiva é a da empresa, já que o RBT12 é da empresa. Isso fica escrito no desenho e não é bug.
- O MEI tem valor fixo por mês: um período parcial conta o mês inteiro (chamada minha).

O contrato `estimatedTax` cresce para `{ amountCents | null, revenueSharePermille | null, regime, months[] { month, amountCents, components[] }, issues[], disclaimer }`, ainda `.strict().optional()`.

### 6.5 Onde aparece

- **Dashboard:** o cartão "Imposto estimado" mostra o valor, o % da receita e o aviso logo abaixo. Só aparece se a chave vier na resposta (`indicator-cards.tsx`). Com `issues`, o cartão mostra o motivo.
- **DRE:** a linha "Impostos sobre faturamento (estimado)", do tipo `informative`, fica logo abaixo das Deduções, com os componentes como sublinhas e o aviso.
- **Exportação XLSX:** a aba "Imposto estimado" tem o aviso na 1ª linha e uma linha por mês do filtro de datas, com mês, regime, cada componente, o total estimado e o imposto lançado no mês.
  - O imposto lançado é a soma das despesas de dedução com o rótulo "Impostos sobre faturamento", buscadas pela categoria do sistema (o nome é estável, mas o desenho prefere a chave do sistema; ver §8).
  - A aba só existe com a opção ligada. O worker de exportação chama o mesmo serviço.

## 7. Mudanças em documentos (primeira tarefa, antes do código)

`docs/requisitos.md` (sobe a versão):
- RF28.R2 ganha a linha estimada abaixo das Deduções e as sublinhas.
- RF28.R2 passa a dizer que as recorrentes saem do histórico no MVP.
- RF28.CA02 é corrigido conforme a DD-41 (com valor).
- RF27.R3 e RF28.Obs3 saem da proposta antiga da P05.
- A matriz 2.3 ganha a linha "Configurar imposto estimado": só o Dono.
- RF39.R3 troca "Dono ou responsável" por "Dono", alinhado ao R1.
- RF39.R3 passa a dizer que o RBT12 do Simples sai do histórico e que o valor informado é a reserva (decisão 8).
- RF39.R6 cita a aba do XLSX.

`docs/decisoes.md`: DD-52, com as decisões 1 a 8 da §2.

## 8. Chamadas minhas e pontos para a conferência do construtor

- O aviso do RF28.Obs2 também na tela.
- O link "Ver DRE" no dashboard.
- O MEI conta o mês inteiro num período parcial.
- A constante `RECURRING_LOOKBACK_MONTHS = 3` é decisão da F12 e entra na DD-52.
- A configuração sem `clientRequestId`, porque o upsert por mês já é idempotente.
- Na aba do XLSX, o imposto lançado vem da categoria do sistema e das subcategorias dela (ver §8.1, item 1).
- O padrão de mês na DRE: mês corrente no fuso padrão `America/Sao_Paulo`, não o da unidade, para não depender de qual unidade está no recorte.

### 8.1 Respostas à conferência do construtor

1. **Imposto lançado:** a categoria "Impostos sobre faturamento" é do sistema (global) e o dono não a renomeia; ele só cria subcategorias.
   - Ela é identificada por uma constante única `LAUNCHED_TAX_CATEGORY_NAME`, mais as subcategorias dela via `parent_id`.
   - Não precisa de coluna nova nem de backfill.
   - Na DRE, todo `kind = 'deduction'` vai para Deduções antes de olhar o `dre_group`. Por isso o "Outros" só pega despesa operacional de grupo desconhecido, que hoje não existe.
2. **MEI com recorte de unidade:** o DAS é da empresa e aparece inteiro, com o % sobre a receita do recorte. O MEI tem um estabelecimento só, então o caso não ocorre na prática. Fica escrito no desenho.
3. **RBT12:** ver §6.2 (decisão do Luís).
4. **`tax_settings`:** conferido em `tax-repo.ts` e na 0010.
   - A unicidade é `(tenant_id, valid_from)` e o `saveSettings` faz upsert.
   - O `enabled` vale o da linha mais recente.
   - Desligar faz sumir a estimativa de todos os meses, inclusive os antigos. É o RF39.R1: "nenhum valor é calculado nem exibido".
5. **Folha:** `canSeePayroll` sai de `reportScopeFor` (papel mais VER_FOLHA).
   - Dedução sensível, para quem não vê, vira a sublinha "Dedução (restrita)" **dentro das Deduções**, sem nome.
   - A despesa operacional sensível ou do grupo `pessoal` vai para "Pessoal (restrito)".
   - Assim, Receita Líquida, Lucro Bruto e Resultado batem com o dashboard (CA01). O teste de reconciliação cobre o gerente sem VER_FOLHA.
6. **Valores ⚠️:** a tarefa B1 confere cada valor na fonte oficial antes da migration, com um subagente Sonnet.
   - O que não se confirmar entra mesmo assim, marcado `[PROVISÓRIO – P16]` e com a fonte secundária no comentário. Pela regra do `CLAUDE.md`, provisório não bloqueia.
   - O 8.205 está em centavos e já inclui o ICMS de R$ 1.
   - Bebidas e serviços no Simples ficam fora (só Anexo I) e anotados na P16.
7. **Entrega:** um plano com subetapas A e B, executadas em sequência. A F12a fecha sozinha (tabela de progresso e PR próprio, se o Luís quiser). A chave `estimatedTax` da DRE já nasce opcional no contrato da F12a.
8. **Fuso:** ver acima.
