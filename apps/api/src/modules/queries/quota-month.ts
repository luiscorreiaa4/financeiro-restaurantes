import { type Clock, monthStartInstant } from "@app/core";

/** Mês de negócio da cota de consultas (RF21.R3): sempre o de São Paulo, qualquer unidade. */
export const QUOTA_TIME_ZONE = "America/Sao_Paulo";

/**
 * Início do mês da cota, como instante. É a única definição: o canal (recusa ao esgotar) e a cota
 * que o dono vê no painel contam `whatsapp_queries` a partir dele.
 */
export function quotaMonthStart(clock: Clock): Date {
  return monthStartInstant(clock.today(QUOTA_TIME_ZONE));
}
