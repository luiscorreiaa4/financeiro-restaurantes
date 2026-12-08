import type { AiUsageRecord, ColumnMapping } from "@app/core";
import { describe, expect, it } from "vitest";
import { createFakeLlmClient } from "../testing";
import { createClaudeColumnMapper } from "./claude-column-mapper";

const MODEL = "claude-haiku-5-5";
const HEADER = ["Data", "Histórico", "Valor"];

const MAPPING: ColumnMapping = {
  headerRow: 3,
  columns: {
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
  },
  direction: "by_sign",
  dateOrder: "dmy",
  decimalSeparator: ",",
};

const input = {
  kind: "spreadsheet_entries" as const,
  header: HEADER,
  sample: [["01/11/2026", "Carne", "-10,00"]],
};

describe("createClaudeColumnMapper", () => {
  it("devolve o mapeamento com headerRow zerado (quem sabe a linha do cabeçalho é o sistema)", async () => {
    const llm = createFakeLlmClient([{ json: MAPPING }]);
    const usage: AiUsageRecord[] = [];
    const result = await createClaudeColumnMapper({ llm, model: MODEL }).suggest({
      ...input,
      onUsage: (record) => usage.push(record),
    });
    expect(result).toEqual({ ok: true, value: { ...MAPPING, headerRow: 0 } });
    expect(llm.requests[0]?.model).toBe(MODEL);
    expect(usage).toHaveLength(1);
  });

  it("manda no máximo 5 linhas de amostra e corta célula longa", async () => {
    const llm = createFakeLlmClient([{ json: MAPPING }]);
    await createClaudeColumnMapper({ llm, model: MODEL }).suggest({
      ...input,
      sample: Array.from({ length: 8 }, (_, i) => ["01/11/2026", `linha-${i}`, "x".repeat(500)]),
    });
    const text = llm.requests[0]?.messages[0]?.text ?? "";
    expect(text).toContain("linha-4");
    expect(text).not.toContain("linha-5");
    expect(text).not.toContain("x".repeat(81));
  });

  it("recusa índice de coluna fora do cabeçalho", async () => {
    const llm = createFakeLlmClient([
      { json: { ...MAPPING, columns: { ...MAPPING.columns, supplier: 3 } } },
    ]);
    const result = await createClaudeColumnMapper({ llm, model: MODEL }).suggest(input);
    expect(result).toEqual({ ok: false, error: { code: "mapping_failed" } });
  });

  it("resposta fora do schema vira mapping_failed e o uso é registrado mesmo assim", async () => {
    const llm = createFakeLlmClient([{ json: { columns: {} } }]);
    const usage: AiUsageRecord[] = [];
    const result = await createClaudeColumnMapper({ llm, model: MODEL }).suggest({
      ...input,
      onUsage: (record) => usage.push(record),
    });
    expect(result).toEqual({ ok: false, error: { code: "mapping_failed" } });
    expect(usage).toHaveLength(1);
  });

  it("falha da chamada vira mapping_failed", async () => {
    const llm = createFakeLlmClient([]);
    const result = await createClaudeColumnMapper({ llm, model: MODEL }).suggest(input);
    expect(result).toEqual({ ok: false, error: { code: "mapping_failed" } });
  });
});
