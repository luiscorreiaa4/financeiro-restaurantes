import {
  type TaxSettingsResponse,
  type TaxSettingsUpdate,
  taxSettingsResponseSchema,
} from "@app/core/contracts";
import type { ApiClient } from "@/lib/api/client";

export type TaxApi = {
  get(): Promise<TaxSettingsResponse>;
  /** Grava e devolve a configuração relida (RF39.R1, R2): só o dono (`tax:configure`). */
  save(body: TaxSettingsUpdate): Promise<TaxSettingsResponse>;
};

/** Configuração do imposto estimado (`/api/settings/tax`), com a resposta validada no contrato. */
export function taxApi(client: ApiClient): TaxApi {
  return {
    get: () => client.get("/api/settings/tax", taxSettingsResponseSchema),
    save: (body) => client.put("/api/settings/tax", body, taxSettingsResponseSchema),
  };
}
