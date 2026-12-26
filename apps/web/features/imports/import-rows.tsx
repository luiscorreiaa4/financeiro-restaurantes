"use client";

import { FLAG_LABELS } from "@app/core";
import type { ImportDecisionBody, ImportRowItem } from "@app/core/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { useId, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { formatBusinessDate, formatCents } from "@/lib/format";
import { tenantKey } from "@/lib/query/keys";
import { actionErrorText } from "./api-error-code";
import {
  IMPORT_DECISION_LABELS,
  IMPORT_ROW_ERROR_TEXTS,
  IMPORT_ROW_STATUS_LABELS,
} from "./import-texts";
import { EntrySummary } from "./reconcile-candidates";
import { RowDecision } from "./row-decision";
import { type ImportsScope, useDecideRow, useImportRows } from "./use-imports";

type StatusFilter = "all" | "ok" | "duplicate" | "error";

const FILTER_LABELS: Record<StatusFilter, string> = {
  all: "Todas",
  ok: "Ok",
  duplicate: "Duplicadas",
  error: "Com erro",
};

const DIRECTION_TEXT = { revenue: "Receita", expense: "Despesa" } as const;

const selectClass =
  "h-9 w-full min-w-0 rounded-md border border-input bg-background px-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:h-11 sm:w-56";

/**
 * O que `RowDecision` mostra, sem os botões: o lançamento casado ou os candidatos e a decisão
 * registrada. Pede à API os mesmos lançamentos que ele.
 */
function RowDecisionSummary({ scope, row }: { scope: ImportsScope; row: ImportRowItem }) {
  if (row.status === "error") return null;
  const matched = row.matchKind === null ? null : row.matchEntryId;
  const exact = row.matchKind === "exact" && matched !== null;
  const entryIds = matched !== null ? [matched] : row.candidateEntryIds;
  const title = exact ? "Já lançado" : matched !== null ? "Conciliar com" : "Candidatos";
  return (
    <div className="flex flex-col gap-1">
      {entryIds.length > 0 && <p className="text-xs font-medium">{title}</p>}
      <ul className="flex flex-col gap-2">
        {entryIds.map((entryId) => (
          <li key={entryId}>
            <EntrySummary scope={scope} entryId={entryId} />
            {matched === null && row.decision === "reconcile" && row.matchEntryId === entryId && (
              <p className="text-xs font-medium">Escolhido para conciliar</p>
            )}
          </li>
        ))}
      </ul>
      {!exact && (
        <p className="text-xs text-muted-foreground">
          Decisão: {IMPORT_DECISION_LABELS[row.decision]}
        </p>
      )}
    </div>
  );
}

function RowCard({
  scope,
  row,
  readOnly,
  disabled,
  onDecide,
}: {
  scope: ImportsScope;
  row: ImportRowItem;
  readOnly: boolean;
  disabled: boolean;
  onDecide: (position: number, body: ImportDecisionBody) => void;
}) {
  const names = [row.categoryName, row.paymentMethodName, row.salesChannelName, row.supplierName];
  return (
    <li className="flex flex-col gap-2 rounded-lg border p-3 text-sm">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-col gap-0.5">
          <p className="flex gap-2 text-xs text-muted-foreground">
            <span>Linha {row.position + 1}</span>
            <span>{row.occurredOn === null ? "—" : formatBusinessDate(row.occurredOn)}</span>
          </p>
          <p className="break-words font-medium">{row.description}</p>
        </div>
        <div className="flex flex-col items-end gap-0.5">
          <span className="font-medium">
            {row.amountCents === null ? "—" : formatCents(row.amountCents)}
          </span>
          {row.direction !== null && (
            <span className="text-xs text-muted-foreground">{DIRECTION_TEXT[row.direction]}</span>
          )}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
        {names.map(
          (name, index) =>
            // biome-ignore lint/suspicious/noArrayIndexKey: a posição do campo é a identidade.
            name !== null && <span key={index}>{name}</span>,
        )}
        <span>{IMPORT_ROW_STATUS_LABELS[row.status]}</span>
        {row.errorCode !== null && (
          <span className="text-destructive">{IMPORT_ROW_ERROR_TEXTS[row.errorCode]}</span>
        )}
      </div>
      {row.flags.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {row.flags.map((flag) => (
            <Badge key={flag} variant="outline">
              {FLAG_LABELS[flag]}
            </Badge>
          ))}
        </div>
      )}
      {readOnly ? (
        <RowDecisionSummary scope={scope} row={row} />
      ) : (
        <RowDecision scope={scope} row={row} disabled={disabled} onDecide={onDecide} />
      )}
    </li>
  );
}

