import { describe, expect, it } from "vitest";
import type { CatalogSnapshot } from "../entry/catalog";
import { matchCatalogItem, queryCatalogItems, queryWords } from "./catalog-match";

const item = (id: string, name: string, aliases: string[] = [], label = name) => ({
  id,
  name,
  aliases,
  label,
});

const empty: CatalogSnapshot = {
  categories: [],
  suppliers: [],
  paymentMethods: [],
  salesChannels: [],
  units: [],
  tenantCnpj: null,
};

describe("queryWords", () => {
  it("tira acento, caixa e pontuação", () => {
    expect(queryWords("Filé-Mignon 5kg")).toEqual(["file", "mignon", "5kg"]);
  });
});

describe("matchCatalogItem", () => {
  it("casa o nome exato sem acento", () => {
    expect(matchCatalogItem([item("1", "Atacadão")], "atacadao")).toEqual({
      kind: "ok",
      item: item("1", "Atacadão"),
    });
  });
  it("casa o apelido", () => {
    const atacadao = item("1", "Atacadão Ltda", ["Ataca"]);
    expect(matchCatalogItem([atacadao], "ataca")).toEqual({ kind: "ok", item: atacadao });
  });
  it("todas as palavras em qualquer ordem", () => {
    expect(matchCatalogItem([item("1", "Filé Mignon")], "mignon file").kind).toBe("ok");
  });
  it("palavra parcial não casa", () => {
    expect(matchCatalogItem([item("1", "Arrozinho")], "arroz").kind).toBe("not_found");
  });
  it("dois candidatos dão ambiguous com os dois", () => {
    const r = matchCatalogItem(
      [item("1", "Bebidas alcoólicas"), item("2", "Bebidas sem álcool")],
      "bebidas",
    );
    expect(r.kind).toBe("ambiguous");
    if (r.kind === "ambiguous") expect(r.options.map((o) => o.id)).toEqual(["1", "2"]);
  });
  it("o exato vence o parcial", () => {
    const r = matchCatalogItem(
      [item("1", "Bebidas alcoólicas"), item("2", "Bebidas"), item("3", "Bebidas sem álcool")],
      "bebidas",
    );
    expect(r).toEqual({ kind: "ok", item: item("2", "Bebidas") });
  });
  it("texto sem palavras dá not_found", () => {
    expect(matchCatalogItem([item("1", "A")], " - ").kind).toBe("not_found");
  });
});

describe("queryCatalogItems", () => {
  const catalog: CatalogSnapshot = {
    ...empty,
    categories: [
      { id: "c1", name: "Carnes", kind: "expense", isSensitive: false },
      { id: "c2", name: "Salários", kind: "expense", isSensitive: true },
      { id: "c3", name: "Sem marca", kind: "expense" },
      { id: "c4", name: "Vendas", kind: "revenue", isSensitive: false },
      { id: "c5", name: "Bônus", kind: "expense", isSensitive: false, parentId: "c2" },
      { id: "c6", name: "Frango", kind: "expense", isSensitive: false, parentId: "c1" },
    ],
  };
  const names = (type: "revenue" | "expense", canSeePayroll: boolean) =>
    queryCatalogItems(catalog, "category", { canSeePayroll, type }).map((i) => i.name);

  it("categoria sensível some para quem não vê folha", () => {
    expect(names("expense", false)).toEqual(["Carnes", "Frango"]);
    expect(names("expense", true)).toContain("Salários");
  });
  it("subcategoria de categoria sensível também some para quem não vê folha", () => {
    expect(names("expense", false)).not.toContain("Bônus");
    expect(names("expense", true)).toContain("Bônus");
  });
  it("separa receita de despesa", () => {
    expect(names("revenue", false)).toEqual(["Vendas"]);
  });
  it("fornecedor mesclado não é opção", () => {
    const c = {
      ...empty,
      suppliers: [
        { id: "s1", name: "A", aliases: [], document: null, mergedIntoId: "s2" },
        { id: "s2", name: "B", aliases: [], document: null },
      ],
    };
    expect(
      queryCatalogItems(c, "supplier", { canSeePayroll: true, type: "expense" }).map((i) => i.id),
    ).toEqual(["s2"]);
  });
  it("forma inativa continua opção", () => {
    const c = {
      ...empty,
      paymentMethods: [
        {
          id: "p1",
          name: "Pix",
          type: "pix",
          aliases: [],
          status: "inactive",
          isDefaultCard: false,
          feePercentBp: 0,
          feeFixedCents: 0,
        },
      ],
    } as unknown as CatalogSnapshot;
    expect(
      queryCatalogItems(c, "payment_method", { canSeePayroll: true, type: "revenue" }),
    ).toHaveLength(1);
  });
  it("subcategoria cuja mãe não está no retrato some para quem não vê folha", () => {
    const c: CatalogSnapshot = {
      ...empty,
      categories: [
        { id: "c1", name: "Carnes", kind: "expense", isSensitive: false },
        { id: "c9", name: "Gorjeta", kind: "expense", isSensitive: false, parentId: "sumiu" },
      ],
    };
    const visible = (canSeePayroll: boolean) =>
      queryCatalogItems(c, "category", { canSeePayroll, type: "expense" }).map((i) => i.name);
    expect(visible(false)).toEqual(["Carnes"]);
    expect(visible(true)).toEqual(["Carnes", "Gorjeta"]);
  });
});

