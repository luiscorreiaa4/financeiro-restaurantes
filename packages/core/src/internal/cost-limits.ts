// Limites e alertas de custo de IA por empresa (RF21.R4, RNF08.R2, RF38.R1). Dinheiro em
// micro-dólar inteiro (1 US$ = 1.000.000). O alerta nunca bloqueia o cliente.

export interface CostLimits {
  readonly monthlyLimitUsdMicros: number;
  readonly perMessageRefUsdMicros: number;
  /** Abaixo disso a média é instável e não gera alerta. */
  readonly perMessageMinMessages: number;
}

/** US$ 5/mês e US$ 0,015/mensagem. `[PROVISÓRIO – P20]` */
export const AI_COST_DEFAULTS: CostLimits = {
  monthlyLimitUsdMicros: 5_000_000,
  perMessageRefUsdMicros: 15_000,
  perMessageMinMessages: 30,
};

export const COST_ALERT_KINDS = ["monthly_cost", "cost_per_message"] as const;
export type CostAlertKind = (typeof COST_ALERT_KINDS)[number];

export interface CostAlert {
  readonly kind: CostAlertKind;
  readonly valueUsdMicros: number;
  readonly thresholdUsdMicros: number;
}

/** Custo médio por mensagem processada; sem mensagem não há média. */
export function averageCostPerMessage(costUsdMicros: number, processed: number): number | null {
  return processed === 0 ? null : Math.round(costUsdMicros / processed);
}

export function evaluateCostAlerts(input: {
  costUsdMicros: number;
  processed: number;
  limits: CostLimits;
}): CostAlert[] {
  const { costUsdMicros, processed, limits } = input;
  const alerts: CostAlert[] = [];
  if (costUsdMicros > limits.monthlyLimitUsdMicros) {
    alerts.push({
      kind: "monthly_cost",
      valueUsdMicros: costUsdMicros,
      thresholdUsdMicros: limits.monthlyLimitUsdMicros,
    });
  }
  const average = averageCostPerMessage(costUsdMicros, processed);
  if (
    average !== null &&
    processed >= limits.perMessageMinMessages &&
    average > limits.perMessageRefUsdMicros
  ) {
    alerts.push({
      kind: "cost_per_message",
      valueUsdMicros: average,
      thresholdUsdMicros: limits.perMessageRefUsdMicros,
    });
  }
  return alerts;
}
