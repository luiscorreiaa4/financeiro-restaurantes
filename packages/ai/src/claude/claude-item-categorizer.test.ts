import { describe, expect, it } from "vitest";
import { createFakeLlmClient } from "../testing";
import { createClaudeItemCategorizer } from "./claude-item-categorizer";

const CATEGORIES = ["Carnes", "Limpeza", "Outras despesas"];
const MODEL = "claude-haiku-5-5";

function item(description: string) {
  return { description, ncm: null };
}

describe("createClaudeItemCategorizer", () => {
  it("nome fora da lista vira null e o nome certo volta como está na lista", async () => {
    const llm = createFakeLlmClient([
      {
        json: {
          results: [
            { index: 1, category: "carnes" },
            { index: 2, category: "Categoria inventada" },
            { index: 3, category: null },
          ],
        },
      },
    ]);
    const result = await createClaudeItemCategorizer({ llm, model: MODEL }).categorize({
      kind: "expense",
      items: [item("Alcatra"), item("Coisa"), item("Algo")],
      categories: CATEGORIES,
    });
    expect(result).toEqual({ ok: true, value: ["Carnes", null, null] });
    expect(llm.requests[0]?.model).toBe(MODEL);
  });

  it("índices fora de ordem são reordenados e índice inválido é ignorado", async () => {
    const llm = createFakeLlmClient([
      {
        json: {
          results: [
            { index: 2, category: "Limpeza" },
            { index: 9, category: "Carnes" },
            { index: 1, category: "Carnes" },
          ],
        },
      },
    ]);
    const result = await createClaudeItemCategorizer({ llm, model: MODEL }).categorize({
      kind: "expense",
      items: [item("Picanha"), item("Detergente")],
      categories: CATEGORIES,
    });
    expect(result).toEqual({ ok: true, value: ["Carnes", "Limpeza"] });
  });

  it("230 itens viram 3 chamadas e cada uma registra o uso", async () => {
    const llm = createFakeLlmClient([
      { json: { results: [{ index: 1, category: "Carnes" }] } },
      { json: { results: [{ index: 1, category: "Limpeza" }] } },
      { json: { results: [{ index: 30, category: "Carnes" }] } },
    ]);
    const usage: unknown[] = [];
    const items = Array.from({ length: 230 }, (_, i) => item(`Item ${i}`));
    const result = await createClaudeItemCategorizer({ llm, model: MODEL }).categorize({
      kind: "expense",
      items,
      categories: CATEGORIES,
      onUsage: (record) => usage.push(record),
    });
    expect(llm.requests).toHaveLength(3);
    expect(usage).toHaveLength(3);
    expect(result.ok && result.value[0]).toBe("Carnes");
    expect(result.ok && result.value[100]).toBe("Limpeza");
    expect(result.ok && result.value[229]).toBe("Carnes");
    expect(result.ok && result.value[1]).toBeNull();
  });

  it("recusa, texto quebrado ou schema errado viram categorization_failed", async () => {
    for (const response of [
      { stopReason: "refusal" },
      { text: "não é json" },
      { json: { results: "x" } },
    ]) {
      const llm = createFakeLlmClient([response]);
      const result = await createClaudeItemCategorizer({ llm, model: MODEL }).categorize({
        kind: "expense",
        items: [item("Alcatra")],
        categories: CATEGORIES,
      });
      expect(result).toEqual({ ok: false, error: { code: "categorization_failed" } });
    }
  });

  it("a descrição e o NCM vão ao modelo; valor nunca (a porta nem recebe valor)", async () => {
    const llm = createFakeLlmClient([{ json: { results: [] } }]);
    await createClaudeItemCategorizer({ llm, model: MODEL }).categorize({
      kind: "revenue",
      items: [{ description: "Feijoada", ncm: "16025000" }],
      categories: ["Vendas"],
    });
    const text = llm.requests[0]?.messages[0]?.text ?? "";
    expect(text).toContain("Feijoada");
    expect(text).toContain("NCM 16025000");
    expect(text).toContain("receita");
  });
});

describe("R18 F2 permissão antes de cada bloco seguinte do categorizador", () => {
  const block = { json: { results: [{ index: 1, category: "Carnes" }] } };
  const categorize = (
    llm: ReturnType<typeof createFakeLlmClient>,
    count: number,
    extra: Partial<Parameters<ReturnType<typeof createClaudeItemCategorizer>["categorize"]>[0]>,
  ) =>
    createClaudeItemCategorizer({ llm, model: MODEL }).categorize({
      kind: "expense",
      items: Array.from({ length: count }, (_, i) => item(`Item ${i}`)),
      categories: CATEGORIES,
      ...extra,
    });

  it.each([
    ["no segundo bloco", 1],
    ["no terceiro bloco", 2],
  ])("negada %s: para ali, sem devolver o resultado parcial", async (_, allowedCalls) => {
    const llm = createFakeLlmClient([block, block, block]);
    const usage: unknown[] = [];
    const result = await categorize(llm, 230, {
      onUsage: (record) => usage.push(record),
      mayCallAgain: async () => llm.requests.length < allowedCalls,
    });
    expect(result).toEqual({ ok: false, error: { code: "ai_call_denied" } });
    expect(llm.requests).toHaveLength(allowedCalls);
    expect(usage).toHaveLength(allowedCalls);
  });

  it("dada: consulta antes de cada bloco, menos o primeiro", async () => {
    const llm = createFakeLlmClient([block, block, block]);
    const seen: number[] = [];
    const result = await categorize(llm, 230, {
      mayCallAgain: async () => {
        seen.push(llm.requests.length);
        return true;
      },
    });
    expect(result.ok).toBe(true);
    expect(llm.requests).toHaveLength(3);
    expect(seen).toEqual([1, 2]);
  });

  it("sem a dependência: todos os blocos são chamados", async () => {
    const llm = createFakeLlmClient([block, block]);
    expect((await categorize(llm, 101, {})).ok).toBe(true);
    expect(llm.requests).toHaveLength(2);
  });

  it("até 100 itens: a permissão nem é consultada", async () => {
    const llm = createFakeLlmClient([block]);
    const result = await categorize(llm, 100, {
      mayCallAgain: async () => {
        throw new Error("não devia consultar");
      },
    });
    expect(result.ok).toBe(true);
  });
});
