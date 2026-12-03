import {
  type BusinessDate,
  breakdownText,
  type CatalogSnapshot,
  dimensionOf,
  type EntryKindFilter,
  type EvolutionWindow,
  evolutionText,
  type ItemMatch,
  itemPriceText,
  itemQuestionText,
  itemTotalText,
  type MatchableItem,
  matchCatalogItem,
  NO_CATEGORY_LABEL,
  NO_SUPPLIER_LABEL,
  NOT_FOUND_OPTIONS,
  NOT_INFORMED_PAYMENT_METHOD,
  NOT_INFORMED_SALES_CHANNEL,
  OTHER_CATEGORY_LABEL,
  PRICE_MAX_PURCHASES,
  type QueryDimension,
  queryCatalogItems,
  queryWords,
  type WhatsappQuery,
  type WhatsappQueryStore,
} from "@app/core";
import type { Period } from "@app/core/contracts";

// Ramos das seis consultas da E12b (DD-46): funções sobre a porta e o catálogo, sem efeito além
// das leituras. O handler decide o que fazer com a resposta (relatório ou pergunta de volta).

export type BranchResult = { kind: "report"; text: string } | { kind: "ask"; question: string };

export type DimensionQuery = Extract<
  WhatsappQuery,
  { query: "by_category" | "by_supplier" | "by_payment_method" | "by_sales_channel" }
>;

/** O que todo ramo precisa saber do recorte já resolvido. */
export interface BranchScope {
  readonly tenantId: string;
  readonly unitIds: readonly string[];
  readonly unitLabel: string;
  readonly canSeePayroll: boolean;
  readonly catalog: CatalogSnapshot;
  readonly appUrl: string;
  readonly queries: WhatsappQueryStore;
}

/** Candidatos listados quando o item citado é ambíguo: a resposta fica curta. `[PROVISÓRIO – P08]` */
export const AMBIGUOUS_MAX_OPTIONS = 8;

/** `[PROVISÓRIO – P08]` Pergunta do preço de insumo quando o texto não tem palavra útil. */
export const PRICE_ITEM_QUESTION = "Qual item você quer ver?";

/** Substantivo da pergunta de volta de cada dimensão. `[PROVISÓRIO – P08]` */
const NOUNS: Record<QueryDimension, string> = {
  category: "categoria",
  supplier: "fornecedor",
  payment_method: "forma de pagamento",
  sales_channel: "canal",
};

/**
 * Rótulo de uma chave do ranking que não está no catálogo visível (cadastro removido, fora do
 * recorte ou escondido). Nunca mostra o id. `[PROVISÓRIO – P08]`
 */
export const OTHER_ITEM_LABELS: Record<QueryDimension, string> = {
  category: OTHER_CATEGORY_LABEL,
  supplier: "Outro fornecedor",
  payment_method: "Outra forma de pagamento",
  sales_channel: "Outro canal",
};

/** Rótulo da linha sem vínculo (chave nula). */
const NULL_LABELS: Record<QueryDimension, string> = {
  category: NO_CATEGORY_LABEL,
  supplier: NO_SUPPLIER_LABEL,
  payment_method: NOT_INFORMED_PAYMENT_METHOD,
  sales_channel: NOT_INFORMED_SALES_CHANNEL,
};

/** Filtro do item no link de `/lancamentos`, com os nomes dos parâmetros do painel. */
const FILTER_PARAMS: Record<QueryDimension, string> = {
  category: "categoryIds",
  supplier: "supplierId",
  payment_method: "paymentMethodId",
  sales_channel: "salesChannelId",
};

/** Título do ranking. `[PROVISÓRIO – P08]` */
function breakdownTitle(dimension: QueryDimension, type: EntryKindFilter): string {
  return `${type === "revenue" ? "Receitas" : "Despesas"} por ${NOUNS[dimension]}`;
}

function defaultType(query: DimensionQuery): EntryKindFilter {
  switch (query.query) {
    case "by_category":
      return query.type ?? "expense";
    case "by_payment_method":
      return query.type ?? "revenue";
    case "by_supplier":
      return "expense";
    case "by_sales_channel":
      return "revenue";
  }
}

function withUnits(params: URLSearchParams, unitIds: readonly string[]): URLSearchParams {
  for (const id of unitIds) params.append("unitIds", id);
  return params;
}

/**
 * Link da lista de lançamentos com período, unidades e, se houver, o tipo e o filtro do item: a
 * lista do painel bate com a resposta.
 */
export function entriesLink(
  appUrl: string,
  period: Period,
  unitIds: readonly string[] = [],
  filter?: { type?: EntryKindFilter; param?: string; ids?: readonly string[] },
): string {
  const params = new URLSearchParams({ from: period.from, to: period.to });
  if (filter?.type) params.set("type", filter.type);
  withUnits(params, unitIds);
  if (filter?.param) for (const id of filter.ids ?? []) params.append(filter.param, id);
  return `${appUrl}/lancamentos?${params.toString()}`;
}

function dashboardLink(appUrl: string, period: Period, unitIds: readonly string[]): string {
  const params = withUnits(new URLSearchParams({ from: period.from, to: period.to }), unitIds);
  return `${appUrl}/dashboard?${params.toString()}`;
}

/**
 * A categoria e as subcategorias dela que a pessoa vê: o filtro do painel compara o id exato, e
 * nenhum id escondido (sensível) vai no link.
 */
function categoryWithDescendants(
  catalog: CatalogSnapshot,
  rootId: string,
  visibleIds: ReadonlySet<string>,
): string[] {
  const ids = [rootId];
  for (let i = 0; i < ids.length; i += 1) {
    const parent = ids[i];
    for (const category of catalog.categories) {
      if (
        category.parentId === parent &&
        visibleIds.has(category.id) &&
        !ids.includes(category.id)
      ) {
        ids.push(category.id);
      }
    }
  }
  return ids;
}

