import { SUPPLIER_NAME_MAX, SUPPLIER_NAME_MIN } from "../contracts/entries";
import { FALLBACK_CATEGORY } from "../entry/build-drafts";
import { type BusinessDate, isBusinessDate } from "../entry/business-date";
import {
  type CatalogCategory,
  type CatalogSnapshot,
  findPaymentMethod,
  findSalesChannel,
  normalizeName,
} from "../entry/catalog";
import { daysBefore, type EntryFlag, sanitizeDescription } from "../entry/interpret";
import { PANEL_FUTURE_DAYS } from "../entry/panel-edit";
import { decimalTextToCents, MAX_ENTRY_CENTS } from "../money";
import { NOT_INFORMED_PAYMENT_METHOD, NOT_INFORMED_SALES_CHANNEL } from "../registry/catalog-types";
import { excelSerialToDate } from "./excel-date";
import type { ColumnMapping } from "./mapping";
import type { ImportRowForApply } from "./prepare-entry";
import type { ImportDirection, ImportKind } from "./types";

export type RowErrorCode =
  | "invalid_date"
  | "empty_amount"
  | "zero_amount"
  | "invalid_amount"
  | "invalid_orders"
  | "orders_on_expense"
  /** Sinal em minoria numa coluna só de despesa (`interpretImportRows`). */
  | "mixed_sign"
  /** Os dois abaixo são postos pela análise, quando `createEntry` recusa o rascunho. */
  | "fee_exceeds_amount"
  | "sales_channel_required"
  /** Categoria sensível que quem importa não pode lançar (RF06.R3); posta pela análise ou gravação. */
  | "category_not_allowed"
  /** Extrato: o lançamento casado deixou de valer entre a prévia e a gravação (RF35.Obs5). */
  | "match_lost";

export type InterpretedRow =
  | {
      status: "ok";
      occurredOn: BusinessDate;
      description: string;
      amountCents: number;
      direction: "revenue" | "expense";
      categoryName: string | null;
      categoryId: string | null;
      paymentMethodId: string | null;
      salesChannelId: string | null;
      supplierName: string | null;
      orders: number | null;
      paidOn: BusinessDate | null;
      flags: EntryFlag[];
    }
  | { status: "error"; errorCode: RowErrorCode };

export interface InterpretContext {
  kind: ImportKind;
  catalog: CatalogSnapshot;
  unitDefaultChannelId: string | null;
  /** Hoje no fuso da unidade, resolvido por quem chama. */
  today: BusinessDate;
  /**
   * Colunas (base zero) cuja célula é número do XLSX: ponto decimal e sem milhar, qualquer que
   * seja o mapeamento. É por linha quando a coluna mistura número e texto.
   */
  numericColumns?: ReadonlySet<number>;
}

/** Texto usado quando a linha não traz descrição; entra também na comparação de duplicidade. */
const NO_DESCRIPTION = "Lançamento importado";
const NO_DESCRIPTION_SALE = "Venda importada";

/** Antes disso é erro de digitação ou número que não é data. */
const MIN_DATE = "2000-01-01";
/** Pagamento futuro não tem limite no painel; este só barra número solto lido como serial. */
const MAX_DATE = "2100-12-31";

/** Teto da coluna `integer` do banco. */
const MAX_ORDERS = 2_147_483_647;

/** Palavras aceitas na coluna de tipo, já normalizadas. */
const TYPE_WORDS: Readonly<Record<string, ImportDirection>> = {
  receita: "revenue",
  receitas: "revenue",
  entrada: "revenue",
  entradas: "revenue",
  credito: "revenue",
  c: "revenue",
  venda: "revenue",
  vendas: "revenue",
  despesa: "expense",
  despesas: "expense",
  saida: "expense",
  saidas: "expense",
  debito: "expense",
  d: "expense",
  compra: "expense",
  pagamento: "expense",
};

/** Linhas sem nada no fim do arquivo não são dados nem erro; as do meio ficam, pela posição. */
export function dropTrailingBlankRows(rows: readonly string[][]): string[][] {
  let end = rows.length;
  while (end > 0 && (rows[end - 1] ?? []).every((cell) => cell.trim() === "")) end--;
  return rows.slice(0, end);
}

