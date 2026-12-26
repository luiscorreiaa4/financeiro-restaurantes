"use client";

import type { ImportDetailResponse } from "@app/core/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { formatCents } from "@/lib/format";
import { tenantKey } from "@/lib/query/keys";
import { actionErrorText } from "./api-error-code";
import { ImportRows } from "./import-rows";
import { IMPORT_ROW_ERROR_TEXTS } from "./import-texts";
import { type ImportsScope, isImportBusy, useConfirmImport } from "./use-imports";

const NUMBER = new Intl.NumberFormat("pt-BR");
const DIRECTION_TEXT = { revenue: "Receita", expense: "Despesa" } as const;

/** "2026-12" como "12/2026". */
function monthLabel(month: string): string {
  return `${month.slice(5)}/${month.slice(0, 4)}`;
}

function Totals({ totals }: { totals: ImportDetailResponse["totals"] }) {
  const headingId = useId();
  if (totals.length === 0) return null;
  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-2">
      <h3 id={headingId} className="text-base font-medium">
        O que vai ser importado
      </h3>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Mês</TableHead>
            <TableHead>Tipo</TableHead>
            <TableHead className="text-right">Lançamentos</TableHead>
            <TableHead className="text-right">Total</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {totals.map((total) => (
            <TableRow key={`${total.month}-${total.direction}`}>
              <TableCell>{monthLabel(total.month)}</TableCell>
              <TableCell>{DIRECTION_TEXT[total.direction]}</TableCell>
              <TableCell className="text-right">{NUMBER.format(total.count)}</TableCell>
              <TableCell className="text-right">{formatCents(total.totalCents)}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </section>
  );
}

function Problems({ problems }: { problems: ImportDetailResponse["problems"] }) {
  const headingId = useId();
  if (problems.length === 0) return null;
  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-2 rounded-lg border p-3">
      <h3 id={headingId} className="text-base font-medium">
        Problemas encontrados
      </h3>
      <ul className="flex flex-col gap-1 text-sm">
        {problems.map((row) => (
          <li key={row.position} className="break-words">
            <span className="font-medium">Linha {row.position + 1}</span>
            {row.errorCode !== null && (
              <>
                <span>: </span>
                <span>{IMPORT_ROW_ERROR_TEXTS[row.errorCode]}</span>
              </>
            )}
            {row.description !== "" && (
              <span className="text-muted-foreground"> ({row.description})</span>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * Prévia do lote que aguarda confirmação (RF35.R3): totais por mês e direção (do servidor), os
 * problemas, as linhas com a decisão de cada uma e o "Confirmar". Só para quem vê as linhas. Com
 * `readOnly`, a conferência continua, sem decidir nem confirmar.
 */
export function ImportPreview({
  scope,
  detail,
  readOnly = false,
}: {
  scope: ImportsScope;
  detail: ImportDetailResponse;
  readOnly?: boolean;
}) {
  const { item } = detail;
  const confirmImport = useConfirmImport(scope, item.id);
  const queryClient = useQueryClient();
  const sending = useRef(false);
  const [error, setError] = useState<string | null>(null);

  async function confirm() {
    if (sending.current) return;
    sending.current = true;
    setError(null);
    try {
      await confirmImport.mutateAsync({ expectedVersion: item.version });
    } catch (e) {
      setError(actionErrorText(e));
      // O lote mudou ou um lançamento foi tomado: relê para a tela refletir o que existe.
      await queryClient.invalidateQueries({ queryKey: tenantKey(scope.ctx, "imports", item.id) });
    } finally {
      sending.current = false;
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <Totals totals={detail.totals} />
      <Problems problems={detail.problems} />
      <ImportRows
        scope={scope}
        importId={item.id}
        enabled={item.canSeeRows && !isImportBusy(item)}
        readOnly={readOnly}
      />
      {error !== null && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {!readOnly && (
        <div>
          <Button disabled={confirmImport.isPending} onClick={() => void confirm()}>
            Confirmar importação
          </Button>
        </div>
      )}
    </div>
  );
}
