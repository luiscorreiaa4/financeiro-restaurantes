"use client";

import { useSuspenseQuery } from "@tanstack/react-query";
import { tenantKey } from "@/lib/query/keys";
import type { DreApi } from "./dre-api";
import type { DreParams } from "./dre-params";

type TenantCtx = { tenantId: string; unitId: string };

/** Um `useSuspenseQuery` para a DRE; a chave leva empresa, unidade, mês e detalhe. */
export function useDre(ctx: TenantCtx, api: DreApi, p: DreParams) {
  return useSuspenseQuery({
    queryKey: tenantKey(ctx, "reports", "dre", p.month, p.detail),
    queryFn: () => api.get(p),
  });
}
