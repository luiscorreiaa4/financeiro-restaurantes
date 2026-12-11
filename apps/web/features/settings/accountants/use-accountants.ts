"use client";

import { useMemo } from "react";
import { browserApi } from "@/lib/api/browser-client";
import { contextHeaderOf, type FullMe } from "@/lib/api/me-contract";
import { type AccountantsApi, accountantsApi } from "./accountants-api";

export type AccountantsScope = {
  ctx: { tenantId: string; unitId: string };
  api: AccountantsApi;
  /** Conforto: a API confere `user:manage` (só o dono) e a situação da conta. */
  canManage: boolean;
};

export function useAccountantsScope(me: FullMe): AccountantsScope {
  const api = useMemo(() => accountantsApi(browserApi(() => contextHeaderOf(me))), [me]);
  const { tenantId, unitId, allowedActions, accountStatus } = me.context;
  const canManage = allowedActions.includes("user:manage") && accountStatus === "active";
  return useMemo(
    () => ({ ctx: { tenantId, unitId }, api, canManage }),
    [tenantId, unitId, api, canManage],
  );
}
