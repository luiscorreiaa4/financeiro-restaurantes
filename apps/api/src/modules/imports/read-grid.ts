import { DOCUMENT_MAX_BYTES, decodeText, parseCsv, sanitizeDescription } from "@app/core";
import { readXlsx } from "../../infra/xlsx/read-xlsx";
import type { ImportErrorCode } from "./queues";

/** Leitura do arquivo de planilha, só no worker de análise: a API nunca relê o arquivo. */
export interface Grid {
  readonly rows: readonly (readonly string[])[];
  /** Só XLSX: colunas gravadas como número, por linha. */
  readonly numericColumns: readonly ReadonlySet<number>[] | null;
}

const isZip = (bytes: Uint8Array) =>
  bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;

/** O banco recusa o NUL (um CSV em UTF-16 vem cheio deles): sai da grade antes de tudo. */
const withoutNul = (rows: readonly (readonly string[])[]) =>
  rows.map((row) => row.map((cell) => cell.replaceAll("\u0000", "")));

/** XLSX pelo conteúdo (ZIP) ou pela extensão; o resto é CSV. */
export function readGrid(
  bytes: Uint8Array,
  fileName: string,
): Grid | { errorCode: ImportErrorCode } {
  const namedXlsx = fileName.trim().toLowerCase().endsWith(".xlsx");
  if (!isZip(bytes) && !namedXlsx) {
    const rows = parseCsv(decodeText(bytes));
    if (!rows) return { errorCode: "too_many_rows" };
    return { rows: withoutNul(rows), numericColumns: null };
  }
  const sheet = readXlsx(bytes, { maxUncompressedBytes: 2 * DOCUMENT_MAX_BYTES });
  if (!sheet.ok) return { errorCode: sheet.error.code };
  return { rows: withoutNul(sheet.value.rows), numericColumns: sheet.value.numericColumns };
}

export const isBlank = (row: readonly string[]) => row.every((cell) => cell.trim() === "");

/** Linha do cabeçalho quando a pessoa ainda não disse: a primeira não vazia; -1 sem nenhuma. */
export const firstFilledRow = (grid: Grid) => grid.rows.findIndex((row) => !isBlank(row));

const DECIMAL = /^-?\d+\.\d+$/;

/**
 * Células sem CPF nem número de cartão (RF12.R3). O decimal gravado como número no XLSX fica: o
 * resto de ponto flutuante pareceria um número de cartão. Sem saber quais colunas são numéricas
 * (`numeric` omitido), todo decimal com ponto fica.
 */
export const redactCells = (cells: readonly string[], numeric?: ReadonlySet<number> | "any") =>
  cells.map((cell, column) =>
    (numeric === "any" || numeric?.has(column)) && DECIMAL.test(cell)
      ? cell
      : sanitizeDescription(cell),
  );
