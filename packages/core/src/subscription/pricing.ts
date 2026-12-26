import { err, ok, type Result } from "../errors/result";
import { type Money, money } from "../money/money";
import type { MembershipStatus, Role } from "../permissions/permissions";
import type { UnitRecord } from "../registry/unit";
import {
  type BillingCycle,
  PAID_PLANS,
  type PaidPlan,
  type PlanCatalog,
  type PlanTerms,
} from "./catalog";

export interface PlanUsage {
  readonly activeUnits: number;
  readonly countedUsers: number;
}

export interface PlanCapacity {
  readonly maxUnits: number;
  readonly maxUsers: number;
  readonly contractedUnits: number;
}

export interface PlanExcess {
  readonly excessUnits: number;
  readonly excessUsers: number;
}

/** RF04/05. Recebe o estado atual ou projetado de toda a empresa, sem filtro de unidade. */
export function countPlanUsage(
  units: readonly Pick<UnitRecord, "id" | "status">[],
  memberships: readonly {
    readonly id: string;
    readonly status: MembershipStatus;
    readonly role: Role;
  }[],
): PlanUsage {
  const active = new Set<string>();
  const counted = new Set<string>();
  for (const unit of units) {
    if (unit.status === "active") active.add(unit.id);
  }
  for (const member of memberships) {
    if ((member.status === "active" || member.status === "invited") && member.role !== "accountant")
      counted.add(member.id);
  }
  return { activeUnits: active.size, countedUsers: counted.size };
}

/** Revalidar também na virada do ciclo. Qualquer excedente impede aplicar a mudança. */
export function planExcess(usage: PlanUsage, limits: PlanCapacity): PlanExcess {
  return {
    excessUnits: Math.max(0, usage.activeUnits - Math.min(limits.contractedUnits, limits.maxUnits)),
    excessUsers: Math.max(0, usage.countedUsers - limits.maxUsers),
  };
}

export interface QuoteInput {
  readonly plan: PaidPlan;
  readonly billingCycle: BillingCycle;
  readonly contractedUnits: number;
  /** Elegibilidade, contrato vigente e uso são da empresa relida no servidor. */
  readonly founderEligible: boolean;
  readonly current: { readonly plan: PaidPlan; readonly contractedUnits: number } | null;
  readonly usage: PlanUsage;
}

export type PlanDirection = "initial" | "upgrade" | "downgrade" | "equivalent";
export type PlanQuote = Result<
  PlanExcess & {
    readonly catalogVersion: string;
    readonly direction: PlanDirection;
    readonly totalCents: Money;
    readonly discountCents: Money;
  },
  {
    readonly code:
      | "invalid_selection"
      | "founder_ineligible"
      | "catalog_incomplete"
      | "unsafe_price";
  }
>;

type RankedPlan = PlanTerms & {
  readonly rank: number;
  readonly maxUnits: number;
  readonly maxUsers: number;
};
const count = (n: number): boolean => Number.isSafeInteger(n) && n >= 0;
const positive = (n: number | null): n is number => n !== null && Number.isSafeInteger(n) && n > 0;

function ranked(plan: PlanTerms | undefined): plan is RankedPlan {
  return (
    !!plan &&
    positive(plan.maxUnits) &&
    positive(plan.maxUsers) &&
    plan.rank !== null &&
    count(plan.rank) &&
    count(plan.queriesPerMonth)
  );
}

type PlanChange = Pick<QuoteInput, "contractedUnits" | "current">;
function directionFor(
  input: PlanChange,
  target: RankedPlan,
  catalog: PlanCatalog,
): PlanDirection | null {
  const { current, contractedUnits } = input;
  if (!current) return "initial";
  const existing = catalog.plans[current.plan];
  if (!ranked(existing) || !positive(current.contractedUnits)) return null;
  // Uma perda de direitos, mesmo junto com um aumento de vagas, precisa aguardar a virada.
  const rights = [
    [target.rank, existing.rank],
    [target.maxUsers, existing.maxUsers],
    [target.queriesPerMonth, existing.queriesPerMonth],
    [contractedUnits, current.contractedUnits],
  ] as const;
  if (rights.some(([next, previous]) => next < previous)) return "downgrade";
  if (rights.some(([next, previous]) => next > previous)) return "upgrade";
  return "equivalent";
}

/** Direitos do destino contra os do contrato vigente, sem preço nem uso. Nulo: catálogo incompleto. */
export function planDirection(
  change: PlanChange & Pick<QuoteInput, "plan">,
  catalog: PlanCatalog,
): PlanDirection | null {
  const target = catalog.plans[change.plan];
  return ranked(target) ? directionFor(change, target, catalog) : null;
}

/** RF37. Uma cotação pode indicar excedentes. Ela não autoriza a troca nem a cobrança. */
export function quotePlan(input: QuoteInput, catalog: PlanCatalog): PlanQuote {
  const { plan, billingCycle, contractedUnits, usage } = input;
  if (
    !PAID_PLANS.includes(plan) ||
    !positive(contractedUnits) ||
    !count(usage.activeUnits) ||
    !count(usage.countedUsers)
  )
    return err({ code: "invalid_selection" });
  if (plan === "founder" && input.founderEligible !== true)
    return err({ code: "founder_ineligible" });

  const target = catalog.plans[plan];
  if (!ranked(target)) return err({ code: "catalog_incomplete" });
  if (contractedUnits > target.maxUnits) return err({ code: "invalid_selection" });
  const prices = target.prices[billingCycle];
  const direction = directionFor(input, target, catalog);
  if (
    !prices ||
    !direction ||
    !positive(prices.firstUnitCents) ||
    !count(prices.additionalUnitCents) ||
    prices.additionalUnitCents >= prices.firstUnitCents
  )
    return err({ code: "catalog_incomplete" });

  const first = BigInt(prices.firstUnitCents);
  const additional = BigInt(prices.additionalUnitCents);
  const extraUnits = BigInt(contractedUnits - 1);
  const total = money(Number(first + extraUnits * additional));
  const discount = money(Number(extraUnits * (first - additional)));
  if (!total.ok || !discount.ok) return err({ code: "unsafe_price" });

  return ok({
    catalogVersion: catalog.version,
    direction,
    totalCents: total.value,
    discountCents: discount.value,
    ...planExcess(usage, { ...target, contractedUnits }),
  });
}
