"use client";

import type { ColumnMapping } from "@app/core";
import type { ImportDetailResponse } from "@app/core/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { tenantKey } from "@/lib/query/keys";
import { actionErrorText } from "./api-error-code";
import { IMPORT_ERROR_TEXTS } from "./import-texts";
import {
  buildMappingBody,
  DATE_ORDER_LABELS,
  DECIMAL_SEPARATOR_LABELS,
  DIRECTION_LABELS,
  initialMappingForm,
  MAPPABLE_KIND_LABELS,
  MAPPING_FIELD_LABELS,
  MAPPING_FIELDS,
  type MappableKind,
  type MappingFormValues,
} from "./mapping-form";
import { type ImportsScope, useSetMapping } from "./use-imports";

const selectClass =
  "h-9 w-full min-w-0 rounded-md border border-input bg-background px-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:h-11";

function Select({
  label,
  value,
  onChange,
  children,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  children: React.ReactNode;
}) {
  const id = useId();
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <label htmlFor={id} className="text-sm font-medium">
        {label}
      </label>
      <select
        id={id}
        className={selectClass}
        autoComplete="off"
        value={value}
        onChange={(event) => onChange(event.target.value)}
      >
        {children}
      </select>
    </div>
  );
}

function sampleTable(file: NonNullable<ImportDetailResponse["file"]>, columnCount: number) {
  const cells = (row: readonly string[]) =>
    Array.from({ length: columnCount }, (_, index) => row[index] ?? "");
  return (
    <div className="overflow-x-auto rounded-lg border">
      <table className="w-full text-sm">
        <thead>
          <tr>
            {cells(file.header).map((cell, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: a posição da coluna é a identidade.
              <th key={index} scope="col" className="whitespace-nowrap px-2 py-1 text-left">
                {cell || `Coluna ${index + 1}`}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {file.sample.map((row, rowIndex) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: a posição da linha é a identidade.
            <tr key={rowIndex} className="border-t">
              {cells(row).map((cell, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: a posição da coluna é a identidade.
                <td key={index} className="whitespace-nowrap px-2 py-1">
                  {cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * Mapeamento das colunas (RF35.R2): cabeçalho e cinco linhas de amostra (texto puro, vêm do
 * arquivo), um seletor de coluna por campo e as regras de leitura. "Aplicar mapeamento" manda o
 * lote de volta à análise. Só existe para quem vê as linhas e para arquivo com colunas (planilha e
 * CSV do banco): o OFX não tem mapeamento nem amostra. Quem monta a tela usa `key={item.version}`
 * para o formulário recomeçar do mapeamento novo depois de uma releitura.
 */
export function MappingEditor({
  scope,
  detail,
}: {
  scope: ImportsScope;
  detail: ImportDetailResponse;
}) {
  const { item, file } = detail;
  const queryClient = useQueryClient();
  const setMapping = useSetMapping(scope, item.id);
  const headingId = useId();
  const sending = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState<MappingFormValues | null>(() =>
    item.canSeeRows && item.mapping !== null && file !== null ? initialMappingForm(item) : null,
  );
  if (form === null || file === null) return null;

  const columnCount = Math.max(file.header.length, ...file.sample.map((row) => row.length));
  const needed = item.errorCode === "mapping_needed";

  function update(patch: Partial<MappingFormValues>) {
    setForm((current) => (current === null ? current : { ...current, ...patch }));
  }

  async function apply() {
    if (sending.current || form === null) return;
    sending.current = true;
    setError(null);
    try {
      await setMapping.mutateAsync(buildMappingBody(form, item));
    } catch (e) {
      setError(actionErrorText(e));
      // A versão mudou (outra aba, outro usuário): relê o lote para a tela refletir o que existe.
      await queryClient.invalidateQueries({ queryKey: tenantKey(scope.ctx, "imports", item.id) });
    } finally {
      sending.current = false;
    }
  }

  return (
    <details
      aria-labelledby={headingId}
      open={needed}
      className={`rounded-lg border p-4 ${needed ? "border-destructive" : ""}`}
    >
      <summary id={headingId} className="cursor-pointer text-base font-medium">
        Mapeamento das colunas
      </summary>
      <div className="mt-3 flex flex-col gap-4">
        {needed && <p className="text-sm font-medium">{IMPORT_ERROR_TEXTS.mapping_needed}</p>}
        {sampleTable(file, columnCount)}

        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {MAPPING_FIELDS.map((field) => (
            <Select
              key={field}
              label={MAPPING_FIELD_LABELS[field]}
              value={form.columns[field] === null ? "" : String(form.columns[field])}
              onChange={(value) =>
                update({
                  columns: { ...form.columns, [field]: value === "" ? null : Number(value) },
                })
              }
            >
              <option value="">Não existe</option>
              {Array.from({ length: columnCount }, (_, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: a posição da coluna é a identidade.
                <option key={index} value={String(index)}>
                  {`${index + 1}: ${file.header[index] || "(sem título)"}`}
                </option>
              ))}
            </Select>
          ))}
        </div>

        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Select
            label="Como saber receita ou despesa"
            value={form.direction}
            onChange={(value) => update({ direction: value as MappingFormValues["direction"] })}
          >
            {Object.entries(DIRECTION_LABELS).map(([value, text]) => (
              <option key={value} value={value}>
                {text}
              </option>
            ))}
          </Select>
          <Select
            label="Ordem da data"
            value={form.dateOrder}
            onChange={(value) => update({ dateOrder: value as ColumnMapping["dateOrder"] })}
          >
            {Object.entries(DATE_ORDER_LABELS).map(([value, text]) => (
              <option key={value} value={value}>
                {text}
              </option>
            ))}
          </Select>
          <Select
            label="Separador decimal"
            value={form.decimalSeparator}
            onChange={(value) =>
              update({ decimalSeparator: value as ColumnMapping["decimalSeparator"] })
            }
          >
            {Object.entries(DECIMAL_SEPARATOR_LABELS).map(([value, text]) => (
              <option key={value} value={value}>
                {text}
              </option>
            ))}
          </Select>
          <Select
            label="Tipo do arquivo"
            value={form.kind}
            onChange={(value) => update({ kind: value as MappableKind })}
          >
            {Object.entries(MAPPABLE_KIND_LABELS).map(([value, text]) => (
              <option key={value} value={value}>
                {text}
              </option>
            ))}
          </Select>
        </div>

        {error !== null && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <div>
          <Button disabled={setMapping.isPending} onClick={() => void apply()}>
            Aplicar mapeamento
          </Button>
        </div>
      </div>
    </details>
  );
}
