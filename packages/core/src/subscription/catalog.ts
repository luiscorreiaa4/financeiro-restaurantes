export const PAID_PLANS = ["essential", "professional", "founder"] as const;
export type PaidPlan = (typeof PAID_PLANS)[number];
export type SubscriptionPlan = "trial" | PaidPlan;
export type BillingCycle = "monthly" | "annual";

export interface UnitPrices {
  readonly firstUnitCents: number;
  readonly additionalUnitCents: number;
}

export interface PlanTerms {
  readonly queriesPerMonth: number;
  readonly maxUnits: number | null;
  readonly maxUsers: number | null;
  /** Nível de direitos definido no catálogo, independente do preço do Fundador. */
  readonly rank: number | null;
  readonly prices: Readonly<Partial<Record<BillingCycle, UnitPrices>>>;
}

export interface PlanCatalog {
  readonly version: string;
  readonly trialDays: number;
  readonly plans: Readonly<Record<SubscriptionPlan, PlanTerms>>;
}

// [PROVISÓRIO – P03] RF01.R15, RF21.R3 e RF37. Sem oferta comercial até a definição
// dos preços e tetos. O simulador injeta seu próprio catálogo completo.
const defaults = {
  queriesPerMonth: 300,
  maxUnits: null,
  maxUsers: null,
  rank: null,
  prices: {},
} as const;

export const PLAN_CATALOG = {
  version: "p03-v1",
  trialDays: 14,
  plans: {
    trial: defaults,
    essential: defaults,
    professional: { ...defaults, queriesPerMonth: 1000 },
    founder: defaults,
  },
} as const satisfies PlanCatalog;
