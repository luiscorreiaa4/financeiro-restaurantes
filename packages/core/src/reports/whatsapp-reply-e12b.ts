import type { Period } from "../contracts/period";
import type { BusinessDate } from "../entry/business-date";
import { changeOf, ratioPermille } from "./indicators";
import { dayMonth, inUnit, money, percent, periodLabel, share } from "./whatsapp-format";
import { RESTRICTED_LINE } from "./whatsapp-reply";

// Textos das seis consultas da E12b (DD-46). Todos `[PROVISÓRIO – P08]`, com no máximo
// 12 linhas (RF20.Obs2): as notas finais vão juntas numa só linha de rodapé.

/** `[PROVISÓRIO – P08]` Linhas do ranking antes de agrupar o resto em "Outras". */
export const BREAKDOWN_MAX_ITEMS = 8;
/** `[PROVISÓRIO – P08]` Compras listadas no preço de insumo. */
export const PRICE_MAX_PURCHASES = 8;
/** `[PROVISÓRIO – P08]` Nomes sugeridos quando o item citado não é encontrado. */
export const NOT_FOUND_OPTIONS = 5;

/** `[PROVISÓRIO – P08]` Rótulos de linhas sem nome no catálogo ou sem vínculo. */
export const OTHER_CATEGORY_LABEL = "Outra categoria";
export const NO_CATEGORY_LABEL = "Sem categoria";
export const NO_SUPPLIER_LABEL = "Sem fornecedor";
export { NOT_INFORMED_PAYMENT_METHOD, NOT_INFORMED_SALES_CHANNEL } from "../registry/catalog-types";

export interface QueryBreakdownRow {
  key: string | null;
  amountCents: number;
}
export interface QueryMonthRow {
  /** `AAAA-MM`. */
  month: string;
  grossRevenueCents: number;
  expenseCents: number;
}
export interface ItemPurchase {
  occurredOn: BusinessDate;
  supplierName: string | null;
  unitPriceCents: number;
  /** Decimal em texto, como vem do banco (`"2.500"`). */
  quantity: string;
}
export interface ItemPriceResult {
  quantityUnit: string | null;
  purchases: readonly ItemPurchase[];
  minCents: number;
  maxCents: number;
  avgCents: number;
  matchedCount: number;
  otherUnitCount: number;
  withoutQuantityCount: number;
}

function footer(parts: readonly (string | false | null)[]): string[] {
  const text = parts.filter((p): p is string => typeof p === "string" && p !== "").join(" ");
  return text === "" ? [] : [text];
}

export function breakdownText(input: {
  title: string;
  period: Period;
  unitLabel: string;
  rows: readonly { label: string; amountCents: number }[];
  restricted: boolean;
  panelLink: string;
}): string {
  const label = periodLabel(input.period);
  if (input.rows.length === 0) {
    return `Nenhum lançamento de ${label} ${inUnit(input.unitLabel)}.`;
  }
  const total = input.rows.reduce((sum, r) => sum + r.amountCents, 0);
  const line = (name: string, cents: number) => {
    const permille = ratioPermille(cents, total);
    return `${name}: ${money(cents)}${permille === null ? "" : ` (${share(permille)})`}`;
  };
  const shown = input.rows.slice(0, BREAKDOWN_MAX_ITEMS);
  const rest = input.rows.slice(BREAKDOWN_MAX_ITEMS);
  const out = [`${input.title}, ${label}, ${input.unitLabel}:`];
  for (const r of shown) out.push(line(r.label, r.amountCents));
  if (rest.length > 0)
    out.push(
      line(
        "Outras",
        rest.reduce((s, r) => s + r.amountCents, 0),
      ),
    );
  out.push(`Total: ${money(total)}`);
  out.push(
    ...footer([input.restricted && RESTRICTED_LINE, `Detalhes no painel: ${input.panelLink}`]),
  );
  return out.join("\n");
}

export function itemTotalText(input: {
  itemLabel: string;
  period: Period;
  comparison: Period;
  unitLabel: string;
  currentCents: number;
  previousCents: number;
  restricted: boolean;
  panelLink: string;
}): string {
  const { changePermille } = changeOf(input.currentCents, input.previousCents, "money");
  const variation = changePermille === null ? "" : `${percent(changePermille)} `;
  const out = [
    `${input.itemLabel}, ${periodLabel(input.period)}, ${input.unitLabel}:`,
    `${money(input.currentCents)} (${variation}sobre ${periodLabel(input.comparison)}: ${money(input.previousCents)})`,
  ];
  out.push(
    ...footer([input.restricted && RESTRICTED_LINE, `Detalhes no painel: ${input.panelLink}`]),
  );
  return out.join("\n");
}

