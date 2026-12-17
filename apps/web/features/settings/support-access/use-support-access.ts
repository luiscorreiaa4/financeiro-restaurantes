"use client";

import type { SupportAccessState } from "@app/core/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo } from "react";
import { browserApi } from "@/lib/api/browser-client";
import { contextHeaderOf, type FullMe } from "@/lib/api/me-contract";
import { tenantKey } from "@/lib/query/keys";
import { type SupportAccessApi, supportAccessApi } from "./support-access-api";

export type SupportAccessScope = {
  ctx: { tenantId: string; unitId: string };
  api: SupportAccessApi;
};

export function useSupportAccessScope(me: FullMe): SupportAccessScope {
  const api = useMemo(() => supportAccessApi(browserApi(() => contextHeaderOf(me))), [me]);
  const { tenantId, unitId } = me.context;
  return useMemo(() => ({ ctx: { tenantId, unitId }, api }), [tenantId, unitId, api]);
}

const keyOf = (scope: SupportAccessScope) => tenantKey(scope.ctx, "settings", "support-access");

export function useSupportAccess(scope: SupportAccessScope) {
  // A trilha muda quando a equipe lê: refaz ao voltar à aba.
  return useQuery({ queryKey: keyOf(scope), queryFn: () => scope.api.get(), staleTime: 0 });
}

/** Autorizar e revogar devolvem o estado já relido: vira o estado da tela. */
export function useSupportAccessAction(scope: SupportAccessScope, kind: "authorize" | "revoke") {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => (kind === "authorize" ? scope.api.authorize() : scope.api.revoke()),
    onSuccess: (state: SupportAccessState) => {
      queryClient.setQueryData(keyOf(scope), state);
    },
  });
}
