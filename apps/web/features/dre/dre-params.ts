import { DRE_DETAILS, type DreDetail } from "@app/core/contracts";

/** Estado da DRE, que mora na URL: o mês (AAAA-MM) e o detalhamento (RF28.R1). */
export interface DreParams {
  month: string;
  detail: DreDetail;
}

const MONTH = /^(19|20)\d{2}-(0[1-9]|1[0-2])$/;

/**
 * Lê o estado da URL. Mês ausente ou inválido volta ao mês corrente de `today`
 * (data de negócio em America/Sao_Paulo, vinda do servidor); detalhe inválido volta a GRUPOS.
 */
export function parseDreParams(params: URLSearchParams, today: string): DreParams {
  const month = params.get("month");
  const detail = params.get("detail");
  return {
    month: month !== null && MONTH.test(month) ? month : today.slice(0, 7),
    detail: DRE_DETAILS.find((d) => d === detail) ?? "groups",
  };
}

/** Texto da query string; `parseDreParams` lê de volta o mesmo estado. */
export function serializeDreParams(p: DreParams): string {
  const params = new URLSearchParams();
  params.set("month", p.month);
  params.set("detail", p.detail);
  return params.toString();
}
