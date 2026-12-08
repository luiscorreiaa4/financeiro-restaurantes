import { describe, expect, it } from "vitest";
import { loadMappingDataset, scoreMapping } from "./mapping-dataset";

describe("dataset de mapeamento", () => {
  it("tem 10 casos válidos, com índices dentro do cabeçalho", () => {
    const cases = loadMappingDataset();
    expect(cases).toHaveLength(10);
    for (const { header, expected } of cases) {
      for (const index of Object.values(expected.columns)) {
        if (index !== null) expect(index).toBeLessThan(header.length);
      }
    }
  });

  it("conta os campos certos e lista os errados", () => {
    const [first] = loadMappingDataset();
    if (!first) throw new Error("dataset vazio");
    expect(scoreMapping(first.expected, first.expected)).toEqual({
      hits: 15,
      total: 15,
      wrong: [],
    });
    const got = { ...first.expected, direction: "all_expense" as const };
    expect(scoreMapping(first.expected, got).wrong).toEqual(["direction"]);
    expect(scoreMapping(first.expected, null).hits).toBe(0);
  });
});
