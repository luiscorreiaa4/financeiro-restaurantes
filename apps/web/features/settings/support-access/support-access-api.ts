import { type SupportAccessState, supportAccessStateSchema } from "@app/core/contracts";
import type { ApiClient } from "@/lib/api/client";

export type SupportAccessApi = {
  get(): Promise<SupportAccessState>;
  /** Autoriza ou renova por 24 h; o prazo é do servidor, nunca do cliente (RF38.R3). */
  authorize(): Promise<SupportAccessState>;
  /** Revoga toda autorização vigente. Vale também em conta somente leitura. */
  revoke(): Promise<SupportAccessState>;
};

/** `/api/settings/support-access`: só o dono (`support:grant`). O corpo vai vazio (`{}`). */
export function supportAccessApi(client: ApiClient): SupportAccessApi {
  const path = "/api/settings/support-access";
  return {
    get: () => client.get(path, supportAccessStateSchema),
    authorize: () => client.post(path, {}, supportAccessStateSchema),
    revoke: () => client.delete(path, {}, supportAccessStateSchema),
  };
}
