import { z } from "zod";

export type ImportDirectionRule =
  | "by_sign"
  | "by_column"
  | "debit_credit"
  | "all_expense"
  | "all_revenue";

/** Coluna do arquivo (base zero) de cada campo do lançamento (RF35.R2); nulo = não existe. */
export interface ColumnMapping {
  headerRow: number;
  columns: {
    date: number | null;
    description: number | null;
    amount: number | null;
    debit: number | null;
    credit: number | null;
    type: number | null;
    category: number | null;
    paymentMethod: number | null;
    salesChannel: number | null;
    supplier: number | null;
    orders: number | null;
    paidOn: number | null;
  };
  direction: ImportDirectionRule;
  dateOrder: "dmy" | "ymd" | "mdy";
  decimalSeparator: "," | ".";
}

/**
 * Cabeçalho e primeiras linhas do arquivo, guardados pela análise (já sem CPF nem cartão) para a
 * pessoa mapear as colunas: a API nunca relê o arquivo.
 */
export const IMPORT_PREVIEW_LIMITS = { sampleRows: 5, columns: 256, cellChars: 80 } as const;

export interface ImportPreview {
  headerRow: number;
  header: string[];
  sample: string[][];
}

export const ImportPreviewSchema: z.ZodType<ImportPreview> = z.strictObject({
  headerRow: z.number().int().min(0),
  header: z.array(z.string()),
  sample: z.array(z.array(z.string())),
});

const index = z.number().int().min(0);
const column = index.nullable();

export const ColumnMappingSchema: z.ZodType<ColumnMapping> = z.strictObject({
  headerRow: index,
  columns: z.strictObject({
    date: column,
    description: column,
    amount: column,
    debit: column,
    credit: column,
    type: column,
    category: column,
    paymentMethod: column,
    salesChannel: column,
    supplier: column,
    orders: column,
    paidOn: column,
  }),
  direction: z.enum(["by_sign", "by_column", "debit_credit", "all_expense", "all_revenue"]),
  dateOrder: z.enum(["dmy", "ymd", "mdy"]),
  decimalSeparator: z.enum([",", "."]),
});
