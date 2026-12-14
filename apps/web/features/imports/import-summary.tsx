import { timestampToBR, UNDO_WINDOW_DAYS } from "@app/core";
import type { ImportItem } from "@app/core/contracts";
import { formatBusinessDate, todayBusinessDate } from "@/lib/format";
import { IMPORT_KIND_LABELS, IMPORT_STATUS_LABELS } from "./import-texts";

const NUMBER = new Intl.NumberFormat("pt-BR");

/**
 * Último dia para desfazer: `completedAt` mais `UNDO_WINDOW_DAYS` dias, como `dd/MM/yyyy` em
 * America/Sao_Paulo. A tela só mostra a data; quem decide se ainda dá é a API.
 */
export function undoDeadline(completedAt: string): string {
  const deadline = new Date(completedAt);
  deadline.setUTCDate(deadline.getUTCDate() + UNDO_WINDOW_DAYS);
  return formatBusinessDate(todayBusinessDate(deadline));
}

function Field({ label, children }: { label: string; children: string }) {
  return (
    <div className="flex flex-col gap-0.5">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words text-sm">{children}</dd>
    </div>
  );
}

/**
 * Cabeçalho comum do lote: arquivo, tipo, unidade, situação, contagens e quem enviou. É o que quem
 * não vê as linhas (`canSeeRows` falso) recebe (RF35.Obs8). Nome do arquivo e do autor são texto.
 */
export function ImportSummary({ item }: { item: ImportItem }) {
  return (
    <dl className="grid grid-cols-1 gap-3 rounded-lg border p-4 sm:grid-cols-2 lg:grid-cols-3">
      <Field label="Arquivo">{item.fileName}</Field>
      <Field label="Tipo">{IMPORT_KIND_LABELS[item.kind]}</Field>
      <Field label="Unidade">{item.unitName}</Field>
      <Field label="Situação">{IMPORT_STATUS_LABELS[item.status]}</Field>
      <Field label="Importadas">{NUMBER.format(item.importedCount)}</Field>
      <Field label="Duplicadas">{NUMBER.format(item.duplicateCount)}</Field>
      <Field label="Com erro">{NUMBER.format(item.errorCount)}</Field>
      <Field label="Enviada por">{item.createdBy.name}</Field>
      <Field label="Enviada em">{timestampToBR(item.createdAt)}</Field>
    </dl>
  );
}