function monthLabel(month: string): string {
  return `${month.slice(5, 7)}/${month.slice(0, 4)}`;
}

export function evolutionText(input: {
  months: readonly string[];
  rows: readonly QueryMonthRow[];
  today: BusinessDate;
  unitLabel: string;
  restricted: boolean;
  truncated: boolean;
  dashboardLink: string;
}): string {
  const first = input.months[0];
  const last = input.months[input.months.length - 1];
  const out = [
    `Evolução de ${first ? monthLabel(first) : ""} a ${last ? monthLabel(last) : ""}, ${input.unitLabel}:`,
  ];
  const byMonth = new Map(input.rows.map((r) => [r.month, r]));
  const currentMonth = input.today.slice(0, 7);
  for (const month of input.months) {
    const row = byMonth.get(month);
    const revenue = row?.grossRevenueCents ?? 0;
    const expense = row?.expenseCents ?? 0;
    const mark = month === currentMonth ? ` (até ${dayMonth(input.today)})` : "";
    out.push(
      `${monthLabel(month)}${mark}: receita ${money(revenue)} · despesa ${money(expense)} · resultado ${money(revenue - expense)}`,
    );
  }
  out.push(
    ...footer([
      input.restricted && RESTRICTED_LINE,
      input.truncated && `Meses anteriores no painel: ${input.dashboardLink}`,
    ]),
  );
  return out.join("\n");
}

function quantityLabel(quantity: string): string {
  const trimmed = quantity.includes(".")
    ? quantity.replace(/0+$/, "").replace(/\.$/, "")
    : quantity;
  return trimmed.replace(".", ",");
}

function plural(n: number, one: string, many: string): string {
  return n === 1 ? one : many;
}

export function itemPriceText(input: {
  itemText: string;
  period: Period;
  unitLabel: string;
  result: ItemPriceResult;
  restricted: boolean;
}): string {
  const { result } = input;
  const label = periodLabel(input.period);
  const withoutQuantity =
    result.withoutQuantityCount > 0 &&
    `${result.withoutQuantityCount} ${plural(result.withoutQuantityCount, "compra sem quantidade ficou", "compras sem quantidade ficaram")} de fora.`;
  if (result.matchedCount === 0) {
    const out = [
      `Não encontrei compras de "${input.itemText}" com quantidade de ${label} ${inUnit(input.unitLabel)}.`,
    ];
    out.push(...footer([withoutQuantity, input.restricted && RESTRICTED_LINE]));
    return out.join("\n");
  }
  const unit = result.quantityUnit ?? "un";
  const out = [`Preço de ${input.itemText}, ${label}, ${input.unitLabel}:`];
  for (const p of result.purchases.slice(0, PRICE_MAX_PURCHASES)) {
    out.push(
      `${dayMonth(p.occurredOn)} ${p.supplierName ?? "sem fornecedor"}: ${money(p.unitPriceCents)}/${unit} (${quantityLabel(p.quantity)} ${unit})`,
    );
  }
  out.push(
    `Menor ${money(result.minCents)} · maior ${money(result.maxCents)} · médio ${money(result.avgCents)}`,
  );
  out.push(
    ...footer([
      result.otherUnitCount > 0 &&
        `${result.otherUnitCount} ${plural(result.otherUnitCount, "compra", "compras")} em outra unidade de medida.`,
      withoutQuantity,
      input.restricted && RESTRICTED_LINE,
    ]),
  );
  return out.join("\n");
}

export function itemQuestionText(
  kind: "ambiguous" | "not_found",
  noun: string,
  names: readonly string[],
): string {
  if (kind === "ambiguous") {
    return [`Qual ${noun} você quer ver?`, ...names.map((n) => `- ${n}`)].join("\n");
  }
  if (names.length === 0) {
    return `Não encontrei ${noun} com esse nome. Diga o nome como está no cadastro.`;
  }
  return [
    `Não encontrei ${noun} com esse nome. Algumas das suas:`,
    ...names.slice(0, NOT_FOUND_OPTIONS).map((n) => `- ${n}`),
  ].join("\n");
}
