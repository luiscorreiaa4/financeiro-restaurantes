"use client";

import type { ImportDecisionBody, ImportRowItem } from "@app/core/contracts";
import { Button } from "@/components/ui/button";
import { IMPORT_DECISION_LABELS } from "./import-texts";
import { EntrySummary } from "./reconcile-candidates";
import type { ImportsScope } from "./use-imports";

function DecisionButton({
  label,
  pressed,
  disabled,
  onClick,
}: {
  label: string;
  pressed: boolean;
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <Button
      size="sm"
      variant={pressed ? "default" : "outline"}
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onClick}
    >
      {label}
    </Button>
  );
}

/**
 * Decisão de uma linha da prévia (RF35.R3, Obs5). Linha com erro não tem decisão. No extrato:
 * `exact` é "Já lançado" (nada a decidir); `near` oferece "Conciliar" com o lançamento casado; sem
 * casado mas com candidatos, a pessoa escolhe um. Em todo caso a linha pode ser importada ou pulada.
 * A API confere tudo de novo (linha com erro, lançamento já tomado, lote que mudou).
 */
export function RowDecision({
  scope,
  row,
  disabled,
  onDecide,
}: {
  scope: ImportsScope;
  row: ImportRowItem;
  disabled: boolean;
  onDecide: (position: number, body: ImportDecisionBody) => void;
}) {
  if (row.status === "error") return null;
  const decide = (body: ImportDecisionBody) => onDecide(row.position, body);

  if (row.matchKind === "exact" && row.matchEntryId !== null) {
    return (
      <div className="flex flex-col gap-1">
        <p className="text-xs font-medium">Já lançado</p>
        <EntrySummary scope={scope} entryId={row.matchEntryId} />
      </div>
    );
  }

  const reconciled = row.decision === "reconcile";
  const matched = row.matchKind === "near" ? row.matchEntryId : null;
  const showCandidates = matched === null && row.candidateEntryIds.length > 0;

  return (
    <div className="flex flex-col gap-2">
      {matched !== null && (
        <div className="flex flex-col gap-1">
          <p className="text-xs font-medium">Conciliar com</p>
          <EntrySummary scope={scope} entryId={matched} />
        </div>
      )}
      {showCandidates && (
        <div className="flex flex-col gap-1">
          <p className="text-xs font-medium">Escolha o lançamento para conciliar</p>
          <ul className="flex flex-col gap-2">
            {row.candidateEntryIds.map((entryId) => (
              <li
                key={entryId}
                className="flex flex-wrap items-center justify-between gap-2 rounded-md border p-2"
              >
                <EntrySummary scope={scope} entryId={entryId} />
                <DecisionButton
                  label="Conciliar com este"
                  pressed={reconciled && row.matchEntryId === entryId}
                  disabled={disabled}
                  onClick={() => decide({ decision: "reconcile", entryId })}
                />
              </li>
            ))}
          </ul>
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        {matched !== null && (
          <DecisionButton
            label="Conciliar"
            pressed={reconciled}
            disabled={disabled}
            onClick={() => decide({ decision: "reconcile", entryId: matched })}
          />
        )}
        <DecisionButton
          label={IMPORT_DECISION_LABELS.import}
          pressed={row.decision === "import"}
          disabled={disabled}
          onClick={() => decide({ decision: "import" })}
        />
        <DecisionButton
          label={IMPORT_DECISION_LABELS.skip}
          pressed={row.decision === "skip"}
          disabled={disabled}
          onClick={() => decide({ decision: "skip" })}
        />
      </div>
    </div>
  );
}
