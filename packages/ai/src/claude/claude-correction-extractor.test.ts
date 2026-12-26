import type { CorrectionResult } from "@app/core";
import { describe, expect, it } from "vitest";
import { createFakeLlmClient } from "../testing";
import { createClaudeCorrectionExtractor } from "./claude-correction-extractor";

const MODELS = { default: "claude-haiku-5-5", advanced: "claude-sonnet-5-5" };
const valid: CorrectionResult = {
  intent: "correct",
  targets: [],
  changes: {
    description: null,
    occurred_on: null,
    quantity: null,
    quantity_unit: null,
    total_cents: 40000,
    category_hint: null,
    payment_method_hint: null,
    sales_channel_hint: null,
  },
  question: null,
};
const extract = (
  llm: ReturnType<typeof createFakeLlmClient>,
  extra: Partial<Parameters<ReturnType<typeof createClaudeCorrectionExtractor>["extract"]>[0]> = {},
) =>
  createClaudeCorrectionExtractor({ llm, models: MODELS }).extract({
    text: "foi 400",
    entries: [{ position: 1, summary: "Camarão — R$ 450,00 — 2026-10-30" }],
    today: "2026-10-30",
    ...extra,
  });

describe("R18 F2 permissão antes da segunda chamada do corretor", () => {
  it("saída inválida e permissão negada: não chama de novo e devolve o erro próprio", async () => {
    const llm = createFakeLlmClient([{ text: "lixo" }, { json: valid }]);
    const usage: unknown[] = [];
    const seen: number[] = [];
    const outcome = await extract(llm, {
      onUsage: (record) => usage.push(record),
      mayCallAgain: async () => {
        seen.push(llm.requests.length);
        return false;
      },
    });
    expect(outcome).toEqual({ ok: false, error: { code: "ai_call_denied" } });
    expect(llm.requests).toHaveLength(1);
    expect(usage).toHaveLength(1);
    expect(seen).toEqual([1]);
  });

  it("saída inválida e permissão dada: a segunda chamada acontece", async () => {
    const llm = createFakeLlmClient([{ text: "lixo" }, { json: valid }]);
    const seen: number[] = [];
    const outcome = await extract(llm, {
      mayCallAgain: async () => {
        seen.push(llm.requests.length);
        return true;
      },
    });
    expect(outcome.ok && outcome.value.result).toEqual(valid);
    expect(llm.requests.map((request) => request.model)).toEqual([MODELS.default, MODELS.advanced]);
    expect(seen).toEqual([1]);
  });

  it("saída inválida sem a dependência: a segunda chamada acontece", async () => {
    const llm = createFakeLlmClient([{ text: "lixo" }, { json: valid }]);
    expect((await extract(llm)).ok).toBe(true);
    expect(llm.requests).toHaveLength(2);
  });

  it("primeira resposta boa: a permissão nem é consultada", async () => {
    const llm = createFakeLlmClient([{ json: valid }]);
    const outcome = await extract(llm, {
      mayCallAgain: async () => {
        throw new Error("não devia consultar");
      },
    });
    expect(outcome.ok).toBe(true);
  });
});
