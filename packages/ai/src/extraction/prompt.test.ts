import type { TenantExtractionContext } from "@app/core";
import { describe, expect, it } from "vitest";
import { buildSystem, buildUserText, SYSTEM_RULES } from "./prompt";

const context: TenantExtractionContext = {
  categories: ["Carnes", "Bebidas", "Bebidas"],
  suppliers: ["Atacadão"],
  units: ["Centro"],
  paymentMethods: ["Pix"],
};

describe("prompt de extração: campos do E11", () => {
  it("ensina a data de pagamento, os pedidos e o equipamento sem pedir conta à IA", () => {
    expect(SYSTEM_RULES).toContain("paid_on");
    expect(SYSTEM_RULES).toContain("orders");
    expect(SYSTEM_RULES).toContain("asset_kind");
    expect(SYSTEM_RULES).toContain("asset_decision");
    // A IA só extrai: o ticket médio e o limite de R$ 1.500 são do sistema.
    expect(SYSTEM_RULES).toMatch(/NUNCA calcule o ticket médio/);
    expect(SYSTEM_RULES).not.toContain("150000");
  });
});

describe("prompt de extração: regressão dos evals a03 e a08 (E11)", () => {
  it("data colada no gasto é occurred_on, mesmo futura, e não vira paid_on (RF12.CA07)", () => {
    expect(SYSTEM_RULES).toContain("paguei 80 de gás amanhã");
    expect(SYSTEM_RULES).toMatch(/paguei 80 de gás amanhã[^\n]*occurred_on/);
  });

  it("valor de carne sem o peso pede a quantidade (RF12.CA04)", () => {
    expect(SYSTEM_RULES).toContain("paguei 350 de carne no débito");
    expect(SYSTEM_RULES).toMatch(/paguei 350 de carne no débito[^\n]*quantity[^\n]*missing_fields/);
  });
});

describe("prompt de extração: unidade citada (DE-25)", () => {
  it("pede unit_hint só quando a mensagem cita a unidade e proíbe deduzi-la", () => {
    expect(SYSTEM_RULES).toContain("unit_hint");
    expect(SYSTEM_RULES).toMatch(/Não deduza a unidade/);
  });
});

describe("prompt de extração", () => {
  it("mantém idêntico o prefixo cacheável entre duas mensagens do mesmo tenant", () => {
    const a = buildSystem(context);
    const b = buildSystem({ ...context, categories: ["Bebidas", "Carnes"] });
    expect(a).toEqual(b);
    // O texto e a data de hoje ficam fora do system, depois do ponto de cache.
    const joined = a.map((block) => block.text).join("\n");
    expect(joined).not.toMatch(/\d{4}-\d{2}-\d{2}/);
  });

  it("marca o cache só no último bloco do system", () => {
    expect(buildSystem(context).map((block) => block.cache)).toEqual([false, true]);
  });

  it("não repete item da lista e ordena por nome", () => {
    const text = buildSystem(context)[1]?.text ?? "";
    expect(text).toContain("Categorias:\nBebidas\nCarnes\n");
  });

  it("leva a data de hoje e a mensagem na parte do usuário", () => {
    const text = buildUserText({ today: "2026-10-30", text: " camarão 450 " });
    expect(text).toContain("Data de hoje: 2026-10-30");
    expect(text).toContain('"""\ncamarão 450\n"""');
  });

  it("avisa quando a mensagem é só imagem", () => {
    expect(buildUserText({ today: "2026-10-30" })).toContain("somente imagem");
  });

  it("não instrui a IA a atender assuntos gerais", () => {
    const rules = buildSystem(context)[0]?.text ?? "";
    expect(rules).toContain("out_of_scope");
    expect(rules).not.toMatch(/responda qualquer/i);
  });
});

describe("prompt de extração: consulta (E12a)", () => {
  it("classifica pedido de números como query e define also_asked_query", () => {
    expect(SYSTEM_RULES).toContain('"query"');
    expect(SYSTEM_RULES).toContain("also_asked_query");
    expect(SYSTEM_RULES).not.toContain("pedido de resumo");
    expect(SYSTEM_RULES).toContain("Você não conversa, não responde perguntas");
  });
});