/**
 * Linhas da prévia, 50 por página, com filtro de situação e a decisão de cada uma (RF35.R3). Só
 * existe para quem vê as linhas (`enabled`). A tela não ordena nem soma: cada página vem do servidor.
 */
export function ImportRows({
  scope,
  importId,
  enabled,
  readOnly = false,
}: {
  scope: ImportsScope;
  importId: string;
  enabled: boolean;
  readOnly?: boolean;
}) {
  const filterId = useId();
  const [filter, setFilter] = useState<StatusFilter>("all");
  const [error, setError] = useState<string | null>(null);
  const rows = useImportRows(scope, importId, filter === "all" ? undefined : filter, enabled);
  const decideRow = useDecideRow(scope, importId);
  const queryClient = useQueryClient();
  // Trava síncrona: dois cliques no mesmo instante chegam antes de o React desabilitar os botões.
  const sending = useRef(false);
  const items = rows.data?.pages.flatMap((page) => page.rows) ?? [];

  async function decide(position: number, body: ImportDecisionBody) {
    if (sending.current) return;
    sending.current = true;
    setError(null);
    try {
      await decideRow.mutateAsync({ position, body });
    } catch (e) {
      setError(actionErrorText(e));
      // Lote que mudou, lançamento tomado, linha com erro: relê para a tela refletir o que existe.
      await queryClient.invalidateQueries({ queryKey: tenantKey(scope.ctx, "imports", importId) });
    } finally {
      sending.current = false;
    }
  }

  return (
    <section aria-label="Linhas do arquivo" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <h3 className="text-base font-medium">Linhas</h3>
        <div className="flex flex-col gap-1">
          <label htmlFor={filterId} className="text-sm font-medium">
            Situação das linhas
          </label>
          <select
            id={filterId}
            className={selectClass}
            autoComplete="off"
            value={filter}
            onChange={(event) => setFilter(event.target.value as StatusFilter)}
          >
            {(Object.keys(FILTER_LABELS) as StatusFilter[]).map((value) => (
              <option key={value} value={value}>
                {FILTER_LABELS[value]}
              </option>
            ))}
          </select>
        </div>
      </div>
      {error !== null && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {rows.isPending ? (
        <p className="text-sm text-muted-foreground">Carregando linhas…</p>
      ) : rows.isError ? (
        <div className="flex flex-col items-start gap-2 text-sm">
          <p>Não foi possível carregar as linhas.</p>
          <Button variant="outline" onClick={() => void rows.refetch()}>
            Tentar de novo
          </Button>
        </div>
      ) : items.length === 0 ? (
        <p className="text-sm text-muted-foreground">Nenhuma linha nesta situação.</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {items.map((row) => (
            <RowCard
              key={row.position}
              scope={scope}
              row={row}
              readOnly={readOnly}
              disabled={decideRow.isPending}
              onDecide={(position, body) => void decide(position, body)}
            />
          ))}
        </ul>
      )}
      {rows.hasNextPage && (
        <div>
          <Button
            variant="outline"
            disabled={rows.isFetchingNextPage}
            onClick={() => void rows.fetchNextPage()}
          >
            Carregar mais
          </Button>
        </div>
      )}
    </section>
  );
}
