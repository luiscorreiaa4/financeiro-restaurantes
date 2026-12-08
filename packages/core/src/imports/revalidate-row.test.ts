import { describe, expect, it } from "vitest";
import { catalog } from "../../test/import-catalog";
import type { CatalogSnapshot } from "../entry/catalog";
import { revalidateImportRow } from "./interpret-row";
import type { ImportRowForApply } from "./prepare-entry";

const sale: ImportRowForApply = {
  position: 2,
  occurredOn: "2026-11-01",
  description: "Venda",
  amountCents: 1000,
  direction: "revenue",
  categoryId: "cat-vendas",
  paymentMethodId: "pix",
  salesChannelId: "ifood",
  supplierName: null,
  orders: null,
  paidOn: null,
  flags: [],
  status: "ok",
};
const ctx = { catalog, unitDefaultChannelId: "salao" };

const without = (...ids: string[]): CatalogSnapshot => ({
  ...catalog,
  paymentMethods: catalog.paymentMethods.map((m) =>
    ids.includes(m.id) ? { ...m, status: "inactive" as const } : m,
  ),
  salesChannels: catalog.salesChannels.map((c) =>
    ids.includes(c.id) ? { ...c, status: "inactive" as const } : c,
  ),
});

describe("revalidação da linha antes de gravar (cadastro pode ter mudado)", () => {
  it("forma e canal ainda ativos: nada muda", () => {
    expect(revalidateImportRow(sale, ctx)).toEqual(sale);
  });

  it("forma desativada vira Não informada", () => {
    const row = revalidateImportRow(sale, { ...ctx, catalog: without("pix") });
    expect(row.paymentMethodId).toBe("nao-informada");
    expect(row.flags).toEqual([]);
  });

  it("canal desativado vira o padrão da unidade, com canal a revisar", () => {
    const row = revalidateImportRow(sale, { ...ctx, catalog: without("ifood") });
    expect(row.salesChannelId).toBe("salao");
    expect(row.flags).toEqual(["channel_to_review"]);
  });

  it("sem canal ativo nenhum, o canal fica nulo (a gravação recusa a linha)", () => {
    const row = revalidateImportRow(sale, {
      ...ctx,
      catalog: without("ifood", "salao", "sem"),
    });
    expect(row.salesChannelId).toBeNull();
  });

  const inactive = (id: string, isSensitive: boolean): CatalogSnapshot => ({
    ...catalog,
    categories: [
      ...catalog.categories.filter((c) => c.id !== id),
      { id, name: "Velha", kind: "expense", status: "inactive", isSensitive },
      { id: "outras-d", name: "Outras despesas", kind: "expense" },
      { id: "outras-r", name: "Outras receitas", kind: "revenue" },
    ],
  });

  it("categoria desativada vira Outras do tipo, com categoria a revisar", () => {
    const base = { ...ctx, catalog: inactive("cat-x", false) };
    const expense = revalidateImportRow(
      { ...sale, direction: "expense", salesChannelId: null, categoryId: "cat-x" },
      base,
    );
    expect([expense.categoryId, expense.flags]).toEqual(["outras-d", ["category_to_review"]]);
    expect(revalidateImportRow({ ...sale, categoryId: "cat-x" }, base).categoryId).toBe("outras-r");
  });

  it("categoria sensível desativada não é rebaixada: fica, com categoria a revisar", () => {
    const row = revalidateImportRow(
      { ...sale, categoryId: "cat-x" },
      { ...ctx, catalog: inactive("cat-x", true) },
    );
    expect([row.categoryId, row.flags]).toEqual(["cat-x", ["category_to_review"]]);
  });

  it("despesa nunca ganha canal", () => {
    const row = revalidateImportRow(
      { ...sale, direction: "expense", salesChannelId: null },
      { ...ctx, catalog: without("ifood") },
    );
    expect(row.salesChannelId).toBeNull();
    expect(row.flags).toEqual([]);
  });
});
