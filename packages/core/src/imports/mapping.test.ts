import { describe, expect, it } from "vitest";
import { ColumnMappingSchema } from "./mapping";

const columns = {
  date: 0,
  description: 1,
  amount: 2,
  debit: null,
  credit: null,
  type: null,
  category: null,
  paymentMethod: null,
  salesChannel: null,
  supplier: null,
  orders: null,
  paidOn: null,
};
const mapping = {
  headerRow: 0,
  columns,
  direction: "by_sign",
  dateOrder: "dmy",
  decimalSeparator: ",",
};

const accepts = (value: unknown) => ColumnMappingSchema.safeParse(value).success;

describe("mapeamento das colunas (RF35.R2)", () => {
  it("aceita o mapeamento completo", () => {
    expect(accepts(mapping)).toBe(true);
  });

  it("recusa campo desconhecido, no topo e nas colunas", () => {
    expect(accepts({ ...mapping, extra: 1 })).toBe(false);
    expect(accepts({ ...mapping, columns: { ...columns, extra: 1 } })).toBe(false);
  });

  it("recusa índice negativo ou quebrado", () => {
    expect(accepts({ ...mapping, columns: { ...columns, date: -1 } })).toBe(false);
    expect(accepts({ ...mapping, columns: { ...columns, amount: 1.5 } })).toBe(false);
    expect(accepts({ ...mapping, headerRow: -1 })).toBe(false);
  });

  it("recusa regra de direção, ordem de data ou separador fora da lista", () => {
    expect(accepts({ ...mapping, direction: "guess" })).toBe(false);
    expect(accepts({ ...mapping, dateOrder: "ydm" })).toBe(false);
    expect(accepts({ ...mapping, decimalSeparator: ";" })).toBe(false);
  });
});
