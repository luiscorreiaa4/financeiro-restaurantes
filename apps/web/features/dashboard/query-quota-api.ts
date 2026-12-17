import { type QueryQuota, queryQuotaSchema } from "@app/core/contracts";
import type { ApiClient } from "@/lib/api/client";

export type QueryQuotaApi = {
  /** Uso do mês, cota e aviso de 80%: tudo calculado no servidor (RF21.R3). Só o dono pode ler. */
  get(): Promise<QueryQuota>;
};

/** `GET /api/usage/queries`, validada contra o contrato `.strict()`. */
export function queryQuotaApi(client: ApiClient): QueryQuotaApi {
  return { get: () => client.get("/api/usage/queries", queryQuotaSchema) };
}
