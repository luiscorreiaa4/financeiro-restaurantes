import type { AiUsageRecord } from "@app/core";
import { describe, expect, it } from "vitest";
import { z } from "zod";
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
      "por_categoria",
      "por_fornecedor",
      "por_forma_pagamento",
      "por_canal",
      "evolucao",
      "preco_insumo",
      "perguntar",
    ]);
    // Sem strict: o tool use estrito aceita no máximo 16 parâmetros com tipo união (anyOf) somando
    // todos os schemas da requisição ("Schema complexity limits", structured outputs em
    // platform.claude.com). Estas ferramentas passam disso e a API devolveria 400.
    expect(request?.tools.some((tool) => "strict" in tool)).toBe(false);
  });

  it("por_categoria com item vira by_category", async () => {
    const { interpreter } = setup([
      {
        toolName: "por_categoria",
        input: {
          period: { kind: "month", month: 9, year: null },
          unit: { kind: "current" },
          item: "bebidas",
          type: null,
        },
      },
    ]);
    expect(await interpreter.interpret(INPUT)).toEqual({
      ok: true,
      value: {
        kind: "query",
        query: {
          query: "by_category",
          period: { kind: "month", month: 9, year: null },
          unit: { kind: "current" },
          item: "bebidas",
          type: null,
        },
      },
    });
  });

  it("cada ferramenta nova vira o tipo da consulta", async () => {
    const base = { period: { kind: "last_month" }, unit: { kind: "all" } };
    const cases = [
      ["por_fornecedor", { ...base, item: null }, "by_supplier"],
      ["por_forma_pagamento", { ...base, item: "pix", type: "revenue" }, "by_payment_method"],
      ["por_canal", { ...base, item: null }, "by_sales_channel"],
      ["evolucao", base, "evolution"],
      ["preco_insumo", { ...base, item: "arroz" }, "item_price"],
    ] as const;
    for (const [toolName, input, query] of cases) {
      const { interpreter } = setup([{ toolName, input }]);
      expect(await interpreter.interpret(INPUT)).toMatchObject({
        ok: true,
        value: { kind: "query", query: { query } },
      });
    }
  });

  it('type "unspecified" vira null e literal JSON de texto é desembrulhado', async () => {
    const base = { period: { kind: "this_month" }, unit: { kind: "current" }, item: null };
    const cases = [
      ["unspecified", null],
      ['"expense"', "expense"],
      ['"unspecified"', null],
      ["revenue", "revenue"],
    ] as const;
    for (const [type, expected] of cases) {
      const { interpreter } = setup([{ toolName: "por_categoria", input: { ...base, type } }]);
      expect(await interpreter.interpret(INPUT)).toMatchObject({
        ok: true,
        value: { kind: "query", query: { query: "by_category", type: expected } },
      });
    }
  });

  it("type fora do enum continua inválido, mesmo codificado", async () => {
    const base = { period: { kind: "this_month" }, unit: { kind: "current" }, item: null };
    for (const type of ['{"kind": "expense"}', '"lucro"', "ambos", '"expense']) {
      const { interpreter } = setup([
        { toolName: "por_forma_pagamento", input: { ...base, type } },
      ]);
      expect(await interpreter.interpret(INPUT)).toMatchObject({
        ok: false,
        error: { code: "ExtractionInvalid" },
      });
    }
  });

  it("preco_insumo sem item é ExtractionInvalid", async () => {
    const base = { period: { kind: "last_month" }, unit: { kind: "all" } };
    const { interpreter } = setup([
      { toolName: "preco_insumo", input: { ...base, item: null } },
      { toolName: "preco_insumo", input: base },
    ]);
    for (let i = 0; i < 2; i++) {
      expect(await interpreter.interpret(INPUT)).toMatchObject({
        ok: false,
        error: { code: "ExtractionInvalid" },
      });
    }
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
      por_categoria: ["period", "unit", "item", "type"],
      por_fornecedor: ["period", "unit", "item"],
      por_forma_pagamento: ["period", "unit", "item", "type"],
      por_canal: ["period", "unit", "item"],
      evolucao: ["period", "unit"],
      preco_insumo: ["period", "unit", "item"],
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

  it("o schema enviado é o do Zod, com as dicas, e additionalProperties false em todo objeto", () => {
    const walk = (node: unknown, path: string) => {
      if (Array.isArray(node)) {
        for (const [index, item] of node.entries()) walk(item, `${path}[${index}]`);
        return;
      }
      if (typeof node !== "object" || node === null) return;
      const record = node as Record<string, unknown>;
      if (record.type === "object") {
        expect(record.additionalProperties, `${path} sem additionalProperties`).toBe(false);
      }
      for (const [key, value] of Object.entries(record)) walk(value, `${path}.${key}`);
    };
    /** O schema sem `additionalProperties`: o resto tem de ser igual ao que o Zod gera. */
    const open = (node: unknown): unknown => {
      if (Array.isArray(node)) return node.map(open);
      if (typeof node !== "object" || node === null) return node;
      return Object.fromEntries(
        Object.entries(node)
          .filter(([key]) => key !== "additionalProperties")
          .map(([key, value]) => [key, key === "properties" ? openFields(value) : open(value)]),
      );
    };
    const openFields = (fields: unknown) =>
      Object.fromEntries(
        Object.entries(fields as Record<string, unknown>).map(([name, f]) => [name, open(f)]),
      );
    for (const tool of QUERY_TOOLS) {
      const sent = toInputSchema(tool.schema);
      walk(sent, tool.name);
      const { $schema: _ignored, ...zodJson } = z.toJSONSchema(tool.schema) as Record<
        string,
        unknown
      >;
      expect(open(sent), tool.name).toEqual(open(zodJson));
    }
    // As dicas do Zod (tamanho, mínimo, máximo) chegam ao modelo.
    const byCategory = QUERY_TOOLS.find((tool) => tool.name === "por_categoria");
    const item = (
      toInputSchema(byCategory?.schema ?? z.object({})) as {
        properties: { item: { anyOf?: Record<string, unknown>[] } };
      }
    ).properties.item;
    expect(item.anyOf?.[0]).toMatchObject({ type: "string", minLength: 1, maxLength: 80 });
  });

  it("o campo type que o modelo vê é enum de texto, sem null", () => {
    for (const name of ["por_categoria", "por_forma_pagamento"]) {
      const tool = QUERY_TOOLS.find((item) => item.name === name);
      const type = (
        toInputSchema(tool?.schema ?? z.object({})) as {
          properties: { type?: Record<string, unknown> };
        }
      ).properties.type;
      expect(type, name).toEqual({ type: "string", enum: ["revenue", "expense", "unspecified"] });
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
