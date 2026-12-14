"use client";

import { DOCUMENT_MAX_BYTES, type ImportKind } from "@app/core";
import type { ImportItem } from "@app/core/contracts";
import { useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { IMPORT_KIND_LABELS, uploadErrorText } from "./import-texts";
import { NfeResult, type NfeResultValue } from "./nfe-result";
import type { ImportsScope } from "./use-imports";
import { useUpload } from "./use-upload";

/** Extensões que o seletor de arquivo oferece por tipo (a API confere o conteúdo de verdade). */
const ACCEPT: Record<ImportKind, string> = {
  spreadsheet_entries: ".xlsx,.csv",
  sales_report: ".xlsx,.csv",
  bank_statement: ".ofx,.csv",
  nfe_xml: ".xml",
};

/** Aviso fixo da planilha (E14b-5): sem coluna de categoria a folha não é reconhecida. */
export const SPREADSHEET_PAYROLL_WARNING =
  "Sem coluna de categoria, salários entram como despesa comum e ficam visíveis a quem não vê a folha.";

const selectClass =
  "h-9 w-full min-w-0 rounded-md border border-input bg-background px-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:h-11";

export type UnitOption = { id: string; name: string };

/**
 * Envio de arquivo de importação (RF35) e de XML de NF-e (RF31), compartilhado pela tela de nova
 * importação e pelo botão de Lançamentos. Recusa arquivo vazio ou acima de 10 MB sem chamar a API;
 * planilha, relatório e extrato seguem para `onQueued`, e o resultado do XML aparece aqui mesmo.
 */
export function UploadForm({
  scope,
  kinds,
  units,
  defaultUnitId,
  onQueued,
}: {
  scope: ImportsScope;
  kinds: readonly ImportKind[];
  units: readonly UnitOption[];
  defaultUnitId: string;
  onQueued: (item: ImportItem) => void;
}) {
  const ids = { kind: useId(), unit: useId(), file: useId() };
  const [kind, setKind] = useState<ImportKind>(kinds[0] ?? "spreadsheet_entries");
  const [chosenUnitId, setUnitId] = useState(defaultUnitId);
  // A unidade escolhida precisa existir na lista; senão vale a primeira (o que o seletor mostra).
  const unitId = units.some((unit) => unit.id === chosenUnitId)
    ? chosenUnitId
    : (units[0]?.id ?? "");
  const [file, setFile] = useState<File | null>(null);
  // Trocar o tipo ou terminar um XML recria o campo de arquivo (limpa a escolha anterior).
  const [fileField, setFileField] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<NfeResultValue | null>(null);
  const upload = useUpload(scope);
  // Trava síncrona: dois cliques no mesmo instante chegam antes de o React desabilitar o botão.
  const sending = useRef(false);

  async function send() {
    if (sending.current) return;
    if (file === null) {
      setError("Escolha um arquivo.");
      return;
    }
    sending.current = true;
    setError(null);
    setResult(null);
    try {
      const outcome = await upload.send({ kind, unitId, file });
      if (outcome.kind === "error") {
        setError(uploadErrorText(outcome.code));
      } else if (outcome.kind === "queued") {
        onQueued(outcome.item);
      } else {
        setResult(outcome);
        setFile(null);
        setFileField((n) => n + 1);
      }
    } finally {
      sending.current = false;
    }
  }

  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        void send();
      }}
    >
      {kinds.length > 1 && (
        <div className="flex flex-col gap-1">
          <label htmlFor={ids.kind} className="text-sm font-medium">
            Tipo
          </label>
          <select
            id={ids.kind}
            className={selectClass}
            autoComplete="off"
            value={kind}
            onChange={(event) => {
              setKind(event.target.value as ImportKind);
              setFile(null);
              setFileField((n) => n + 1);
              setError(null);
              setResult(null);
            }}
          >
            {kinds.map((option) => (
              <option key={option} value={option}>
                {IMPORT_KIND_LABELS[option]}
              </option>
            ))}
          </select>
        </div>
      )}

      <div className="flex flex-col gap-1">
        <label htmlFor={ids.unit} className="text-sm font-medium">
          Unidade
        </label>
        <select
          id={ids.unit}
          className={selectClass}
          autoComplete="off"
          value={unitId}
          onChange={(event) => setUnitId(event.target.value)}
        >
          {units.map((unit) => (
            <option key={unit.id} value={unit.id}>
              {unit.name}
            </option>
          ))}
        </select>
      </div>

      <div className="flex flex-col gap-1">
        <label htmlFor={ids.file} className="text-sm font-medium">
          Arquivo
        </label>
        <input
          key={fileField}
          id={ids.file}
          type="file"
          accept={ACCEPT[kind]}
          className="text-sm pointer-coarse:min-h-11 file:mr-3 file:rounded-md file:border file:bg-background file:px-3 file:py-1.5 file:text-sm"
          onChange={(event) => {
            setFile(event.target.files?.[0] ?? null);
            setError(null);
          }}
        />
        <p className="text-xs text-muted-foreground">
          Até {DOCUMENT_MAX_BYTES / (1024 * 1024)} MB.
        </p>
      </div>

      {kind === "spreadsheet_entries" && (
        <p className="rounded-lg border p-3 text-sm">{SPREADSHEET_PAYROLL_WARNING}</p>
      )}

      {error !== null && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {result !== null && <NfeResult result={result} />}

      <div>
        <Button type="submit" disabled={upload.pending}>
          Enviar
        </Button>
      </div>
    </form>
  );
}
