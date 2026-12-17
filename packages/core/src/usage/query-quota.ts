// Cota mensal de consultas pelo WhatsApp, como o dono a vê (RF21.R3, RF21.Obs1). Função pura:
// a tela não calcula nada, `ratioPermille` e `warn` saem daqui, pela API.

/** Aviso ao dono ao atingir 80% da cota (RF21.R3), em por mil para ficar em inteiros. */
export const QUERY_QUOTA_WARN_PERMILLE = 800;

export interface QueryQuotaStatus {
  readonly used: number;
  readonly quota: number;
  /** Uso sobre a cota, em por mil, arredondado para baixo e limitado a 1000. */
  readonly ratioPermille: number;
  readonly warn: boolean;
}

/** Inteiro não negativo; o que não for número finito vira 0 (falha fechado, sem NaN na tela). */
const count = (value: number): number =>
  Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;

/**
 * `warn` quando `used * 1000 >= quota * 800` (sem divisão, sem ponto flutuante). Cota zero ou
 * negativa: o canal recusa toda consulta (`used >= quota`), então a cota conta como esgotada
 * (1000 por mil, com aviso) em vez de dividir por zero.
 */
export function queryQuotaStatus(used: number, quota: number): QueryQuotaStatus {
  const usedCount = count(used);
  const quotaCount = count(quota);
  if (quotaCount === 0) {
    return { used: usedCount, quota: 0, ratioPermille: 1000, warn: true };
  }
  return {
    used: usedCount,
    quota: quotaCount,
    ratioPermille: Math.min(1000, Math.floor((usedCount * 1000) / quotaCount)),
    warn: usedCount * 1000 >= quotaCount * QUERY_QUOTA_WARN_PERMILLE,
  };
}
