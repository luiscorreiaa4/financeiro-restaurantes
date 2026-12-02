import type { AiUsageRecord } from "@app/core";
import { describe, expect, it } from "vitest";
import { buildQuerySystem, buildQueryUserText, QUERY_TOOLS } from "../query/query-prompt";
import { createFakeLlmClient, type ScriptedToolResponse } from "../testing";
import { createClaudeQueryInterpreter } from "./claude-query-interpreter";
import { toInputSchema } from "./llm-client";

const MODEL = "claude-haiku-5-5";
const INPUT = {
  text: "quanto vendi mês passado?",
  units: ["Centro", "Praia"],
  today: "2026-12-02",
};

function setup(script: readonly ScriptedToolResponse[]) {
  const llm = createFakeLlmClient([], script);
  return { llm, interpreter: createClaudeQueryInterpreter({ llm, model: MODEL }) };
}

describe("createClaudeQueryInterpreter", () => {
  it("ferramenta resumo vira consulta summary", async () => {
    const { interpreter, llm } = setup([
      { toolName: "resumo", input: { period: { kind: "last_month" }, unit: { kind: "all" } } },
    ]);
    const result = await interpreter.interpret(INPUT);
    expect(result).toEqual({
      ok: true,
      value: {
        kind: "query",
        query: { query: "summary", period: { kind: "last_month" }, unit: { kind: "all" } },
      },
    });
    const request = llm.toolRequests[0];
    expect(request?.model).toBe(MODEL);
    expect(request?.tools.map((tool) => tool.name)).toEqual([
      "resumo",
      "meus_lancamentos",
      "perguntar",
    ]);
  });

  it("ferramenta meus_lancamentos vira my_entries", async () => {
    const { interpreter } = setup([
      {
        toolName: "meus_lancamentos",
        input: { period: { kind: "today" }, unit: { kind: "named", name: "Praia" } },
      },
    ]);
    const result = await interpreter.interpret(INPUT);
    expect(result).toMatchObject({
      ok: true,
      value: { kind: "query", query: { query: "my_entries", unit: { name: "Praia" } } },
    });
  });

  it("ferramenta perguntar vira ask", async () => {
    const { interpreter } = setup([{ toolName: "perguntar", input: { question: "De que mês?" } }]);
    const result = await interpreter.interpret(INPUT);
    expect(result).toEqual({ ok: true, value: { kind: "ask", question: "De que mês?" } });
  });

  it("entrada inválida é ExtractionInvalid", async () => {
    const { interpreter } = setup([
      {
        toolName: "resumo",
        input: { period: { kind: "month", month: 13, year: null }, unit: { kind: "all" } },
      },
    ]);
    const result = await interpreter.interpret(INPUT);
    expect(result).toMatchObject({ ok: false, error: { code: "ExtractionInvalid" } });
  });

  it("sem ferramenta ou ferramenta desconhecida é ExtractionInvalid", async () => {
    const { interpreter } = setup([{ toolName: null }, { toolName: "outra", input: {} }]);
    expect(await interpreter.interpret(INPUT)).toMatchObject({ ok: false });
    expect(await interpreter.interpret(INPUT)).toMatchObject({
      ok: false,
      error: { code: "ExtractionInvalid" },
    });
  });

  it("recusa vira LlmRefused", async () => {
    const { interpreter } = setup([{ stopReason: "refusal", toolName: null }]);
    const result = await interpreter.interpret(INPUT);
    expect(result).toMatchObject({ ok: false, error: { code: "LlmRefused" } });
  });

  it("um registro de uso por chamada, inclusive na falha", async () => {
    const { interpreter } = setup([
      { toolName: "perguntar", input: { question: "?" } },
      { toolName: null },
    ]);
    const usage: AiUsageRecord[] = [];
    await interpreter.interpret({ ...INPUT, onUsage: (u) => usage.push(u) });
    await interpreter.interpret({ ...INPUT, onUsage: (u) => usage.push(u) });
    expect(usage).toHaveLength(2);
    expect(usage[0]?.model).toBe(MODEL);
  });
});

describe("prompt do interpretador", () => {
  it("lista as unidades, a data de hoje e proíbe calcular valores", () => {
    const system = buildQuerySystem()
      .map((block) => block.text)
      .join("\n");
    expect(system).toMatch(/nunca calcule/i);
    expect(system).toContain("geral");
    const user = buildQueryUserText({
      text: "resumo",
      units: ["Centro", "Praia"],
      today: "2026-12-02",
    });
    expect(user).toContain("2026-12-02");
    expect(user).toContain("Centro");
    expect(user).toContain("Praia");
    expect(user).toContain('"""\nresumo\n"""');
  });
});

describe("esquemas das ferramentas", () => {
  it("cada input_schema é um objeto com os campos obrigatórios esperados", () => {
    const required: Record<string, string[]> = {
      resumo: ["period", "unit"],
      meus_lancamentos: ["period", "unit"],
      perguntar: ["question"],
    };
    expect(QUERY_TOOLS.map((tool) => tool.name).sort()).toEqual(Object.keys(required).sort());
    for (const tool of QUERY_TOOLS) {
      const expected = required[tool.name];
      // Ferramenta nova sem campos esperados aqui falha, em vez de passar com lista vazia.
      if (expected === undefined) throw new Error(`ferramenta sem campos esperados: ${tool.name}`);
      const schema = toInputSchema(tool.schema) as { type: string; required?: string[] };
      expect(schema.type).toBe("object");
      expect([...(schema.required ?? [])].sort()).toEqual([...expected].sort());
    }
  });

  it("resposta sem ferramenta (só texto) é ExtractionInvalid", async () => {
    const { interpreter } = setup([{ stopReason: "end_turn", toolName: null }]);
    expect(await interpreter.interpret(INPUT)).toMatchObject({
      ok: false,
      error: { code: "ExtractionInvalid" },
    });
  });
});
