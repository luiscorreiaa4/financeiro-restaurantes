import { describe, expect, it } from "vitest";
import { dreQuerySchema, dreReportSchema } from "../contracts/reports";
import { buildDre, type DreSums } from "./dre";
import { computeIndicators, type PeriodSums } from "./indicators";

function sums(overrides: Partial<DreSums> = {}): DreSums {
  return {
    revenueByChannel: [
      { key: "ch-salao", label: "Salão", amountCents: 3_000_000 },
      { key: "ch-delivery", label: "Delivery", amountCents: 2_230_000 },
    ],
    feesCents: 310_000,
    deductions: [{ key: "cat-simples", label: "Simples Nacional", amountCents: 380_000 }],
    operating: [
      { key: "cmv", label: "CMV", amountCents: 1_800_000 },
      { key: "pessoal", label: "Pessoal", amountCents: 1_100_000 },
      { key: "ocupacao", label: "Ocupação", amountCents: 400_000 },
      { key: "utilidades", label: "Utilidades", amountCents: 150_000 },
      { key: "operacionais", label: "Operacionais", amountCents: 200_000 },
      { key: "marketing", label: "Marketing", amountCents: 100_000 },
      { key: "financeiras", label: "Financeiras", amountCents: 50_000 },
    ],
    investmentsCents: 90_000,
    ...overrides,
  };
}

const EMPTY: DreSums = {
  revenueByChannel: [],
  feesCents: 0,
  deductions: [],
  operating: [],
  investmentsCents: 0,
};

function build(
  current: DreSums,
  previous: DreSums | null = null,
  detail: "groups" | "categories" = "groups",
) {
  return buildDre({ month: "2026-10", detail, current, previous, recurringMissing: [] });
}

function amountOf(report: ReturnType<typeof build>, key: string): number | undefined {
  return report.lines.find((line) => line.key === key)?.amountCents;
}

