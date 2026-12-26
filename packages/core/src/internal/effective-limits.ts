// Limites efetivos por empresa (C11) e extensão do teste (C10). Dinheiro de IA em micro-dólar
// inteiro. Valor nulo ou ausente na sobreposição cai no padrão.
import type { DomainError } from "../errors/domain-errors";
import { fail } from "../errors/domain-errors";
import type { Result } from "../errors/result";
import { ok } from "../errors/result";
import { PLAN_CATALOG, type SubscriptionPlan } from "../subscription/catalog";
import { AI_COST_DEFAULTS, type CostLimits } from "./cost-limits";

/** Sobreposição por empresa (`tenant_limit_overrides`); cada campo nulo usa o padrão. */
export interface LimitOverrides {
  readonly monthlyLimitUsdMicros?: number | null;
  readonly perMessageRefUsdMicros?: number | null;
  readonly queriesPerMonth?: number | null;
}

/** Sem linha em `tenant_limit_overrides`: as três chaves nulas, tudo no padrão. */
export const NO_OVERRIDES: { readonly [K in keyof LimitOverrides]-?: number | null } = {
  monthlyLimitUsdMicros: null,
  perMessageRefUsdMicros: null,
  queriesPerMonth: null,
};

export type EffectiveLimits = CostLimits & { readonly queriesPerMonth: number };

/** O mínimo de mensagens do alerta por mensagem faz parte da P20 e não é ajustável. */
export function effectiveLimits(
  overrides: LimitOverrides | null,
  plan: SubscriptionPlan = "trial",
): EffectiveLimits {
  return {
    monthlyLimitUsdMicros:
      overrides?.monthlyLimitUsdMicros ?? AI_COST_DEFAULTS.monthlyLimitUsdMicros,
    perMessageRefUsdMicros:
      overrides?.perMessageRefUsdMicros ?? AI_COST_DEFAULTS.perMessageRefUsdMicros,
    perMessageMinMessages: AI_COST_DEFAULTS.perMessageMinMessages,
    queriesPerMonth: overrides?.queriesPerMonth ?? PLAN_CATALOG.plans[plan].queriesPerMonth,
  };
}

export const TRIAL_EXTENSION_MIN_DAYS = 1;
export const TRIAL_EXTENSION_MAX_DAYS = 90;

const DAY_MS = 86_400_000;

export type InvalidTrialExtension = Extract<DomainError, { code: "InvalidTrialExtension" }>;

/** Novo fim do teste: `days` (inteiros, de 1 a 90) a partir do maior entre o fim atual e agora. */
export function extendTrial(
  current: Date | null,
  now: Date,
  days: number,
): Result<Date, InvalidTrialExtension> {
  if (
    !Number.isInteger(days) ||
    days < TRIAL_EXTENSION_MIN_DAYS ||
    days > TRIAL_EXTENSION_MAX_DAYS
  ) {
    return fail("InvalidTrialExtension", { days });
  }
  const base = Math.max(current?.getTime() ?? now.getTime(), now.getTime());
  // Data inválida (`Invalid Date`) não vira prazo.
  if (Number.isNaN(base)) return fail("InvalidTrialExtension", { days });
  return ok(new Date(base + days * DAY_MS));
}
