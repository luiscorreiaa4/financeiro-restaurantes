import { type DreReport, dreReportSchema } from "@app/core/contracts";
import type { ApiClient } from "@/lib/api/client";
import type { DreParams } from "./dre-params";

export type DreApi = {
  /** DRE do mês, montada no servidor (RF28): a tela só formata. */
  get(p: DreParams): Promise<DreReport>;
};

/** Rota `/api/reports/dre`. A resposta é validada contra o contrato `.strict()`. */
export function dreApi(client: ApiClient): DreApi {
  return {
    get: (p) =>
      client.get(
        `/api/reports/dre?${new URLSearchParams({ month: p.month, detail: p.detail })}`,
        dreReportSchema,
      ),
  };
}