describe("DRE gerencial (RF28)", () => {
  it("ordem das linhas segue o RF28.R2", () => {
    const report = build(sums({ operating: [...sums().operating] }));
    expect(report.lines.map((line) => line.key)).toEqual([
      "revenue",
      "deductions",
      "net_revenue",
      "cmv",
      "gross_profit",
      "pessoal",
      "ocupacao",
      "utilidades",
      "operacionais",
      "marketing",
      "financeiras",
      "result",
      "investments",
    ]);
    const kinds = Object.fromEntries(report.lines.map((line) => [line.key, line.kind]));
    expect(kinds.net_revenue).toBe("subtotal");
    expect(kinds.gross_profit).toBe("subtotal");
    expect(kinds.result).toBe("subtotal");
    expect(kinds.investments).toBe("informative");
  });

  it("o balde restrito fica entre o lucro bruto e a ocupação", () => {
    const report = build(
      sums({
        operating: [
          { key: "cmv", label: "CMV", amountCents: 1_800_000 },
          { key: "restricted", label: "x", amountCents: 1_100_000 },
          { key: "ocupacao", label: "Ocupação", amountCents: 400_000 },
        ],
      }),
    );
    const keys = report.lines.map((line) => line.key);
    expect(keys.indexOf("restricted")).toBe(keys.indexOf("gross_profit") + 1);
    expect(keys.indexOf("ocupacao")).toBe(keys.indexOf("restricted") + 1);
    expect(keys).not.toContain("pessoal");
  });

  it("restricted soma o pessoal e nunca emite a linha pessoal nem seus nomes", () => {
    const report = build(
      sums({
        operating: [
          { key: "cmv", label: "CMV", amountCents: 1_800_000 },
          { key: "restricted", label: "x", amountCents: 600_000 },
          {
            key: "pessoal",
            label: "Pessoal",
            amountCents: 500_000,
            children: [{ key: "cat-sal", label: "Salário do João", amountCents: 500_000 }],
          },
        ],
      }),
      sums(),
      "categories",
    );
    expect(report.lines.some((line) => line.key === "pessoal")).toBe(false);
    expect(amountOf(report, "restricted")).toBe(1_100_000);
    expect(JSON.stringify(report)).not.toContain("Salário do João");
    expect(amountOf(report, "result")).toBe(5_230_000 - 690_000 - 1_800_000 - 1_100_000);
  });

  it("pessoal do mês anterior entra no restrito quando só o atual tem o balde", () => {
    const report = build(
      sums({ operating: [{ key: "restricted", label: "x", amountCents: 1_100_000 }] }),
      sums(),
      "categories",
    );
    const restricted = report.lines.find((line) => line.key === "restricted");
    expect(restricted?.previousAmountCents).toBe(1_100_000);
    expect(report.lines.some((line) => line.key === "pessoal")).toBe(false);
  });

  it("filho que só existia no mês anterior aparece com 0 e a soma bate com o pai", () => {
    const previous = sums({
      revenueByChannel: [
        { key: "ch-salao", label: "Salão", amountCents: 1_000_000 },
        { key: "ch-ifood", label: "iFood", amountCents: 500_000 },
      ],
    });
    const report = build(sums(), previous);
    const revenue = report.lines.find((line) => line.key === "revenue");
    const ifood = revenue?.children?.find((child) => child.key === "ch-ifood");
    expect(ifood?.amountCents).toBe(0);
    expect(ifood?.previousAmountCents).toBe(500_000);
    const sumPrevious = (revenue?.children ?? []).reduce(
      (acc, child) => acc + (child.previousAmountCents ?? 0),
      0,
    );
    expect(sumPrevious).toBe(revenue?.previousAmountCents);
  });

  it("receita por canal e deduções com sublinhas", () => {
    const report = build(sums());
    const revenue = report.lines.find((line) => line.key === "revenue");
    expect(revenue?.amountCents).toBe(5_230_000);
    expect(revenue?.children?.map((child) => child.label)).toEqual(["Salão", "Delivery"]);
    const deductions = report.lines.find((line) => line.key === "deductions");
    expect(deductions?.amountCents).toBe(690_000);
    expect(deductions?.children?.map((child) => child.label)).toEqual([
      "Taxas sobre as vendas",
      "Simples Nacional",
    ]);
    expect(deductions?.children?.every((child) => child.level === 1)).toBe(true);
  });

  it("resultado igual ao computeIndicators", () => {
    const periodSums: PeriodSums = {
      grossRevenueCents: 5_230_000,
      revenueWithOrdersCents: 5_000_000,
      ordersCount: 100,
      feesCents: 310_000,
      deductionExpensesCents: 380_000,
      operatingExpensesCents: 3_800_000,
      cmvCents: 1_800_000,
      payrollCents: 1_100_000,
      fixedCostsCents: 1_500_000,
      investmentsCents: 90_000,
      entryCount: 50,
    };
    const indicators = computeIndicators(periodSums);
    const report = build(sums());
    expect(amountOf(report, "result")).toBe(indicators.resultCents);
    expect(amountOf(report, "net_revenue")).toBe(indicators.netRevenueCents);
    expect(amountOf(report, "gross_profit")).toBe(5_230_000 - 690_000 - 1_800_000);
    expect(amountOf(report, "investments")).toBe(indicators.investmentsCents);
    // % sobre a receita bruta, com arredondamento do core.
    expect(report.lines.find((line) => line.key === "result")?.revenueSharePermille).toBe(
      indicators.marginPermille,
    );
  });

  it("restrito leva valor e nenhum nome", () => {
    const current = sums({
      operating: [
        { key: "cmv", label: "CMV", amountCents: 1_800_000 },
        {
          key: "restricted",
          label: "Folha secreta",
          amountCents: 1_100_000,
          children: [{ key: "cat-salario", label: "Salário do João", amountCents: 1_100_000 }],
        },
      ],
      deductions: [{ key: "restricted_deduction", label: "Nome interno", amountCents: 50_000 }],
    });
    const report = build(current, null, "categories");
    const restricted = report.lines.find((line) => line.key === "restricted");
    expect(restricted).toMatchObject({
      kind: "restricted",
      label: "Pessoal (restrito)",
      amountCents: 1_100_000,
    });
    expect(restricted?.children).toBeUndefined();
    expect(report.lines.some((line) => line.key === "pessoal")).toBe(false);
    const deductions = report.lines.find((line) => line.key === "deductions");
    expect(deductions?.children?.map((child) => child.label)).toContain("Dedução (restrita)");
    const raw = JSON.stringify(report);
    expect(raw).not.toContain("Salário do João");
    expect(raw).not.toContain("Folha secreta");
    expect(raw).not.toContain("Nome interno");
    expect(amountOf(report, "result")).toBe(5_230_000 - (310_000 + 50_000) - 2_900_000);
  });

  it("mês sem receita", () => {
    const report = build(EMPTY);
    expect(report.isEmpty).toBe(true);
    expect(report.lines.every((line) => line.revenueSharePermille === null)).toBe(true);
    expect(amountOf(report, "result")).toBe(0);

    const onlyExpense = build({
      ...EMPTY,
      operating: [{ key: "ocupacao", label: "Ocupação", amountCents: 100_000 }],
    });
    expect(onlyExpense.isEmpty).toBe(false);
    expect(onlyExpense.lines.every((line) => line.revenueSharePermille === null)).toBe(true);
    expect(amountOf(onlyExpense, "result")).toBe(-100_000);
  });

  it("comparação com o mês anterior", () => {
    const withoutPrevious = build(sums(), null);
    for (const line of withoutPrevious.lines) {
      expect(line.previousAmountCents).toBeNull();
      expect(line.change).toEqual({ changePermille: null, direction: null });
    }

    const previous = sums({
      revenueByChannel: [{ key: "ch-salao", label: "Salão", amountCents: 4_000_000 }],
    });
    const withPrevious = build(sums(), previous);
    const revenue = withPrevious.lines.find((line) => line.key === "revenue");
    expect(revenue?.previousAmountCents).toBe(4_000_000);
    expect(revenue?.change).toEqual({ changePermille: 308, direction: "up" });
    const delivery = revenue?.children?.find((child) => child.key === "ch-delivery");
    expect(delivery?.previousAmountCents).toBe(0);
  });

  it("Sem categoria e Outros só aparecem com valor diferente de 0", () => {
    const without = build(sums());
    expect(without.lines.some((line) => line.key === "uncategorized")).toBe(false);
    expect(without.lines.some((line) => line.key === "other")).toBe(false);

    const withBoth = build(
      sums({
        operating: [
          ...sums().operating,
          { key: "uncategorized", label: "x", amountCents: 20_000 },
          { key: "other", label: "y", amountCents: 30_000 },
        ],
      }),
    );
    const keys = withBoth.lines.map((line) => line.key);
    expect(keys.indexOf("other")).toBe(keys.indexOf("financeiras") + 1);
    expect(keys.indexOf("uncategorized")).toBe(keys.indexOf("other") + 1);
    expect(keys.indexOf("result")).toBe(keys.indexOf("uncategorized") + 1);
    expect(withBoth.lines.find((line) => line.key === "other")?.label).toBe("Outros");
    expect(withBoth.lines.find((line) => line.key === "uncategorized")?.label).toBe(
      "Sem categoria",
    );
    expect(amountOf(withBoth, "result")).toBe(740_000 - 50_000);
  });

  it("modo categorias abre as categorias dentro do grupo", () => {
    const current = sums({
      operating: [
        {
          key: "ocupacao",
          label: "Ocupação",
          amountCents: 400_000,
          children: [
            { key: "cat-aluguel", label: "Aluguel", amountCents: 300_000 },
            { key: "cat-iptu", label: "IPTU", amountCents: 100_000 },
          ],
        },
      ],
    });
    const groups = build(current, null, "groups");
    expect(groups.lines.find((line) => line.key === "ocupacao")?.children).toBeUndefined();
    const categories = build(current, null, "categories");
    expect(
      categories.lines.find((line) => line.key === "ocupacao")?.children?.map((c) => c.label),
    ).toEqual(["Aluguel", "IPTU"]);
  });

  it("não cria a linha estimada nem a chave estimatedTax na F12a", () => {
    const report = build(sums());
    expect("estimatedTax" in report).toBe(false);
    expect(report.lines.some((line) => line.label.includes("estimado"))).toBe(false);
  });

  it("recorrentes restritas viram uma entrada só, com rótulo fixo", () => {
    const report = buildDre({
      month: "2026-10",
      detail: "groups",
      current: sums(),
      previous: null,
      recurringMissing: [
        { label: "Energia", restricted: false },
        { label: "Salário do João", restricted: true },
        { label: "Salário da Maria", restricted: true },
      ],
    });
    expect(report.recurringMissing).toEqual([
      { label: "Energia", restricted: false },
      { label: "Pessoal (restrito)", restricted: true },
    ]);
    expect(JSON.stringify(report)).not.toContain("Salário");
  });

  it("a saída passa pelo contrato estrito", () => {
    const report = buildDre({
      month: "2026-10",
      detail: "categories",
      current: sums(),
      previous: sums(),
      recurringMissing: [
        { label: "Energia", restricted: false },
        { label: "Pessoal (restrito)", restricted: true },
      ],
    });
    expect(dreReportSchema.parse(report)).toEqual(report);
    expect(dreReportSchema.safeParse({ ...report, extra: 1 }).success).toBe(false);
  });
});

