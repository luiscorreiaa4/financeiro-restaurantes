import { describe, expect, it } from "vitest";
import type { CatalogSnapshot } from "../entry/catalog";
import { matchCatalogItem, queryCatalogItems, queryWords } from "./catalog-match";

const item = (id: string, name: string, aliases: string[] = []) => ({ id, name, aliases });

const empty: CatalogSnapshot = {
  categories: [],
  suppliers: [],
  paymentMethods: [],
  salesChannels: [],
  units: [],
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
        { id: "s1", name: "A", aliases: [], mergedIntoId: "s2" },
        { id: "s2", name: "B", aliases: [] },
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
});