export async function dimensionBranch(
  scope: BranchScope,
  query: DimensionQuery,
  resolved: { period: Period; comparison: Period },
): Promise<BranchResult> {
  const dimension = dimensionOf(query.query) as QueryDimension;
  const { period, comparison } = resolved;
  const excludeSensitive = !scope.canSeePayroll;
  const base = { unitIds: scope.unitIds, excludeSensitive, dimension };
  let type = defaultType(query);
  // Só o que a pessoa pode citar: a categoria sensível some para quem não vê folha.
  const items = queryCatalogItems(scope.catalog, dimension, {
    canSeePayroll: scope.canSeePayroll,
    type,
  });
  // Rótulo único de cada opção: homônimos aparecem distintos no ranking e nas perguntas.
  const nameOf = new Map(items.map((item) => [item.id, item.label]));
  const noun = NOUNS[dimension];

  if (query.item === null) {
    const rows = await scope.queries.breakdown(scope.tenantId, { ...base, period, type });
    return {
      kind: "report",
      text: breakdownText({
        title: breakdownTitle(dimension, type),
        period,
        unitLabel: scope.unitLabel,
        rows: rows.map((row) => ({
          label:
            row.key === null
              ? NULL_LABELS[dimension]
              : (nameOf.get(row.key) ?? OTHER_ITEM_LABELS[dimension]),
          amountCents: row.amountCents,
        })),
        restricted: excludeSensitive,
        panelLink: entriesLink(scope.appUrl, period, scope.unitIds, { type }),
      }),
    };
  }

  // Categoria citada sem tipo casa nas de receita e nas de despesa; o tipo vem do `kind` dela.
  const candidates =
    query.query === "by_category" && query.type === null
      ? queryCatalogItems(scope.catalog, "category", {
          canSeePayroll: scope.canSeePayroll,
          type: null,
        })
      : items;
  const match: ItemMatch = matchCatalogItem(candidates, query.item);
  if (match.kind === "ambiguous") {
    // O rótulo listado é o que a resposta casa como exato (DD-46).
    const names = match.options.slice(0, AMBIGUOUS_MAX_OPTIONS).map((item) => item.label);
    return { kind: "ask", question: itemQuestionText("ambiguous", noun, names) };
  }
  if (match.kind === "not_found") {
    // Sugestões: os mais usados do período, só com nome no catálogo visível.
    const rows = await scope.queries.breakdown(scope.tenantId, { ...base, period, type });
    const names = rows
      .map((row) => (row.key === null ? undefined : nameOf.get(row.key)))
      .filter((name): name is string => name !== undefined)
      .slice(0, NOT_FOUND_OPTIONS);
    return { kind: "ask", question: itemQuestionText("not_found", noun, names) };
  }

  const item: MatchableItem = match.item;
  let filterIds: readonly string[] = [item.id];
  if (dimension === "category") {
    const category = scope.catalog.categories.find((c) => c.id === item.id);
    type = category?.kind === "revenue" ? "revenue" : "expense";
    const visibleIds = new Set(
      queryCatalogItems(scope.catalog, "category", {
        canSeePayroll: scope.canSeePayroll,
        type: null,
      }).map((c) => c.id),
    );
    filterIds = categoryWithDescendants(scope.catalog, item.id, visibleIds);
  }
  const [currentCents, previousCents] = await Promise.all([
    scope.queries.itemTotal(scope.tenantId, { ...base, period, type, itemId: item.id }),
    scope.queries.itemTotal(scope.tenantId, {
      ...base,
      period: comparison,
      type,
      itemId: item.id,
    }),
  ]);
  return {
    kind: "report",
    text: itemTotalText({
      itemLabel: item.label,
      period,
      comparison,
      unitLabel: scope.unitLabel,
      currentCents,
      previousCents,
      restricted: excludeSensitive,
      panelLink: entriesLink(scope.appUrl, period, scope.unitIds, {
        type,
        param: FILTER_PARAMS[dimension],
        ids: filterIds,
      }),
    }),
  };
}

export async function evolutionBranch(
  scope: BranchScope,
  window: EvolutionWindow,
  today: BusinessDate,
): Promise<BranchResult> {
  const excludeSensitive = !scope.canSeePayroll;
  const rows = await scope.queries.monthly(scope.tenantId, {
    unitIds: scope.unitIds,
    period: window.period,
    excludeSensitive,
  });
  return {
    kind: "report",
    text: evolutionText({
      months: window.months,
      rows,
      today,
      unitLabel: scope.unitLabel,
      restricted: excludeSensitive,
      truncated: window.truncated,
      dashboardLink: dashboardLink(scope.appUrl, window.period, scope.unitIds),
    }),
  };
}

export async function itemPriceBranch(
  scope: BranchScope,
  itemText: string,
  period: Period,
): Promise<BranchResult> {
  const words = queryWords(itemText);
  if (words.length === 0) return { kind: "ask", question: PRICE_ITEM_QUESTION };
  const excludeSensitive = !scope.canSeePayroll;
  const result = await scope.queries.itemPrices(scope.tenantId, {
    unitIds: scope.unitIds,
    period,
    excludeSensitive,
    words,
    limit: PRICE_MAX_PURCHASES,
  });
  return {
    kind: "report",
    text: itemPriceText({
      itemText,
      period,
      unitLabel: scope.unitLabel,
      result,
      restricted: excludeSensitive,
    }),
  };
}
