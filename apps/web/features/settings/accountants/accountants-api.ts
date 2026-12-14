import {
  type AccountantInviteBody,
  type AccountantItem,
  type AccountantReactivateBody,
  accountantListResponseSchema,
  accountantResponseSchema,
} from "@app/core/contracts";
import type { ApiClient } from "@/lib/api/client";

export type AccountantsApi = {
  list(): Promise<AccountantItem[]>;
  invite(body: AccountantInviteBody): Promise<AccountantItem>;
  revoke(membershipId: string): Promise<AccountantItem>;
  reactivate(membershipId: string, body: AccountantReactivateBody): Promise<AccountantItem>;
};

const BASE = "/api/settings/accountants";

/** Contador da empresa (F13a). Toda resposta é validada contra o contrato (`@app/core`). */
export function accountantsApi(client: ApiClient): AccountantsApi {
  const path = (id: string, action: string) => `${BASE}/${encodeURIComponent(id)}/${action}`;
  return {
    list: async () => (await client.get(BASE, accountantListResponseSchema)).items,
    invite: async (body) => (await client.post(BASE, body, accountantResponseSchema)).item,
    revoke: async (id) =>
      (await client.post(path(id, "revoke"), {}, accountantResponseSchema)).item,
    reactivate: async (id, body) =>
      (await client.post(path(id, "reactivate"), body, accountantResponseSchema)).item,
  };
}
