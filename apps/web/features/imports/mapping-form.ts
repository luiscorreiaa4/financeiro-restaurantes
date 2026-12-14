import type { ColumnMapping, ImportDirectionRule } from "@app/core";
import type { ImportItem } from "@app/core/contracts";
import { IMPORT_MAPPABLE_KINDS, type ImportMappingBody } from "@app/core/contracts";

export type MappableKind = (typeof IMPORT_MAPPABLE_KINDS)[number];
export type MappingField = keyof ColumnMapping["columns"];

export const MAPPING_FIELD_LABELS: Record<MappingField, string> = {
  date: "Data",
  description: "Descrição",
  amount: "Valor",
  debit: "Débito",
  credit: "Crédito",
  type: "Tipo (receita/despesa)",
  category: "Categoria",
  paymentMethod: "Forma de pagamento",
  salesChannel: "Canal de venda",
  supplier: "Fornecedor",
  orders: "Pedidos",
  paidOn: "Data de pagamento",
};

/** Ordem em que os campos aparecem na tela. */
export const MAPPING_FIELDS = Object.keys(MAPPING_FIELD_LABELS) as readonly MappingField[];

export const DIRECTION_LABELS: Record<ImportDirectionRule, string> = {
  by_sign: "Pelo sinal do valor",
  by_column: "Pela coluna de tipo",
  debit_credit: "Colunas de débito e crédito",
  all_expense: "Tudo é despesa",
  all_revenue: "Tudo é receita",
};

export const DATE_ORDER_LABELS: Record<ColumnMapping["dateOrder"], string> = {
  dmy: "Dia/mês/ano",
  ymd: "Ano-mês-dia",
  mdy: "Mês/dia/ano",
};

export const DECIMAL_SEPARATOR_LABELS: Record<ColumnMapping["decimalSeparator"], string> = {
  ",": "Vírgula (1.234,56)",
  ".": "Ponto (1,234.56)",
};

export const MAPPABLE_KIND_LABELS: Record<MappableKind, string> = {
  spreadsheet_entries: "Planilha de lançamentos",
  sales_report: "Relatório de vendas",
  bank_statement: "Extrato bancário (OFX ou CSV)",
};

/** O que a pessoa edita: as colunas, as regras de leitura e o tipo do lote. A linha do cabeçalho não muda. */
export type MappingFormValues = {
  columns: ColumnMapping["columns"];
  direction: ImportDirectionRule;
  dateOrder: ColumnMapping["dateOrder"];
  decimalSeparator: ColumnMapping["decimalSeparator"];
  kind: MappableKind;
};

function isMappable(kind: ImportItem["kind"]): kind is MappableKind {
  return (IMPORT_MAPPABLE_KINDS as readonly string[]).includes(kind);
}

/** Parte do mapeamento atual do lote (o da IA ou o que a pessoa aplicou antes). */
export function initialMappingForm(item: ImportItem): MappingFormValues {
  if (item.mapping === null || !isMappable(item.kind)) {
    throw new Error("Lote sem mapeamento editável");
  }
  const { columns, direction, dateOrder, decimalSeparator } = item.mapping;
  return { columns: { ...columns }, direction, dateOrder, decimalSeparator, kind: item.kind };
}

/** Corpo do `PATCH mapping`: `kind` só se mudou, e `expectedVersion` é a versão que a tela leu. */
export function buildMappingBody(form: MappingFormValues, item: ImportItem): ImportMappingBody {
  if (item.mapping === null) throw new Error("Lote sem mapeamento editável");
  const { columns, direction, dateOrder, decimalSeparator } = form;
  const body: ImportMappingBody = {
    mapping: {
      headerRow: item.mapping.headerRow,
      columns: { ...columns },
      direction,
      dateOrder,
      decimalSeparator,
    },
    expectedVersion: item.version,
  };
  if (form.kind !== item.kind) body.kind = form.kind;
  return body;
}