describe("rótulos de homônimos", () => {
  const labels = (c: CatalogSnapshot, dimension: "category" | "supplier", type: null | "expense") =>
    queryCatalogItems(c, dimension, { canSeePayroll: false, type }).map((i) => [i.id, i.label]);

  it("sem homônimo o rótulo é o nome", () => {
    const c: CatalogSnapshot = {
      ...empty,
      categories: [{ id: "c1", name: "Carnes", kind: "expense", isSensitive: false }],
    };
    expect(labels(c, "category", null)).toEqual([["c1", "Carnes"]]);
  });
  it("mesmo nome em receita e despesa leva a mãe e o tipo", () => {
    const c: CatalogSnapshot = {
      ...empty,
      categories: [
        { id: "v", name: "Vendas", kind: "revenue", isSensitive: false },
        { id: "rb", name: "Bebidas", kind: "revenue", isSensitive: false, parentId: "v" },
        { id: "eb", name: "Bebidas", kind: "expense", isSensitive: false },
      ],
    };
    expect(labels(c, "category", null)).toEqual([
      ["v", "Vendas"],
      ["rb", "Bebidas (Vendas, receita)"],
      ["eb", "Bebidas (despesa)"],
    ]);
    // O rótulo não muda com o filtro de tipo: a resposta à pergunta casa do mesmo jeito.
    expect(labels(c, "category", "expense")).toEqual([["eb", "Bebidas (despesa)"]]);
  });
  it("subcategorias com o mesmo nome levam a mãe", () => {
    const c: CatalogSnapshot = {
      ...empty,
      categories: [
        { id: "m1", name: "Carnes", kind: "expense", isSensitive: false },
        { id: "m2", name: "Bebidas", kind: "expense", isSensitive: false },
        { id: "o1", name: "Outros", kind: "expense", isSensitive: false, parentId: "m1" },
        { id: "o2", name: "outros", kind: "expense", isSensitive: false, parentId: "m2" },
      ],
    };
    expect(labels(c, "category", "expense").slice(2)).toEqual([
      ["o1", "Outros (Carnes)"],
      ["o2", "outros (Bebidas)"],
    ]);
  });
  it("categoria escondida não entra na conta dos homônimos", () => {
    const c: CatalogSnapshot = {
      ...empty,
      categories: [
        { id: "s", name: "Bônus", kind: "expense", isSensitive: true },
        { id: "b", name: "Bônus", kind: "expense", isSensitive: false },
      ],
    };
    expect(labels(c, "category", "expense")).toEqual([["b", "Bônus"]]);
  });
  it("fornecedores homônimos levam um apelido próprio ou um número", () => {
    const c: CatalogSnapshot = {
      ...empty,
      suppliers: [
        { id: "a1", name: "Atacadão", aliases: ["Atacadão", "Ataca Centro"], document: null },
        { id: "a2", name: "Atacadao", aliases: [], document: null },
        { id: "a3", name: "Atacadão", aliases: [], document: null },
        { id: "z", name: "Zé Hortifrúti", aliases: ["Zé"], document: null },
      ],
    };
    expect(labels(c, "supplier", null)).toEqual([
      ["a1", "Atacadão (Ataca Centro)"],
      ["a2", "Atacadao (1)"],
      ["a3", "Atacadão (2)"],
      ["z", "Zé Hortifrúti"],
    ]);
  });
  it("responder com o rótulo listado casa só aquele item; o nome sozinho continua ambíguo", () => {
    const c: CatalogSnapshot = {
      ...empty,
      categories: [
        { id: "v", name: "Vendas", kind: "revenue", isSensitive: false },
        { id: "rb", name: "Bebidas", kind: "revenue", isSensitive: false, parentId: "v" },
        { id: "eb", name: "Bebidas", kind: "expense", isSensitive: false },
      ],
    };
    const items = queryCatalogItems(c, "category", { canSeePayroll: false, type: null });
    const bare = matchCatalogItem(items, "bebidas");
    expect(bare.kind).toBe("ambiguous");
    if (bare.kind === "ambiguous") {
      expect(bare.options.map((o) => o.label)).toEqual([
        "Bebidas (Vendas, receita)",
        "Bebidas (despesa)",
      ]);
    }
    expect(matchCatalogItem(items, " bebidas (vendas, RECEITA) ")).toMatchObject({
      kind: "ok",
      item: { id: "rb" },
    });
    expect(matchCatalogItem(items, "Bebidas (despesa)")).toMatchObject({
      kind: "ok",
      item: { id: "eb" },
    });
    // As palavras do rótulo também servem: "bebidas vendas".
    expect(matchCatalogItem(items, "bebidas vendas")).toMatchObject({
      kind: "ok",
      item: { id: "rb" },
    });
  });
});
