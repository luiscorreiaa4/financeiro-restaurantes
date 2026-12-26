import {
  type CostLimits,
  effectiveLimits,
  type LimitOverrides,
  type SubscriptionPlan,
} from "@app/core";

/** O que o canal precisa do banco: a sobreposição da empresa (papel `app`, sob RLS). */
export interface TenantLimitsReader {
  get(tenantId: string): Promise<LimitOverrides | null>;
}

/** Limites de custo de IA que valem para a empresa (C11): o próprio ou, onde faltar, o padrão. */
export function createLimitsFor(
  store: TenantLimitsReader,
): (tenantId: string) => Promise<CostLimits> {
  return async (tenantId) => effectiveLimits(await store.get(tenantId));
}

/** Cota mensal de consultas pelo WhatsApp que vale para a empresa (RF21.R3, C11). */
export function createQueriesQuotaFor(store: {
  quotaSource(
    tenantId: string,
  ): Promise<{ plan: SubscriptionPlan; queriesPerMonth: number | null }>;
}): (tenantId: string) => Promise<number> {
  return async (tenantId) => {
    const source = await store.quotaSource(tenantId);
    return effectiveLimits(source, source.plan).queriesPerMonth;
  };
}
