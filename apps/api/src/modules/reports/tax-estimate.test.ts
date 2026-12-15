import { type ReportScope, TAX_DISCLAIMER, type TaxRule, type TaxSettingsPeriod } from "@app/core";
import type { Period } from "@app/core/contracts";
import type { TaxRepo, Transaction } from "@app/db";
import { describe, expect, it } from "vitest";
import { estimateForPeriod } from "./tax-estimate";

const TENANT = "0198a000-0000-7000-8000-000000000001";
const SCOPE: ReportScope = { unitIds: "all", canSeePayroll: true };
const TX = {} as Transaction;

/** Faixas do Simples, em centavos e bp (as da migration 0032, `[PROVISÓRIO – P16]`). */
const BRACKETS = [
  { upToCents: 18_000_000, nominalBp: 400, deductionCents: 0 },
  { upToCents: 36_000_000, nominalBp: 730, deductionCents: 594_000 },
  { upToCents: 72_000_000, nominalBp: 950, deductionCents: 1_386_000 },
  { upToCents: 180_000_000, nominalBp: 1070, deductionCents: 2_250_000 },
  { upToCents: 360_000_000, nominalBp: 1430, deductionCents: 8_730_000 },
  { upToCents: 480_000_000, nominalBp: 1900, deductionCents: 37_800_000 },
];

const simples = (validFrom: string, validTo: string | null, lastBp: number): TaxRule => ({
  regime: "simples_nacional",
  validFrom,
  validTo,
  components: [
    {
      label: "Simples Nacional",
      formula: {
        kind: "simples_brackets",
        brackets: BRACKETS.map((b, i) => (i === 5 ? { ...b, nominalBp: lastBp } : b)),
      },
    },
  ],
});

const RULES: TaxRule[] = [
  simples("2025-01-01", "2026-12-31", 1900),
  simples("2027-01-01", "2028-12-31", 1890),
  {
    regime: "mei",
    validFrom: "2026-01-01",
    validTo: "2026-12-31",
    components: [{ label: "DAS-MEI", formula: { kind: "fixed_monthly", amountCents: 8205 } }],
  },
  {
    regime: "lucro_presumido",
    validFrom: "2025-01-01",
    validTo: null,
    components: [
      { label: "PIS", formula: { kind: "percent_of_revenue", rateBp: 65 } },
      { label: "COFINS", formula: { kind: "percent_of_revenue", rateBp: 300 } },
    ],
  },
];

interface World {
  enabled?: boolean;
  periods: TaxSettingsPeriod[];
  /** Inícios de períodos em "não sei" (sem regime até a próxima linha calculável). */
  undecidedFrom?: string[];
  revenue: Record<string, number>;
  /** RBT12 da empresa por mês; ausente = histórico incompleto. */
  history?: Record<string, number>;
  /** Preenchido pelo repositório falso com o período que a função pediu. */
  asked?: Period;
}

function repos(world: World) {
  const forbidden = async (): Promise<never> => {
    throw new Error("as versões sem tx abrem outro withTenant e travam o pool (I1)");
  };
  const taxRepo = {
    // Só as versões que recebem o `tx` da rota são válidas: abrir outro `withTenant` seguraria
    // uma segunda conexão do pool enquanto a rota segura a dela.
    loadSettings: forbidden,
    loadRules: forbidden,
    loadSettingsIn: async () => ({
      enabled: world.enabled ?? true,
      periods: world.periods,
      undecidedFrom: world.undecidedFrom ?? [],
    }),
    loadRulesIn: async () => RULES,
    companyRevenueHistory: async (_tx: Transaction, _tenant: string, month: string) => {
      const cents = world.history?.[month];
      return { historyCents: cents ?? 0, historyComplete: cents !== undefined };
    },
  } as unknown as TaxRepo;
  const reportReader = {
    revenueByMonth: async (_tx: Transaction, _scope: ReportScope, period: Period) => {
      world.asked = period;
      return Object.entries(world.revenue)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([month, grossRevenueCents]) => ({ month, grossRevenueCents }));
    },
  };
  return { taxRepo, reportReader };
}

