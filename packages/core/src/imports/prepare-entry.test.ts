import { describe, expect, it } from "vitest";
import { catalog } from "../../test/import-catalog";
import { createEntry } from "../entry/entry";
import { preparePanelCreate } from "../entry/panel-create";
import { type ImportRowForApply, prepareImportEntry, supplierIndex } from "./prepare-entry";

const sale: ImportRowForApply = {
  position: 1,
  occurredOn: "2019-03-10",
  description: "Vendas do dia",
  amountCents: 12345,
  direction: "revenue",
  categoryId: "cat-vendas",
  paymentMethodId: "credito",
  salesChannelId: "salao",
  supplierName: null,
  orders: 7,
  paidOn: null,
  flags: [],
  status: "ok",
};
const ctx = { catalog, unitId: "u1" };

describe("preparo do lançamento importado", () => {
  it("monta o rascunho sem mensagem de origem e sem data antiga", () => {
    expect(prepareImportEntry(sale, ctx)).toEqual({
      unitId: "u1",
      type: "revenue",
      occurredOn: "2019-03-10",
      paidOn: "2019-03-10",
      orders: 7,
      description: "Vendas do dia",
      quantity: null,
      quantityUnit: null,
      amountCents: 12345,
      feePercentBp: 320,
      feeFixedCents: 40,
      categoryId: "cat-vendas",
      supplierId: null,
      paymentMethodId: "credito",
      salesChannelId: "salao",
      inboundMessageId: null,
      flags: [],
    });
  });

  it("calcula a mesma taxa do lançamento do painel", () => {
    for (const salesChannelId of ["salao", "ifood"]) {
      const panel = preparePanelCreate({
        input: {
          type: "revenue",
          occurredOn: "2026-11-01",
          description: "Vendas",
          amountCents: 12345,
          categoryId: "cat-vendas",
          unitId: "u1",
          supplier: null,
          paymentMethodId: "credito",
          salesChannelId,
          orders: null,
          quantity: null,
          quantityUnit: null,
        },
        catalog,
        today: "2026-11-01",
        recent: [],
      });
      if (!panel.ok) throw new Error(panel.error.code);
      const context = {
        id: "01890a5d-ac96-774b-bcce-b302099a8057",
        tenantId: "t1",
        actorId: "a1",
        channel: "import" as const,
        at: new Date("2026-11-01T12:00:00Z"),
      };
      const fromPanel = createEntry(panel.value, context);
      const fromImport = createEntry(prepareImportEntry({ ...sale, salesChannelId }, ctx), context);
      if (!fromPanel.ok || !fromImport.ok) throw new Error("não criou");
      expect(fromImport.value.entry.feeCents).toBe(fromPanel.value.entry.feeCents);
      expect(fromImport.value.entry.netCents).toBe(fromPanel.value.entry.netCents);
    }
  });

  it("despesa não tem taxa, canal nem pedidos, e liga o fornecedor conhecido", () => {
    const draft = prepareImportEntry(
      { ...sale, direction: "expense", categoryId: "cat-carnes", supplierName: "atacado" },
      ctx,
    );
    expect(draft).toMatchObject({
      type: "expense",
      feePercentBp: 0,
      feeFixedCents: 0,
      salesChannelId: null,
      orders: null,
      supplierId: "forn-1",
    });
  });

  it("receita de extrato entra sem taxa: o valor do extrato já é o líquido (DD-50)", () => {
    for (const salesChannelId of ["salao", "ifood"]) {
      const row = { ...sale, salesChannelId };
      const draft = prepareImportEntry(row, { ...ctx, kind: "bank_statement" });
      expect(draft).toMatchObject({ feePercentBp: 0, feeFixedCents: 0, salesChannelId });
    }
    // Os outros tipos seguem com a taxa do cadastro.
    for (const kind of ["spreadsheet_entries", "sales_report"] as const) {
      expect(prepareImportEntry(sale, { ...ctx, kind })).toMatchObject({
        feePercentBp: 320,
        feeFixedCents: 40,
      });
    }
  });

  it("duplicada que a pessoa mandou importar ganha o sinal", () => {
    const draft = prepareImportEntry(
      { ...sale, status: "duplicate", flags: ["channel_to_review"], paidOn: "2019-03-12" },
      ctx,
    );
    expect(draft.flags).toEqual(["channel_to_review", "possible_duplicate"]);
    expect(draft.paidOn).toBe("2019-03-12");
  });
});

describe("índice de fornecedores", () => {
  const withMerged = {
    ...catalog,
    suppliers: [
      { id: "velho", name: "Feira", aliases: [], document: null, mergedIntoId: "forn-1" },
      ...catalog.suppliers,
    ],
  };

  it("nome e apelido normalizados, sem os mesclados", () => {
    expect([...supplierIndex(withMerged)]).toEqual([
      ["atacadao", "forn-1"],
      ["atacado", "forn-1"],
    ]);
  });

  it("o preparo usa o índice recebido", () => {
    const draft = prepareImportEntry(
      { ...sale, supplierName: "  Nova  Feira " },
      { ...ctx, supplierIds: new Map([["nova feira", "novo"]]) },
    );
    expect(draft.supplierId).toBe("novo");
  });
});
