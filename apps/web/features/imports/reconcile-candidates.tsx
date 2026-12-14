"use client";

import { useQuery } from "@tanstack/react-query";
import { formatBusinessDate, formatCents } from "@/lib/format";
import { tenantKey } from "@/lib/query/keys";
import type { ImportsScope } from "./use-imports";

/**
 * Dados do lançamento candidato (`GET /api/entries/:id`, no recorte do ator). A chave fica sob
 * `entries`: quando um lançamento muda (inclusive ao desfazer uma importação), a leitura é refeita.
 */
function useEntrySummary(scope: ImportsScope, entryId: string) {
  return useQuery({
    queryKey: tenantKey(scope.ctx, "entries", "summary", entryId),
    queryFn: () => scope.api.entrySummary(entryId),
    // Um candidato que sumiu ou saiu do alcance não melhora com nova tentativa.
    retry: false,
    staleTime: 30_000,
  });
}

/** O lançamento candidato como texto: descrição, valor, data e categoria. Sem acesso, "indisponível". */
export function EntrySummary({ scope, entryId }: { scope: ImportsScope; entryId: string }) {
  const summary = useEntrySummary(scope, entryId);
  if (summary.isPending) {
    return <p className="text-xs text-muted-foreground">Carregando lançamento…</p>;
  }
  if (summary.isError || summary.data === null) {
    return <p className="text-xs text-muted-foreground">Lançamento indisponível</p>;
  }
  const entry = summary.data;
  return (
    <div className="flex min-w-0 flex-col text-xs">
      <p className="break-words font-medium">{entry.description}</p>
      <p>{`${formatCents(entry.amountCents)} em ${formatBusinessDate(entry.occurredOn)}`}</p>
      {entry.category !== null && <p className="text-muted-foreground">{entry.category.name}</p>}
    </div>
  );
}