const run = (world: World, period = { from: "2026-01-01", to: "2026-12-31" }) =>
  estimateForPeriod(TX, repos(world), TENANT, SCOPE, period);

describe("estimateForPeriod", () => {
  it("opção desligada devolve null", async () => {
    const result = await run({
      enabled: false,
      periods: [{ validFrom: "2026-01-01", regime: "mei", params: {} }],
      revenue: { "2026-10": 1_000_000 },
    });
    expect(result).toBeNull();
  });

  it("CA02: Simples, um mês, igual a um cálculo independente", async () => {
    // RBT12 de R$ 240.000 (2ª faixa): efetiva = (240000 × 7,30% − 5940) / 240000 = 4,825%.
    // Receita do mês R$ 20.000 → R$ 965,00.
    const result = await run(
      {
        periods: [{ validFrom: "2026-01-01", regime: "simples_nacional", params: {} }],
        revenue: { "2026-06": 2_000_000 },
        history: { "2026-06": 24_000_000 },
      },
      { from: "2026-06-01", to: "2026-06-30" },
    );
    expect(result).toEqual({
      amountCents: 96_500,
      revenueSharePermille: 48, // 96500 / 2000000 = 4,825% → 48,25 permille, arredondado
      regime: "simples_nacional",
      months: [
        {
          month: "2026-06",
          amountCents: 96_500,
          components: [{ label: "Simples Nacional", amountCents: 96_500 }],
          regime: "simples_nacional",
          rbt12Source: "history",
        },
      ],
      issues: [],
      disclaimer: TAX_DISCLAIMER,
    });
  });

  it("troca de regime no meio do período: cada mês usa o regime dele", async () => {
    const result = await run(
      {
        periods: [
          { validFrom: "2026-01-01", regime: "simples_nacional", params: {} },
          { validFrom: "2026-11-01", regime: "lucro_presumido", params: {} },
        ],
        revenue: { "2026-10": 2_000_000, "2026-11": 2_000_000 },
        history: { "2026-10": 24_000_000 },
      },
      { from: "2026-10-01", to: "2026-11-30" },
    );
    expect(result?.months.map((m) => [m.month, m.amountCents])).toEqual([
      ["2026-10", 96_500], // Simples 4,825%
      ["2026-11", 73_000], // Presumido: 0,65% + 3,00% de 20.000,00
    ]);
    expect(result?.months.map((m) => m.regime)).toEqual(["simples_nacional", "lucro_presumido"]);
    expect(result?.months[0]?.rbt12Source).toBe("history");
    expect(result?.months[1]).not.toHaveProperty("rbt12Source");
    expect(result?.regime).toBe("lucro_presumido");
    expect(result?.amountCents).toBe(169_500);
  });

  it("dez/2026 a 19,00% e jan/2027 a 18,90% (RBT12 na 6ª faixa)", async () => {
    // RBT12 R$ 4.000.000: efetiva dez = (4M × 19,00% − 378.000) / 4M = 9,55%; jan = 9,45%.
    // Receita R$ 10.000 em cada mês.
    const result = await run(
      {
        periods: [{ validFrom: "2026-01-01", regime: "simples_nacional", params: {} }],
        revenue: { "2026-12": 1_000_000, "2027-01": 1_000_000 },
        history: { "2026-12": 400_000_000, "2027-01": 400_000_000 },
      },
      { from: "2026-12-01", to: "2027-01-31" },
    );
    expect(result?.months.map((m) => [m.month, m.amountCents])).toEqual([
      ["2026-12", 95_500],
      ["2027-01", 94_500],
    ]);
    expect(result?.amountCents).toBe(190_000);
  });

  it("MEI em jan/2027 não tem regra: issue rule_missing e total null", async () => {
    const result = await run(
      {
        periods: [{ validFrom: "2026-01-01", regime: "mei", params: {} }],
        revenue: { "2026-12": 500_000, "2027-01": 500_000 },
      },
      { from: "2026-12-01", to: "2027-01-31" },
    );
    expect(result?.issues).toEqual([{ month: "2027-01", reason: "rule_missing" }]);
    expect(result?.amountCents).toBeNull();
    expect(result?.revenueSharePermille).toBeNull();
    expect(result?.months.map((m) => [m.month, m.amountCents])).toEqual([["2026-12", 8205]]);
    expect(result?.regime).toBe("mei");
  });

  it("mês antes do início do regime não entra", async () => {
    const result = await run(
      {
        periods: [{ validFrom: "2026-11-01", regime: "lucro_presumido", params: {} }],
        revenue: { "2026-10": 9_000_000, "2026-11": 2_000_000 },
      },
      { from: "2026-10-01", to: "2026-11-30" },
    );
    expect(result?.months.map((m) => m.month)).toEqual(["2026-11"]);
    expect(result?.amountCents).toBe(73_000);
    // 73.000 / 2.000.000 = 3,65%: o mês anterior ao regime (9.000.000) não entra no denominador.
    expect(result?.revenueSharePermille).toBe(37);
  });

  it('período em "não sei" não herda o regime anterior (nem o RBT12 dele)', async () => {
    // Simples desde mar/2026; "não sei" desde jun/2026; Presumido desde out/2026.
    const result = await run(
      {
        periods: [
          { validFrom: "2026-03-01", regime: "simples_nacional", params: {} },
          { validFrom: "2026-10-01", regime: "lucro_presumido", params: {} },
        ],
        undecidedFrom: ["2026-06-01"],
        revenue: {
          "2026-05": 1_000_000,
          "2026-06": 1_000_000,
          "2026-09": 1_000_000,
          "2026-10": 2_000_000,
        },
        history: { "2026-05": 24_000_000 },
      },
      { from: "2026-05-01", to: "2026-10-31" },
    );
    // Maio ainda é Simples; jun a set não têm regime (nem issue); outubro é Presumido.
    expect(result?.months.map((m) => [m.month, m.regime])).toEqual([
      ["2026-05", "simples_nacional"],
      ["2026-10", "lucro_presumido"],
    ]);
    expect(result?.issues).toEqual([]);
    expect(result?.regime).toBe("lucro_presumido");
    // O % usa só a receita dos meses estimados (maio e outubro).
    expect(result?.revenueSharePermille).toBe(
      Math.round(((result?.amountCents ?? 0) * 1000) / 3_000_000),
    );
  });

  it("todos os meses antes do início do regime: nada a estimar (null)", async () => {
    const result = await run(
      {
        periods: [{ validFrom: "2027-01-01", regime: "lucro_presumido", params: {} }],
        revenue: { "2026-10": 9_000_000 },
      },
      { from: "2026-10-01", to: "2026-10-31" },
    );
    expect(result).toBeNull();
  });

  it("mês sem receita: Simples dá 0 e MEI dá o valor fixo", async () => {
    const simplesResult = await run(
      {
        periods: [{ validFrom: "2026-01-01", regime: "simples_nacional", params: {} }],
        revenue: { "2026-03": 0 },
        history: { "2026-03": 24_000_000 },
      },
      { from: "2026-03-01", to: "2026-03-31" },
    );
    expect(simplesResult?.amountCents).toBe(0);
    expect(simplesResult?.revenueSharePermille).toBeNull();
    const mei = await run(
      {
        periods: [{ validFrom: "2026-01-01", regime: "mei", params: {} }],
        revenue: { "2026-03": 0 },
      },
      { from: "2026-03-01", to: "2026-03-31" },
    );
    expect(mei?.amountCents).toBe(8205);
  });

  it("histórico incompleto: usa o RBT12 informado; sem ele, issue param_missing", async () => {
    const informed = await run(
      {
        periods: [
          {
            validFrom: "2026-01-01",
            regime: "simples_nacional",
            params: { rbt12Cents: 24_000_000 },
          },
        ],
        revenue: { "2026-06": 2_000_000 },
      },
      { from: "2026-06-01", to: "2026-06-30" },
    );
    expect(informed?.amountCents).toBe(96_500);
    expect(informed?.months[0]?.rbt12Source).toBe("informed");
    // O valor do RBT12 nunca entra na resposta.
    expect(JSON.stringify(informed)).not.toContain("24000000");

    const missing = await run(
      {
        periods: [{ validFrom: "2026-01-01", regime: "simples_nacional", params: {} }],
        revenue: { "2026-06": 2_000_000 },
      },
      { from: "2026-06-01", to: "2026-06-30" },
    );
    expect(missing?.issues).toEqual([{ month: "2026-06", reason: "param_missing" }]);
    expect(missing?.amountCents).toBeNull();
  });

  it("RBT12 informado que não é inteiro seguro e não negativo vale como ausente", async () => {
    for (const bad of [null, "240000", -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      const result = await run(
        {
          periods: [
            {
              validFrom: "2026-01-01",
              regime: "simples_nacional",
              params: { rbt12Cents: bad as unknown as number },
            },
          ],
          revenue: { "2026-06": 2_000_000 },
        },
        { from: "2026-06-01", to: "2026-06-30" },
      );
      expect(result?.issues, String(bad)).toEqual([{ month: "2026-06", reason: "param_missing" }]);
      expect(result?.amountCents).toBeNull();
    }
    // Zero informado é válido (empresa sem receita no ano anterior).
    const zero = await run(
      {
        periods: [
          { validFrom: "2026-01-01", regime: "simples_nacional", params: { rbt12Cents: 0 } },
        ],
        revenue: { "2026-06": 2_000_000 },
      },
      { from: "2026-06-01", to: "2026-06-30" },
    );
    expect(zero?.issues).toEqual([]);
    expect(zero?.months[0]?.rbt12Source).toBe("informed");
  });

  it("RBT12 acima da última faixa (R$ 4,8 mi) vira issue rule_missing", async () => {
    const result = await run(
      {
        periods: [{ validFrom: "2026-01-01", regime: "simples_nacional", params: {} }],
        revenue: { "2026-06": 2_000_000 },
        history: { "2026-06": 500_000_000 },
      },
      { from: "2026-06-01", to: "2026-06-30" },
    );
    expect(result?.issues).toEqual([{ month: "2026-06", reason: "rule_missing" }]);
    expect(result?.amountCents).toBeNull();
  });

  it("período que corta o mês: a receita é a do recorte e o MEI continua com o mês inteiro", async () => {
    const world: World = {
      periods: [{ validFrom: "2026-01-01", regime: "mei", params: {} }],
      revenue: { "2026-03": 120_000 },
    };
    const period = { from: "2026-03-10", to: "2026-03-20" };
    const mei = await run(world, period);
    expect(world.asked).toEqual(period);
    expect(mei?.amountCents).toBe(8205);
    expect(mei?.months).toHaveLength(1);
    // Percentual direto: só a receita do recorte entra (R$ 1.200,00 × 3,65% = R$ 43,80).
    const presumed = await run(
      {
        periods: [{ validFrom: "2026-01-01", regime: "lucro_presumido", params: {} }],
        revenue: { "2026-03": 120_000 },
      },
      period,
    );
    expect(presumed?.amountCents).toBe(4_380);
  });

  it("não altera os parâmetros guardados da configuração", async () => {
    const params = {};
    await run(
      {
        periods: [{ validFrom: "2026-01-01", regime: "simples_nacional", params }],
        revenue: { "2026-06": 2_000_000 },
        history: { "2026-06": 24_000_000 },
      },
      { from: "2026-06-01", to: "2026-06-30" },
    );
    expect(params).toEqual({});
  });
});
