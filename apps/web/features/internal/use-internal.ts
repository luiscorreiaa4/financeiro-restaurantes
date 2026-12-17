"use client";

import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { browserApi } from "@/lib/api/browser-client";
import { createInternalApi, type InternalApi } from "./internal-api";

// Chaves `["internal", ...]`: o painel interno olha várias empresas, então `tenantKey` não se aplica.
export const internalKeys = {
  me: ["internal", "me"],
  accounts: (params: { q?: string; limit?: number }) => ["internal", "accounts", params],
  account: (id: string) => ["internal", "account", id],
  usage: (month: string) => ["internal", "usage", month],
  health: ["internal", "health"],
  alerts: (month: string) => ["internal", "alerts", month],
  referralCodes: ["internal", "referral-codes"],
} as const;

export function useInternalApi(): InternalApi {
  return useMemo(() => createInternalApi(browserApi(() => null)), []);
}

/** A porta do painel: refaz a cada volta à aba para perceber o segundo fator vencido (12 h). */
export function useInternalMe(api: InternalApi, options: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: internalKeys.me,
    queryFn: () => api.me(),
    enabled: options.enabled ?? true,
    staleTime: 0,
  });
}

/** Lista de contas por cursor; "Carregar mais" chama `fetchNextPage`. O cursor não vai para a URL. */
export function useInternalAccounts(api: InternalApi, params: { q?: string; limit?: number }) {
  return useInfiniteQuery({
    queryKey: internalKeys.accounts(params),
    queryFn: ({ pageParam }) => api.accounts({ ...params, cursor: pageParam }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
}

/** Cada leitura do detalhe entra na trilha interna (C9): sem refazer sozinho ao voltar à aba. */
export function useInternalAccount(api: InternalApi, id: string) {
  return useQuery({
    queryKey: internalKeys.account(id),
    queryFn: () => api.account(id),
    refetchOnWindowFocus: false,
  });
}

export function useInternalUsage(api: InternalApi, month: string) {
  return useQuery({ queryKey: internalKeys.usage(month), queryFn: () => api.usage(month) });
}

export function useInternalHealth(api: InternalApi) {
  return useQuery({ queryKey: internalKeys.health, queryFn: () => api.health(), staleTime: 0 });
}

export function useInternalAlerts(api: InternalApi, month: string) {
  return useQuery({ queryKey: internalKeys.alerts(month), queryFn: () => api.alerts(month) });
}

export function useInternalReferralCodes(api: InternalApi) {
  return useQuery({ queryKey: internalKeys.referralCodes, queryFn: () => api.referralCodes() });
}
