"use client";

import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { browserApi } from "@/lib/api/browser-client";
import { contextHeaderOf, type FullMe } from "@/lib/api/me-contract";
import { tenantKey } from "@/lib/query/keys";
import { type QueryQuotaApi, queryQuotaApi } from "./query-quota-api";

const NUMBER = new Intl.NumberFormat("pt-BR");

/** Só o dono tem `usage:view` (RF21.Obs1): quem não tem nunca chama a rota. */
export const QUOTA_ACTION = "usage:view";

function Banner({ me, api }: { me: FullMe; api?: QueryQuotaApi }) {
  const client = useMemo(
    () => api ?? queryQuotaApi(browserApi(() => contextHeaderOf(me))),
    [api, me],
  );
  const ctx = { tenantId: me.context.tenantId, unitId: me.context.unitId };
  const quota = useQuery({
    queryKey: tenantKey(ctx, "usage", "queries"),
    queryFn: () => client.get(),
  });

  // Aviso é conforto: erro ou carregando não mostram nada. A tela não calcula o percentual.
  if (quota.data?.warn !== true) return null;
  return (
    <aside
      aria-label="Aviso da cota de consultas"
      className="rounded-lg border border-destructive p-3 text-sm"
    >
      Você usou {NUMBER.format(quota.data.used)} de {NUMBER.format(quota.data.quota)} consultas pelo
      WhatsApp neste mês. No painel não há limite.
    </aside>
  );
}

/**
 * Faixa do dashboard quando o dono passa de 80% da cota de consultas pelo WhatsApp (RF21.R3).
 * A autorização real é da API (403 para os outros papéis); aqui só se evita a chamada inútil.
 */
export function QueryQuotaBanner({ me, api }: { me: FullMe; api?: QueryQuotaApi }) {
  if (!me.context.allowedActions.includes(QUOTA_ACTION)) return null;
  return <Banner me={me} api={api} />;
}
