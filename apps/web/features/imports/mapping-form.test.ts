import { describe, expect, it } from "vitest";
import { importFixture, mappingFixture } from "./imports-test-helpers";
import {
  buildMappingBody,
  DIRECTION_LABELS,
  initialMappingForm,
  MAPPING_FIELD_LABELS,
} from "./mapping-form";

const item = importFixture({
  kind: "spreadsheet_entries",
  version: 4,
  mapping: mappingFixture({ headerRow: 2 }),
});

describe("formulário de mapeamento (RF35.R2)", () => {
  it("todo campo e toda regra de direção têm rótulo", () => {
    expect(Object.keys(MAPPING_FIELD_LABELS).sort()).toEqual(
      Object.keys(mappingFixture().columns).sort(),
    );
    expect(Object.keys(DIRECTION_LABELS).sort()).toEqual(
      ["all_expense", "all_revenue", "by_column", "by_sign", "debit_credit"].sort(),
    );
  });

  it("começa pelo mapeamento atual do lote", () => {
    const form = initialMappingForm(item);
    expect(form.columns.amount).toBe(2);
    expect(form.direction).toBe("by_sign");
    expect(form.kind).toBe("spreadsheet_entries");
  });

  it("sem mudança de tipo o corpo não leva kind, e leva expectedVersion e headerRow do lote", () => {
    const body = buildMappingBody(initialMappingForm(item), item);
    expect(body).toEqual({ mapping: mappingFixture({ headerRow: 2 }), expectedVersion: 4 });
    expect("kind" in body).toBe(false);
  });

  it("tipo trocado vai no corpo, e coluna escolhida entra no mapeamento", () => {
    const form = initialMappingForm(item);
    form.kind = "sales_report";
    form.columns.category = 3;
    form.columns.amount = null;
    form.direction = "all_revenue";
    form.dateOrder = "ymd";
    form.decimalSeparator = ".";
    const body = buildMappingBody(form, item);
    expect(body.kind).toBe("sales_report");
    expect(body.mapping.columns.category).toBe(3);
    expect(body.mapping.columns.amount).toBeNull();
    expect(body.mapping).toMatchObject({
      headerRow: 2,
      direction: "all_revenue",
      dateOrder: "ymd",
      decimalSeparator: ".",
    });
  });

  it("lote sem mapeamento não gera corpo", () => {
    expect(() => initialMappingForm(importFixture({ mapping: null }))).toThrow();
  });
});
