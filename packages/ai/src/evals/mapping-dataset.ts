import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { type ColumnMapping, ColumnMappingSchema, IMPORT_KINDS } from "@app/core";
import { z } from "zod";

const COLUMN_NAMES = [
  "date",
  "description",
  "amount",
  "debit",
  "credit",
  "type",
  "category",
  "paymentMethod",
  "salesChannel",
  "supplier",
  "orders",
  "paidOn",
] as const;

const CaseSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(IMPORT_KINDS),
  header: z.array(z.string()).min(1),
  sample: z.array(z.array(z.string())).min(1),
  expected: z.object({
    columns: z.partialRecord(z.enum(COLUMN_NAMES), z.number().int()),
    direction: z.string(),
    dateOrder: z.string(),
    decimalSeparator: z.string(),
  }),
});

export type MappingEvalCase = Omit<z.infer<typeof CaseSchema>, "expected"> & {
  expected: ColumnMapping;
};

export function parseMappingDataset(content: string): MappingEvalCase[] {
  return content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"))
    .map((line) => {
      const parsed = CaseSchema.parse(JSON.parse(line));
      const columns = Object.fromEntries(
        COLUMN_NAMES.map((name) => [name, parsed.expected.columns[name] ?? null]),
      );
      const expected = ColumnMappingSchema.parse({ ...parsed.expected, headerRow: 0, columns });
      return { ...parsed, expected };
    });
}

export function loadMappingDataset(): MappingEvalCase[] {
  return parseMappingDataset(
    readFileSync(fileURLToPath(new URL("./mapping-dataset.jsonl", import.meta.url)), "utf8"),
  );
}

/** Campos conferidos: as 12 colunas, a direção, a ordem da data e o separador decimal. */
export function scoreMapping(
  expected: ColumnMapping,
  got: ColumnMapping | null,
): { hits: number; total: number; wrong: string[] } {
  const fields: [string, unknown, unknown][] = [
    ...COLUMN_NAMES.map((name): [string, unknown, unknown] => [
      name,
      expected.columns[name],
      got?.columns[name],
    ]),
    ["direction", expected.direction, got?.direction],
    ["dateOrder", expected.dateOrder, got?.dateOrder],
    ["decimalSeparator", expected.decimalSeparator, got?.decimalSeparator],
  ];
  const wrong = fields.filter(([, want, have]) => want !== have).map(([name]) => name);
  return { hits: fields.length - wrong.length, total: fields.length, wrong };
}
