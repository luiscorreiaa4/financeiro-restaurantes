import { describe, expect, it } from "vitest";
import type { BusinessDate } from "../entry/business-date";
import { RESTRICTED_LINE } from "./whatsapp-reply";
import {
  breakdownText,
  evolutionText,
  type ItemPriceResult,
  itemPriceText,
  itemQuestionText,
  itemTotalText,
  OTHER_CATEGORY_LABEL,
} from "./whatsapp-reply-e12b";

const d = (s: string) => s as BusinessDate;
const lines = (t: string) => t.split("\n");
const period = { from: d("2026-11-01"), to: d("2026-11-30") };
const LINK = "https://app.exemplo.com.br/dashboard";

describe("breakdownText", () => {
  it("ranking com 12 linhas cabe em 12 linhas", () => {
    const rows = [1000, 900, 800, 700, 600, 500, 400, 300, 200, 100].map((amountCents, i) => ({
      label: `Cat ${i + 1}`,
      amountCents,
    }));
    const text = breakdownText({
      title: "Despesas por categoria",
      period,
      unitLabel: "Centro",
      rows,
      restricted: true,
      panelLink: LINK,
    });
    const l = lines(text);
    expect(l).toHaveLength(12);
    expect(l[0]).toBe("Despesas por categoria, 01/11 a 30/11, Centro:");
    expect(l[1]).toBe("Cat 1: R$ 10,00 (18,2%)");
    expect(l[9]).toBe("Outras: R$ 3,00 (5,5%)");
    expect(l[10]).toBe("Total: R$ 55,00");
    expect(l[11]).toBe(`${RESTRICTED_LINE} Detalhes no painel: ${LINK}`);
  });

  it("sem linhas diz que não há lançamentos", () => {
    expect(
      breakdownText({
        title: "Vendas por canal",
        period,
        unitLabel: "todas as unidades",
        rows: [],
        restricted: false,
        panelLink: LINK,
      }),
    ).toBe("Nenhum lançamento de 01/11 a 30/11 em todas as unidades.");
  });

  it("o rótulo genérico passa intacto", () => {
    const text = breakdownText({
      title: "Despesas por categoria",
      period,
      unitLabel: "Centro",
      rows: [{ label: OTHER_CATEGORY_LABEL, amountCents: 500 }],
      restricted: false,
      panelLink: LINK,
    });
    expect(text).toContain("Outra categoria: R$ 5,00 (100,0%)");
  });
});

describe("itemTotalText", () => {
  const base = {
    itemLabel: "Carne",
    period: { from: d("2026-09-01"), to: d("2026-09-30") },
    comparison: { from: d("2026-08-01"), to: d("2026-08-31") },
    unitLabel: "Centro",
    restricted: false,
    panelLink: LINK,
  };
  it("CA01 com variação", () => {
    const l = lines(itemTotalText({ ...base, currentCents: 821000, previousCents: 730450 }));
    expect(l[0]).toBe("Carne, 01/09 a 30/09, Centro:");
    expect(l[1]).toBe("R$ 8.210,00 (+12,4% sobre 01/08 a 31/08: R$ 7.304,50)");
  });
  it("sem base de comparação não mostra percentual", () => {
    const l = lines(itemTotalText({ ...base, currentCents: 1000, previousCents: 0 }));
    expect(l[1]).toBe("R$ 10,00 (sobre 01/08 a 31/08: R$ 0,00)");
  });
});

describe("evolutionText", () => {
  const months = ["2026-10", "2026-11", "2026-12"];
  const rows = [
    { month: "2026-10", grossRevenueCents: 100000, expenseCents: 60000 },
    { month: "2026-12", grossRevenueCents: 5000, expenseCents: 8000 },
  ];
  it("marca o mês corrente e zera o mês sem dados", () => {
    const l = lines(
      evolutionText({
        months,
        rows,
        today: d("2026-12-02"),
        unitLabel: "Centro",
        restricted: false,
        truncated: false,
        dashboardLink: LINK,
      }),
    );
    expect(l).toEqual([
      "Evolução de 10/2026 a 12/2026, Centro:",
      "10/2026: receita R$ 1.000,00 · despesa R$ 600,00 · resultado R$ 400,00",
      "11/2026: receita R$ 0,00 · despesa R$ 0,00 · resultado R$ 0,00",
      "12/2026 (até 02/12): receita R$ 50,00 · despesa R$ 80,00 · resultado -R$ 30,00",
    ]);
  });
  it("truncada põe o link no rodapé e fica em 12 linhas", () => {
    const ten = Array.from({ length: 10 }, (_, i) => `2026-${String(i + 1).padStart(2, "0")}`);
    const l = lines(
      evolutionText({
        months: ten,
        rows: [],
        today: d("2026-12-02"),
        unitLabel: "Centro",
        restricted: true,
        truncated: true,
        dashboardLink: LINK,
      }),
    );
    expect(l).toHaveLength(12);
    expect(l[11]).toBe(`${RESTRICTED_LINE} Meses anteriores no painel: ${LINK}`);
  });
});

describe("itemPriceText", () => {
  const result: ItemPriceResult = {
    quantityUnit: "kg",
    purchases: [
      {
        occurredOn: d("2026-11-20"),
        supplierName: "Açougue",
        unitPriceCents: 3500,
        quantity: "2.500",
      },
      { occurredOn: d("2026-11-10"), supplierName: null, unitPriceCents: 3200, quantity: "10.000" },
    ],
    minCents: 3200,
    maxCents: 3500,
    avgCents: 3350,
    matchedCount: 2,
    otherUnitCount: 2,
    withoutQuantityCount: 1,
  };
  it("formata quantidade decimal e as notas de fora", () => {
    const l = lines(
      itemPriceText({ itemText: "carne", period, unitLabel: "Centro", result, restricted: true }),
    );
    expect(l[0]).toBe("Preço de carne, 01/11 a 30/11, Centro:");
    expect(l[1]).toBe("20/11 Açougue: R$ 35,00/kg (2,5 kg)");
    expect(l[2]).toBe("10/11 sem fornecedor: R$ 32,00/kg (10 kg)");
    expect(l[3]).toBe("Menor R$ 32,00 · maior R$ 35,00 · médio R$ 33,50");
    expect(l[4]).toBe(
      `2 compras em outra unidade de medida. 1 compra sem quantidade ficou de fora. ${RESTRICTED_LINE}`,
    );
    expect(l).toHaveLength(5);
  });
  it("sem compras com quantidade", () => {
    const text = itemPriceText({
      itemText: "carne",
      period,
      unitLabel: "Centro",
      restricted: false,
      result: { ...result, purchases: [], matchedCount: 0, withoutQuantityCount: 2 },
    });
    expect(lines(text)[0]).toBe(
      'Não encontrei compras de "carne" com quantidade de 01/11 a 30/11 no Centro.',
    );
    expect(text).toContain("2 compras sem quantidade ficaram de fora.");
  });
});

describe("itemQuestionText", () => {
  it("ambíguo e não encontrado", () => {
    expect(itemQuestionText("ambiguous", "categoria", ["Carnes", "Carnes e aves"])).toBe(
      "Qual categoria você quer ver?\n- Carnes\n- Carnes e aves",
    );
    expect(itemQuestionText("not_found", "fornecedor", ["Açougue"])).toBe(
      "Não encontrei fornecedor com esse nome. Algumas das suas:\n- Açougue",
    );
    expect(itemQuestionText("not_found", "fornecedor", [])).toBe(
      "Não encontrei fornecedor com esse nome. Diga o nome como está no cadastro.",
    );
  });
});
