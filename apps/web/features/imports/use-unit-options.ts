"use client";

import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { z } from "zod";
import { browserApi } from "@/lib/api/browser-client";
import { contextHeaderOf, type FullMe } from "@/lib/api/me-contract";
import { tenantKey } from "@/lib/query/keys";
import { useIsClient } from "@/lib/use-is-client";
import type { UnitOption } from "./upload-form";

// Mesma chave e mesmo formato do seletor de contexto da casca: a lista de unidades é lida uma vez.
const unitsSchema = z.object({
  units: z.array(z.object({ id: z.string(), name: z.string() })),
});

/**
 * Unidades que o ator enxerga (`GET /api/units`) e a unidade que o envio usa por padrão: a do
 * contexto, ou a primeira quando o contexto é "Todas as unidades". Lista vazia enquanto carrega e
 * durante a hidratação: a casca usa a mesma chave e pode ter a resposta antes de a página hidratar;
 * usar esse dado já na primeira renderização divergiria do HTML do servidor (erro #418 do React).
 */
export function useUnitOptions(me: FullMe): { units: UnitOption[]; defaultUnitId: string } {
  const api = useMemo(() => browserApi(() => contextHeaderOf(me)), [me]);
  const isClient = useIsClient();
  const { tenantId, unitId } = me.context;
  const query = useQuery({
    queryKey: tenantKey({ tenantId, unitId }, "units"),
    queryFn: () => api.get("/api/units", unitsSchema),
  });
  const units = (isClient ? query.data?.units : undefined) ?? [];
  const defaultUnitId = unitId !== "all" ? unitId : (units[0]?.id ?? "");
  return { units, defaultUnitId };
}