/** Texto na ordem do mapeamento (ano com 4 dígitos) ou serial do Excel; a hora é ignorada. */
function parseDate(text: string, order: ColumnMapping["dateOrder"]): BusinessDate | null {
  if (/^\d+(\.\d+)?$/.test(text)) return excelSerialToDate(text);
  const datePart = /^([^\sT]+)(?:(?:\s+|T)\d{1,2}:\d{2}.*)?$/.exec(text)?.[1] ?? "";
  const match = /^(\d{1,4})([/.-])(\d{1,2})\2(\d{1,4})$/.exec(datePart);
  if (!match) return null;
  const [, first = "", , second = "", third = ""] = match;
  const [year, month, day] =
    order === "ymd"
      ? [first, second, third]
      : order === "dmy"
        ? [third, second, first]
        : [third, first, second];
  if (year.length !== 4 || month.length > 2 || day.length > 2) return null;
  const date = `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
  return isBusinessDate(date) ? date : null;
}

/** Como ler os números de uma célula: separador do mapeamento, ou número cru do XLSX. */
interface NumberFormat {
  readonly decimalSeparator: "." | ",";
  readonly grouping: boolean;
}

const XLSX_NUMBER: NumberFormat = { decimalSeparator: ".", grouping: false };

/** O separador de milhar só vale em grupos de três: "12.5" com vírgula decimal não vira 125. */
function hasValidGrouping(whole: string, format: NumberFormat): boolean {
  const thousands = format.decimalSeparator === "." ? "," : ".";
  if (!whole.includes(thousands)) return true;
  if (!format.grouping) return false;
  const grouped = thousands === "." ? /^\d{1,3}(\.\d{3})+$/ : /^\d{1,3}(,\d{3})+$/;
  return grouped.test(whole);
}

interface Amount {
  readonly cents: number;
  readonly negative: boolean;
}

/**
 * Célula de valor: "R$", milhar, sinal à esquerda ou parênteses (negativo). Espaço só em volta do
 * sinal e do "R$": dentro do número ele não é colado. Nulo = inválida.
 */
function parseAmount(text: string, format: NumberFormat): Amount | null {
  const wrapped = /^(?:R\$\s*)?\(\s*(.+?)\s*\)$/i.exec(text)?.[1];
  const parts = /^([+-]?)\s*(?:R\$)?\s*([+-]?)\s*(.*)$/i.exec(wrapped ?? text);
  if (!parts) return null;
  const [, outer = "", inner = "", body = ""] = parts;
  const sign = outer + inner;
  if (sign.length > 1 || (wrapped !== undefined && sign !== "") || /\s/.test(body)) return null;

  const { decimalSeparator } = format;
  const [whole = ""] = body.split(decimalSeparator);
  if (!hasValidGrouping(whole, format)) return null;
  const cents = decimalTextToCents(body, { decimalSeparator, allowNegative: false });
  if (!cents.ok || cents.value > MAX_ENTRY_CENTS) return null;
  return { cents: cents.value, negative: wrapped !== undefined || sign === "-" };
}

type Sign = "positive" | "negative";

type MoneyReading =
  /** `expenseSign` só quando a coluna é só de despesa e o sinal não decide a direção. */
  { cents: number; direction: ImportDirection; expenseSign?: Sign } | { errorCode: RowErrorCode };

const signOf = (amount: Amount): Sign => (amount.negative ? "negative" : "positive");

type ReadAmount = (column: number | null) => Amount | null | undefined;

/** Uma coluna para débito e outra para crédito: a coluna preenchida diz a direção. */
function readDebitCredit(
  read: ReadAmount,
  columns: ColumnMapping["columns"],
  salesOnly: boolean,
): MoneyReading {
  const debit = read(columns.debit);
  const credit = read(columns.credit);
  if (debit === null || credit === null || credit?.negative) {
    return { errorCode: "invalid_amount" };
  }
  const debitCents = debit?.cents ?? 0;
  const creditCents = credit?.cents ?? 0;
  if (debitCents > 0 && (creditCents > 0 || salesOnly)) return { errorCode: "invalid_amount" };
  if (creditCents > 0) return { cents: creditCents, direction: "revenue" };
  if (debit && debitCents > 0) {
    return { cents: debitCents, direction: "expense", expenseSign: signOf(debit) };
  }
  return { errorCode: debit || credit ? "zero_amount" : "empty_amount" };
}

/**
 * Valor e direção da linha. Receita nunca nasce de número negativo (estorno não vira venda);
 * despesa aceita os dois sinais, e a mistura deles é vista no arquivo inteiro.
 */
function readMoney(
  cell: (column: number | null) => string,
  formatOf: (column: number | null) => NumberFormat,
  mapping: ColumnMapping,
  kind: ImportKind,
): MoneyReading {
  const { columns } = mapping;
  const salesOnly = kind === "sales_report";
  /** `undefined` = célula vazia; nulo = inválida. */
  const read: ReadAmount = (column) =>
    cell(column) === "" ? undefined : parseAmount(cell(column), formatOf(column));
  if (mapping.direction === "debit_credit") return readDebitCredit(read, columns, salesOnly);

  const amount = read(columns.amount);
  if (amount === undefined) return { errorCode: "empty_amount" };
  if (amount === null) return { errorCode: "invalid_amount" };
  if (amount.cents === 0) return { errorCode: "zero_amount" };

  let direction: ImportDirection | undefined;
  if (salesOnly || mapping.direction === "all_revenue") direction = "revenue";
  else if (mapping.direction === "all_expense") direction = "expense";
  else if (mapping.direction === "by_sign") direction = amount.negative ? "expense" : "revenue";
  else direction = TYPE_WORDS[normalizeName(cell(columns.type))];

  if (!direction || (direction === "revenue" && amount.negative)) {
    return { errorCode: "invalid_amount" };
  }
  return {
    cents: amount.cents,
    direction,
    ...(direction === "expense" && mapping.direction !== "by_sign"
      ? { expenseSign: signOf(amount) }
      : {}),
  };
}

function parseOrders(text: string, format: NumberFormat): number | null {
  const [whole = "", fraction, ...rest] = text.split(format.decimalSeparator);
  const thousands = format.decimalSeparator === "." ? "," : ".";
  if (rest.length > 0 || (fraction !== undefined && !/^0+$/.test(fraction))) return null;
  if (!hasValidGrouping(whole, format)) return null;
  const digits = whole.replaceAll(thousands, "");
  if (!/^\d+$/.test(digits)) return null;
  const orders = Number(digits);
  return orders > 0 && orders <= MAX_ORDERS ? orders : null;
}

/**
 * Categoria ativa, compatível com a direção, que a célula cita pelo nome; pai também vale, como no
 * painel. Entre homônimas fica a sensível (na dúvida, falha fechado).
 */
function findCategory(
  catalog: CatalogSnapshot,
  text: string,
  direction: ImportDirection,
): CatalogCategory | null {
  const key = normalizeName(text);
  if (key === "") return null;
  const kinds: readonly CatalogCategory["kind"][] =
    direction === "revenue" ? ["revenue"] : ["expense", "investment", "deduction"];
  const matched = catalog.categories.filter(
    (category) =>
      category.status !== "inactive" &&
      kinds.includes(category.kind) &&
      normalizeName(category.name) === key,
  );
  return matched.find((category) => category.isSensitive !== false) ?? matched[0] ?? null;
}

/** Forma citada na célula; sem correspondência, a "Não informada" da empresa (RF08). */
function resolvePaymentMethod(catalog: CatalogSnapshot, text: string): string | null {
  const cited = text === "" ? null : findPaymentMethod(catalog, text);
  return cited?.id ?? findPaymentMethod(catalog, NOT_INFORMED_PAYMENT_METHOD)?.id ?? null;
}

/**
 * Canal da receita (RF12.R9, RF09.Obs3), como no WhatsApp: o citado; a empresa com um só canal
 * ativo usa esse; senão o padrão da unidade (ou "Não informado") com CANAL_A_REVISAR.
 */
function resolveChannel(
  ctx: Pick<InterpretContext, "catalog" | "unitDefaultChannelId">,
  text: string,
): { id: string | null; review: boolean } {
  const cited = text === "" ? null : findSalesChannel(ctx.catalog, text);
  if (cited) return { id: cited.id, review: false };
  const active = ctx.catalog.salesChannels.filter((channel) => channel.status === "active");
  const [only] = active;
  if (active.length === 1 && only) return { id: only.id, review: false };
  const fallback =
    active.find((channel) => channel.id === ctx.unitDefaultChannelId) ??
    findSalesChannel(ctx.catalog, NOT_INFORMED_SALES_CHANNEL);
  return { id: fallback?.id ?? null, review: true };
}

/** "Outras despesas" ou "Outras receitas" do cadastro; nulo se ele não a tem. */
export function fallbackCategoryId(
  catalog: CatalogSnapshot,
  direction: ImportDirection,
): string | null {
  const key = normalizeName(FALLBACK_CATEGORY[direction]);
  const found = catalog.categories.find(
    (category) => category.kind === direction && normalizeName(category.name) === key,
  );
  return found?.id ?? null;
}

/**
 * Categoria desativada vira "Outras" a revisar. A sensível fica como está (só ganha o sinal):
 * rebaixá-la para uma categoria comum mostraria a folha a quem não a vê (RF06.R3).
 */
function revalidateCategory(row: ImportRowForApply, catalog: CatalogSnapshot): ImportRowForApply {
  const category = catalog.categories.find((item) => item.id === row.categoryId);
  if (category?.status !== "inactive") return row;
  const flags: EntryFlag[] = [...new Set<EntryFlag>([...row.flags, "category_to_review"])];
  const categoryId =
    category.isSensitive === false ? fallbackCategoryId(catalog, row.direction) : row.categoryId;
  return { ...row, categoryId, flags };
}

/**
 * Linha já analisada, conferida contra o cadastro de agora: entre a prévia e a gravação a
 * categoria, a forma ou o canal podem ter sido desativados. Vale a mesma queda da interpretação.
 */
export function revalidateImportRow(
  original: ImportRowForApply,
  ctx: Pick<InterpretContext, "catalog" | "unitDefaultChannelId">,
): ImportRowForApply {
  const { catalog } = ctx;
  const row = revalidateCategory(original, catalog);
  const active = (items: readonly { id: string; status: string }[], id: string | null) =>
    items.some((item) => item.id === id && item.status === "active");
  const paymentMethodId = active(catalog.paymentMethods, row.paymentMethodId)
    ? row.paymentMethodId
    : resolvePaymentMethod(catalog, "");
  if (row.direction !== "revenue" || active(catalog.salesChannels, row.salesChannelId)) {
    return { ...row, paymentMethodId };
  }
  const channel = resolveChannel(ctx, "");
  const flags = new Set(row.flags);
  if (channel.review) flags.add("channel_to_review");
  return { ...row, paymentMethodId, salesChannelId: channel.id, flags: [...flags] };
}

function cleanSupplierName(text: string): string | null {
  const name = [...sanitizeDescription(text)].slice(0, SUPPLIER_NAME_MAX).join("").trim();
  return name.length >= SUPPLIER_NAME_MIN ? name : null;
}

const failed = (errorCode: RowErrorCode): InterpretedRow => ({ status: "error", errorCode });

interface Reading {
  readonly row: InterpretedRow;
  readonly expenseSign?: Sign;
}

function readRow(cells: readonly string[], mapping: ColumnMapping, ctx: InterpretContext): Reading {
  const { columns } = mapping;
  const cell = (column: number | null) => (column === null ? "" : (cells[column] ?? "").trim());
  const formatOf = (column: number | null): NumberFormat =>
    column !== null && ctx.numericColumns?.has(column)
      ? XLSX_NUMBER
      : { decimalSeparator: mapping.decimalSeparator, grouping: true };
  const date = (text: string) => {
    const parsed = parseDate(text, mapping.dateOrder);
    return parsed !== null && parsed >= MIN_DATE && parsed <= MAX_DATE ? parsed : null;
  };

  const occurredOn = date(cell(columns.date));
  // Competência com o mesmo limite futuro do painel (RF26.R2).
  if (!occurredOn || daysBefore(occurredOn, ctx.today) < -PANEL_FUTURE_DAYS) {
    return { row: failed("invalid_date") };
  }

  const money = readMoney(cell, formatOf, mapping, ctx.kind);
  if ("errorCode" in money) return { row: failed(money.errorCode) };
  const { direction } = money;

  const ordersText = cell(columns.orders);
  let orders: number | null = null;
  if (ordersText !== "") {
    if (direction === "expense") return { row: failed("orders_on_expense") };
    orders = parseOrders(ordersText, formatOf(columns.orders));
    if (orders === null) return { row: failed("invalid_orders") };
  }

  // Pagamento futuro é válido, como no painel (RF12.R21: "vence dia 20").
  const paidText = cell(columns.paidOn);
  const paidOn = paidText === "" ? null : date(paidText);
  if (paidText !== "" && paidOn === null) return { row: failed("invalid_date") };

  const channel = direction === "revenue" ? resolveChannel(ctx, cell(columns.salesChannel)) : null;
  const category = findCategory(ctx.catalog, cell(columns.category), direction);

  const row: InterpretedRow = {
    status: "ok",
    occurredOn,
    description:
      sanitizeDescription(cell(columns.description)) ||
      (ctx.kind === "sales_report" ? NO_DESCRIPTION_SALE : NO_DESCRIPTION),
    amountCents: money.cents,
    direction,
    categoryName: category?.name ?? null,
    categoryId: category?.id ?? null,
    paymentMethodId: resolvePaymentMethod(ctx.catalog, cell(columns.paymentMethod)),
    salesChannelId: channel?.id ?? null,
    supplierName: cleanSupplierName(cell(columns.supplier)),
    orders,
    paidOn,
    flags: channel?.review ? ["channel_to_review"] : [],
  };
  return money.expenseSign ? { row, expenseSign: money.expenseSign } : { row };
}

/**
 * Uma linha do arquivo virando lançamento (RF35.R2): o mapeamento diz onde está cada campo e o
 * sistema converte. Data, valor ou pedidos que não se lê com certeza são erro, nunca palpite.
 * Não marca DATA_ANTIGA (RF35.Obs7). Para o arquivo, use `interpretImportRows`.
 */
export function interpretImportRow(
  cells: readonly string[],
  mapping: ColumnMapping,
  ctx: InterpretContext,
): InterpretedRow {
  return readRow(cells, mapping, ctx).row;
}

/**
 * Todas as linhas de dados do arquivo, na mesma ordem. Numa coluna só de despesa (`all_expense`,
 * despesas de `by_column`, coluna de débito) com valores positivos e negativos, o sinal em minoria
 * é estorno ou engano: vira `mixed_sign`. No empate, erram os negativos. `numericColumnsByRow`,
 * se dado, tem na posição de cada linha as colunas numéricas dela (XLSX).
 */
export function interpretImportRows(
  rows: readonly (readonly string[])[],
  mapping: ColumnMapping,
  ctx: InterpretContext,
  numericColumnsByRow?: readonly ReadonlySet<number>[],
): InterpretedRow[] {
  const readings = rows.map((cells, index) => {
    const numericColumns = numericColumnsByRow?.[index];
    return readRow(cells, mapping, numericColumns ? { ...ctx, numericColumns } : ctx);
  });
  const count = (sign: Sign) => readings.filter((item) => item.expenseSign === sign).length;
  const negative = count("negative");
  const positive = count("positive");
  if (negative === 0 || positive === 0) return readings.map((item) => item.row);
  const wrong: Sign = negative <= positive ? "negative" : "positive";
  return readings.map((item) => (item.expenseSign === wrong ? failed("mixed_sign") : item.row));
}