describe("contrato da DRE: linhas restritas", () => {
  const base = {
    key: "restricted",
    label: "Pessoal (restrito)",
    kind: "restricted",
    level: 0,
    amountCents: 1,
    revenueSharePermille: null,
    previousAmountCents: null,
    change: { changePermille: null, direction: null },
  };
  const report = (line: unknown, recurringMissing: unknown[] = []) => ({
    month: "2026-10",
    detail: "groups",
    isEmpty: false,
    lines: [line],
    recurringMissing,
  });

  it("aceita a linha restrita com o rótulo fixo e sem filhos", () => {
    expect(dreReportSchema.safeParse(report(base)).success).toBe(true);
  });

  it("recusa restrita com filhos ou com rótulo diferente", () => {
    const child = { ...base, key: "c", kind: "line", level: 1, label: "Salário" };
    expect(dreReportSchema.safeParse(report({ ...base, children: [child] })).success).toBe(false);
    expect(dreReportSchema.safeParse(report({ ...base, label: "Salário do João" })).success).toBe(
      false,
    );
  });

  it("recorrente restrita só aceita o rótulo fixo", () => {
    const ok = [{ label: "Pessoal (restrito)", restricted: true }];
    const bad = [{ label: "Salário do João", restricted: true }];
    expect(dreReportSchema.safeParse(report(base, ok)).success).toBe(true);
    expect(dreReportSchema.safeParse(report(base, bad)).success).toBe(false);
  });

  it("children só em linha de nível 0 e filhos só de nível 1", () => {
    const line = { ...base, kind: "line", label: "Receita bruta" };
    const child = { ...line, key: "c", level: 1 };
    expect(dreReportSchema.safeParse(report({ ...line, children: [child] })).success).toBe(true);
    expect(
      dreReportSchema.safeParse(report({ ...line, children: [{ ...child, level: 0 }] })).success,
    ).toBe(false);
    expect(
      dreReportSchema.safeParse(report({ ...line, level: 1, children: [child] })).success,
    ).toBe(false);
  });

  it("o mês do relatório vai de 01 a 12", () => {
    expect(dreReportSchema.safeParse({ ...report(base), month: "2026-13" }).success).toBe(false);
  });
});

describe("consulta da DRE", () => {
  it("detail assume groups e o mês precisa de AAAA-MM", () => {
    expect(dreQuerySchema.parse({ month: "2026-10" })).toMatchObject({ detail: "groups" });
    expect(dreQuerySchema.safeParse({ month: "2026-1" }).success).toBe(false);
    expect(dreQuerySchema.safeParse({ month: "2026-10", detail: "x" }).success).toBe(false);
  });
});
