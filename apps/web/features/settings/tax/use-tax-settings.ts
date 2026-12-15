"use client";

import type { TaxSettingsResponse, TaxSettingsUpdate } from "@app/core/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo } from "react";
import { browserApi } from "@/lib/api/browser-client";
import { contextHeaderOf, type FullMe } from "@/lib/api/me-contract";
import { tenantKey } from "@/lib/query/keys";
import { type TaxApi, taxApi } from "./tax-api";

export type TaxScope = {
  ctx: { tenantId: string; unitId: string };
  api: TaxApi;
};

/** Empresa e unidade ativas (para as chaves de query) e o cliente da API do imposto. */
export function useTaxScope(me: FullMe): TaxScope {
  const api = useMemo(() => taxApi(browserApi(() => contextHeaderOf(me))), [me]);
  const { tenantId, unitId } = me.context;
  return useMemo(() => ({ ctx: { tenantId, unitId }, api }), [tenantId, unitId, api]);
}

export function useTaxSettings(scope: TaxScope) {
  return useQuery({
    queryKey: tenantKey(scope.ctx, "settings", "tax"),
    queryFn: () => scope.api.get(),
  });
}

/**
 * Grava a configuração. Ao salvar, o cartão do dashboard, a DRE e os totais mudam (a estimativa
 * aparece ou some), então invalida os relatórios da empresa além da própria configuração.
 */
export function useSaveTaxSettings(scope: TaxScope) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: TaxSettingsUpdate) => scope.api.save(body),
    onSuccess: (saved: TaxSettingsResponse) => {
      queryClient.setQueryData(tenantKey(scope.ctx, "settings", "tax"), saved);
      return queryClient.invalidateQueries({ queryKey: tenantKey(scope.ctx, "reports") });
    },
  });
}
