import { describe, expect, it } from "vitest";
import {
  countPlanUsage,
  PLAN_CATALOG,
  type PlanCatalog,
  planDirection,
  planExcess,
  type QuoteInput,
  quotePlan,
} from "./index";

const essential = {
  rank: 1,
  maxUnits: 3,
  maxUsers: 2,
  queriesPerMonth: 300,
  prices: {
    monthly: { firstUnitCents: 10000, additionalUnitCents: 8000 },
    annual: { firstUnitCents: 100000, additionalUnitCents: 75000 },
  },
} as const;
const catalog = {
  ...PLAN_CATALOG,
  version: "simulator",
  plans: {
    ...PLAN_CATALOG.plans,
    essential,
    professional: { ...essential, rank: 2, maxUnits: 10, maxUsers: 5, queriesPerMonth: 1000 },
    founder: {
      ...essential,
      rank: 2,
      maxUsers: 5,
      prices: { monthly: { firstUnitCents: 5000, additionalUnitCents: 4000 } },
    },
  },
} as const satisfies PlanCatalog;
const selection = {
  plan: "essential",
  billingCycle: "monthly",
  contractedUnits: 3,
  founderEligible: false,
  current: null,
  usage: { activeUnits: 3, countedUsers: 2 },
} as const satisfies QuoteInput;

describe("capacidade da empresa inteira (RF04.Obs2, RF05.Obs4)", () => {
  it("conta cada unidade ativa e cada vínculo elegível uma vez, mesmo na aceitação do convite", () => {
    const units = [
      { id: "A", status: "active" },
      { id: "A", status: "active" },
      { id: "B", status: "inactive" },
    ] as const;
    const memberships = [
      { id: "1", role: "owner", status: "active" },
      { id: "2", role: "manager", status: "invited" },
      { id: "3", role: "staff", status: "invited" },
      { id: "4", role: "staff", status: "deactivated" },
      { id: "5", role: "accountant", status: "active" },
      { id: "6", role: "accountant", status: "invited" },
    ] as const;
    expect(countPlanUsage(units, memberships)).toEqual({ activeUnits: 1, countedUsers: 3 });
    expect(
      countPlanUsage(units, [...memberships, { id: "2", role: "manager", status: "active" }]),
    ).toEqual({ activeUnits: 1, countedUsers: 3 });
  });

  it("aplica o menor teto entre o contrato e o plano e mede os dois excedentes", () => {
    const usage = { activeUnits: 3, countedUsers: 5 };
    for (const [maxUnits, contractedUnits] of [
      [1, 3],
      [3, 1],
    ] as const) {
      expect(planExcess(usage, { maxUnits, contractedUnits, maxUsers: 2 })).toEqual({
        excessUnits: 2,
        excessUsers: 3,
      });
    }
  });
});

describe("cotação de assinatura do servidor (RF37)", () => {
  it("cobra a primeira unidade e duas adicionais em cada ciclo com o desconto correspondente", () => {
    expect(quotePlan(selection, catalog)).toEqual({
      ok: true,
      value: {
        totalCents: 26000,
        discountCents: 4000,
        direction: "initial",
        catalogVersion: "simulator",
        excessUnits: 0,
        excessUsers: 0,
      },
    });
    expect(quotePlan({ ...selection, billingCycle: "annual" }, catalog)).toMatchObject({
      ok: true,
      value: { totalCents: 250000, discountCents: 50000 },
    });
  });

  it("informa na cotação da redução as duas unidades e o usuário a inativar (CA04)", () => {
    expect(
      quotePlan(
        {
          ...selection,
          contractedUnits: 1,
          usage: { activeUnits: 3, countedUsers: 3 },
          current: { plan: "professional", contractedUnits: 3 },
        },
        catalog,
      ),
    ).toMatchObject({
      ok: true,
      value: {
        direction: "downgrade",
        totalCents: 10000,
        discountCents: 0,
        excessUnits: 2,
        excessUsers: 1,
      },
    });
  });

  it("a direção compara só direitos: outro preço não muda, e catálogo incompleto não decide", () => {
    const current = { plan: "professional", contractedUnits: 2 } as const;
    const priceless = {
      ...catalog,
      plans: { ...catalog.plans, essential: { ...essential, prices: {} } },
    };
    for (const published of [catalog, priceless])
      expect(planDirection({ plan: "essential", contractedUnits: 2, current }, published)).toBe(
        "downgrade",
      );
    expect(planDirection({ plan: "professional", contractedUnits: 3, current }, catalog)).toBe(
      "upgrade",
    );
    expect(
      planDirection({ plan: "essential", contractedUnits: 2, current }, PLAN_CATALOG),
    ).toBeNull();
  });

  it("mesmo no mesmo plano reduzir unidades é redução e aumentar é elevação", () => {
    for (const [contractedUnits, direction] of [
      [1, "downgrade"],
      [2, "equivalent"],
      [3, "upgrade"],
    ] as const) {
      expect(
        quotePlan(
          { ...selection, contractedUnits, current: { plan: "essential", contractedUnits: 2 } },
          catalog,
        ),
      ).toMatchObject({
        ok: true,
        value: { direction },
      });
    }
  });

  it("exige elegibilidade explícita para Fundador e usa os direitos mesmo se o preço cair", () => {
    const founder = {
      ...selection,
      plan: "founder",
      current: { plan: "essential", contractedUnits: 3 },
    } as const;
    expect(quotePlan(founder, catalog)).toEqual({
      ok: false,
      error: { code: "founder_ineligible" },
    });
    expect(quotePlan({ ...founder, founderEligible: true }, catalog)).toMatchObject({
      ok: true,
      value: { direction: "upgrade", totalCents: 13000 },
    });
  });

  it("não comercializa sem preço do ciclo, rank ou teto do plano", () => {
    expect(quotePlan(selection, PLAN_CATALOG)).toEqual({
      ok: false,
      error: { code: "catalog_incomplete" },
    });
    for (const missing of [
      { prices: {} },
      { maxUsers: null },
      { maxUnits: null },
      { rank: null },
    ]) {
      expect(
        quotePlan(selection, {
          ...catalog,
          plans: { ...catalog.plans, essential: { ...essential, ...missing } },
        }),
      ).toEqual({ ok: false, error: { code: "catalog_incomplete" } });
    }
  });

  it("recusa quantidade impossível, inclusive maior que o teto da oferta e uso negativo", () => {
    for (const contractedUnits of [0, 1.5, -1, 4, Number.POSITIVE_INFINITY]) {
      expect(quotePlan({ ...selection, contractedUnits }, catalog).ok).toBe(false);
    }
    expect(
      quotePlan({ ...selection, usage: { activeUnits: 0, countedUsers: -1 } }, catalog).ok,
    ).toBe(false);
  });

  it("rejeita centavos fracionados, negativos, preço sem desconto e total ou desconto inseguros", () => {
    const max = Number.MAX_SAFE_INTEGER;
    for (const [firstUnitCents, additionalUnitCents] of [
      [100.1, 50],
      [100, -1],
      [100, 100],
      [max, 1],
      [max - 2, 1],
    ] as const) {
      const invalid = {
        ...essential,
        prices: { monthly: { firstUnitCents, additionalUnitCents } },
      };
      expect(
        quotePlan(selection, { ...catalog, plans: { ...catalog.plans, essential: invalid } }).ok,
      ).toBe(false);
    }
  });
});
