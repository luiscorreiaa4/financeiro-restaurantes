import { describe, expect, it } from "vitest";
import type { BusinessDate } from "../entry/business-date";
import { formatBRL, type Money } from "../money/money";
import type { PeriodSums } from "./indicators";
import { ALL_UNITS_LABEL } from "./whatsapp-query";
import {
  MY_ENTRIES_MAX_LINES,
  myEntriesText,
  quotaExceededText,
  summaryText,
} from "./whatsapp-reply";

const d = (s: string) => s as BusinessDate;
const brl = (c: number) => formatBRL(c as Money);

function sums(over: Partial<PeriodSums>): PeriodSums {
  return {
    grossRevenueCents: 0,
    revenueWithOrdersCents: 0,
    ordersCount: 0,
    feesCents: 0,
    deductionExpensesCents: 0,
    operatingExpensesCents: 0,
    cmvCents: 0,
    payrollCents: 0,
    fixedCostsCents: 0,
    investmentsCents: 0,
    entryCount: 10,
    ...over,
  };
}

const current = sums({
  grossRevenueCents: 4_821_000,
  feesCents: 293_040,
  operatingExpensesCents: 3_100_415,
});
const previous = sums({
  grossRevenueCents: 4_000_000,
  feesCents: 300_000,
  operatingExpensesCents: 2_380_681,
});
const period = { from: d("2026-12-01"), to: d("2026-12-15") };
const comparison = { from: d("2026-11-01"), to: d("2026-11-15") };
const base = {
  period,
  comparison,
  unitLabel: "Restaurante Centro",
  current,
  previous,
  restricted: true,
};

describe("summaryText", () => {
  it("monta o exemplo do desenho", () => {
    expect(summaryText(base).split("\n")).toEqual([
      "Resumo de 01/12 a 15/12, Restaurante Centro:",
      `Receita: ${brl(4_821_000)}`,
      `Taxas e deduções: ${brl(293_040)}`,
      `Despesas: ${brl(3_100_415)}`,
      `Resultado: ${brl(1_427_545)} (+8,2% sobre 01/11 a 15/11)`,
      "Não inclui valores restritos.",
    ]);
  });
  it("sem restrição não tem a linha de restritos", () => {
    const out = summaryText({ ...base, restricted: false });
    expect(out).not.toContain("restritos");
    expect(out.split("\n")).toHaveLength(5);
  });
  it("sem lançamentos", () => {
    expect(summaryText({ ...base, current: sums({ entryCount: 0 }) })).toBe(
      "Nenhum lançamento de 01/12 a 15/12 no Restaurante Centro.",
    );
    expect(
      summaryText({ ...base, unitLabel: ALL_UNITS_LABEL, current: sums({ entryCount: 0 }) }),
    ).toBe(`Nenhum lançamento de 01/12 a 15/12 em ${ALL_UNITS_LABEL}.`);
  });
  it("período de um dia", () => {
    const day = { from: d("2026-12-15"), to: d("2026-12-15") };
    expect(summaryText({ ...base, period: day }).split("\n")[0]).toBe(
      "Resumo de 15/12, Restaurante Centro:",
    );
  });
  it("anterior zero omite a variação", () => {
    const out = summaryText({ ...base, previous: sums({}) });
    expect(out).toContain(`Resultado: ${brl(1_427_545)}\n`);
    expect(out).not.toContain("%");
  });
  it("queda e resultado negativo", () => {
    const out = summaryText({
      ...base,
      current: sums({ grossRevenueCents: 100_000, operatingExpensesCents: 150_000 }),
      previous: sums({ grossRevenueCents: 100_000, operatingExpensesCents: 50_000 }),
    });
    expect(out).toContain("Resultado: -R$ 500,00 (-200,0% sobre 01/11 a 15/11)");
  });
});

describe("myEntriesText", () => {
  const line = (i: number, description = `Item ${i}`) => ({
    occurredOn: d("2026-12-10"),
    description,
    type: i % 2 ? ("expense" as const) : ("revenue" as const),
    amountCents: 1000 * i,
  });
  const common = { period, unitLabel: "Restaurante Centro", panelLink: "https://x/painel" };

  it("3 lançamentos: 3 linhas, totais, sem link", () => {
    const lines = [1, 2, 3].map((i) => line(i));
    const out = myEntriesText({
      ...common,
      lines,
      totals: { count: 3, revenueCents: 1000, expenseCents: 4000 },
    }).split("\n");
    expect(out[0]).toBe("Seus lançamentos de 01/12 a 15/12, Restaurante Centro:");
    expect(out[1]).toBe(`10/12 Item 1 - ${brl(1000)}`);
    expect(out[2]).toBe(`10/12 Item 2 + ${brl(2000)}`);
    expect(out).toHaveLength(1 + 3 + 1);
    expect(out[4]).toContain("3 lançamentos");
    expect(out.join("\n")).not.toContain("painel");
  });
  it("11 lançamentos: 8 linhas e link", () => {
    const lines = Array.from({ length: 11 }, (_, i) => line(i + 1));
    const out = myEntriesText({
      ...common,
      lines,
      totals: { count: 11, revenueCents: 30_000, expenseCents: 36_000 },
    }).split("\n");
    expect(MY_ENTRIES_MAX_LINES).toBe(8);
    expect(out).toHaveLength(1 + 8 + 1 + 1);
    expect(out[out.length - 2]).toContain("11 lançamentos");
    expect(out[out.length - 2]).toContain(brl(30_000));
    expect(out[out.length - 1]).toBe("e mais 3. Veja todos no painel: https://x/painel");
  });
  it("corta descrição em 40 caracteres", () => {
    const out = myEntriesText({
      ...common,
      lines: [line(1, "a".repeat(60))],
      totals: { count: 1, revenueCents: 0, expenseCents: 1000 },
    });
    expect(out).toContain(`${"a".repeat(39)}…`);
    expect(out).not.toContain("a".repeat(40));
  });
});

describe("quotaExceededText", () => {
  it("inclui o link", () => {
    expect(quotaExceededText("https://x")).toBe(
      "As consultas pelo WhatsApp deste mês acabaram. Veja os números no painel: https://x.",
    );
  });
});
