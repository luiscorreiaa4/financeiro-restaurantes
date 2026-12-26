import { type Clock, type InstantRange, quotaMonthAt } from "@app/core";

/** Mês corrente da cota de consultas (RF21.R3), com uma leitura só do relógio. */
export function currentQuotaMonth(clock: Pick<Clock, "now">): InstantRange {
  return quotaMonthAt(clock.now());
}
