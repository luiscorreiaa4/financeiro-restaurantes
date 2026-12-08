import { err, ok, type Result } from "@app/core";
import { XMLParser } from "fast-xml-parser";
import { strFromU8, unzipSync } from "fflate";

export type ReadXlsxError = { readonly code: "xlsx_invalid" | "xlsx_too_large" };

/** Tetos da grade montada: linha e coluna vêm da referência da célula, escrita por quem enviou. */
const MAX_SHEET_ROWS = 100_000;
const MAX_SHEET_COLUMNS = 256;
/**
 * Teto de marcas somadas nas partes lidas, para cada uma de `<` (elementos), `=` (atributos) e `&`
 * (entidades). A memória e o tempo do parser crescem com elas, não com os bytes: poucos KB
 * comprimidos de `<c/>` viravam gigabytes de árvore.
 */
const MAX_XML_MARKUP = 1_000_000;
const MARKS = [0x3c, 0x3d, 0x26] as const;

export interface SheetGrid {
  readonly rows: string[][];
  /** Por linha, as colunas gravadas como número (decimal sempre com ponto, qualquer que seja o idioma). */
  readonly numericColumns: ReadonlySet<number>[];
}

const ARRAY_TAGS = new Set(["sheet", "Relationship", "si", "r", "row", "c"]);

class TooLarge extends Error {}

type Node = Record<string, unknown>;

const node = (value: unknown): Node =>
  typeof value === "object" && value !== null ? (value as Node) : {};
const list = (value: unknown): Node[] => (Array.isArray(value) ? value.map(node) : []);

/** Texto de um elemento: puro, ou em `#text` quando há atributo (`xml:space`). */
const textOf = (value: unknown): string =>
  typeof value === "string" ? value : String(node(value)["#text"] ?? "");

/** Texto de `<si>` ou `<is>`: um `<t>` só ou a junção dos trechos com formatação (`<r><t>`). */
const richText = (value: Node): string =>
  value.t !== undefined
    ? textOf(value.t)
    : list(value.r)
        .map((run) => textOf(run.t))
        .join("");

function parsePart(bytes: Uint8Array): Node {
  const text = strFromU8(bytes);
  // Sem DOCTYPE só existem as cinco entidades predefinidas (mesma barreira do `parseXml`).
  if (/<!DOCTYPE/i.test(text)) throw new Error("doctype");
  const parser = new XMLParser({
    processEntities: { enabled: true, maxTotalExpansions: Infinity, maxExpandedLength: Infinity },
    htmlEntities: false,
    parseTagValue: false,
    parseAttributeValue: false,
    trimValues: false,
    ignoreAttributes: false,
    attributeNamePrefix: "@_",
    removeNSPrefix: true,
    isArray: (name) => ARRAY_TAGS.has(name),
  });
  return node(parser.parse(text));
}

/**
 * Descompacta só as partes pedidas. O tamanho declarado é somado ANTES de inflar, e o `fflate`
 * infla num buffer desse tamanho: um arquivo que mente sai cortado, nunca maior.
 */
function unzipParts(
  bytes: Uint8Array,
  wanted: (name: string) => boolean,
  budget: { left: number },
): Record<string, Uint8Array> {
  return unzipSync(bytes, {
    filter: (file) => {
      if (!wanted(file.name)) return false;
      budget.left -= Math.max(file.originalSize, file.size);
      if (budget.left < 0) throw new TooLarge();
      return true;
    },
  });
}

/** Conta antes de montar qualquer árvore, e para no primeiro excesso. */
function spendMarkup(part: Uint8Array, left: number[]): void {
  MARKS.forEach((mark, kind) => {
    let remaining = left[kind] ?? 0;
    for (let at = part.indexOf(mark); at >= 0; at = part.indexOf(mark, at + 1)) {
      remaining -= 1;
      if (remaining < 0) throw new TooLarge();
    }
    left[kind] = remaining;
  });
}

/** "C7" → coluna 2 (base zero); sem referência, a próxima. */
function columnIndex(reference: unknown, next: number): number {
  const letters = typeof reference === "string" ? /^[A-Z]+/.exec(reference)?.[0] : undefined;
  if (!letters) return next;
  let index = 0;
  for (const letter of letters) index = index * 26 + (letter.charCodeAt(0) - 64);
  return index - 1;
}

function cellText(cell: Node, shared: readonly string[]): string {
  const type = cell["@_t"];
  if (type === "inlineStr") return richText(node(cell.is));
  const value = textOf(cell.v ?? "");
  return type === "s" ? (shared[Number(value)] ?? "") : value;
}

const isNumeric = (cell: Node) => cell["@_t"] === undefined || cell["@_t"] === "n";

function buildGrid(sheet: Node, shared: readonly string[], maxText: number): SheetGrid {
  // Um texto compartilhado repetido em milhares de células vira gigabytes ao gravar a grade.
  let textLeft = maxText;
  const grid: string[][] = [];
  const numericColumns: Set<number>[] = [];
  let nextRow = 0;
  for (const row of list(node(node(sheet.worksheet).sheetData).row)) {
    const reference = Number(row["@_r"]);
    const rowIndex = Number.isInteger(reference) && reference > 0 ? reference - 1 : nextRow;
    nextRow = rowIndex + 1;
    const cells: string[] = [];
    const numeric = new Set<number>();
    let nextColumn = 0;
    for (const cell of list(row.c)) {
      const column = columnIndex(cell["@_r"], nextColumn);
      nextColumn = column + 1;
      const text = cellText(cell, shared);
      // Célula só com formatação não cria linha nem coluna.
      if (text === "" || column >= MAX_SHEET_COLUMNS) continue;
      textLeft -= text.length;
      if (textLeft < 0) throw new TooLarge();
      while (cells.length < column) cells.push("");
      cells[column] = text;
      if (isNumeric(cell)) numeric.add(column);
    }
    if (cells.length === 0) continue;
    if (rowIndex >= MAX_SHEET_ROWS) throw new TooLarge();
    while (grid.length < rowIndex) {
      grid.push([]);
      numericColumns.push(new Set());
    }
    grid[rowIndex] = cells;
    numericColumns[rowIndex] = numeric;
  }
  return { rows: grid, numericColumns };
}

/**
 * Primeira aba de um XLSX como grade de texto (RF35). Número e data seriais saem como o texto da
 * célula: a conversão para centavos e data é do core, sem ponto flutuante (RNF13).
 */
export function readXlsx(
  bytes: Uint8Array,
  options: { readonly maxUncompressedBytes: number },
): Result<SheetGrid, ReadXlsxError> {
  try {
    const budget = { left: options.maxUncompressedBytes };
    const markup = MARKS.map(() => MAX_XML_MARKUP);
    const isIndex = (name: string) =>
      name === "xl/workbook.xml" ||
      name === "xl/_rels/workbook.xml.rels" ||
      name === "xl/sharedStrings.xml";
    const parts = unzipParts(bytes, isIndex, budget);
    const workbook = parts["xl/workbook.xml"];
    const rels = parts["xl/_rels/workbook.xml.rels"];
    if (!workbook || !rels) return err({ code: "xlsx_invalid" });

    spendMarkup(workbook, markup);
    spendMarkup(rels, markup);
    const book = node(parsePart(workbook).workbook);
    // Datas contadas de 1904 sairiam 4 anos adiantadas sem erro nenhum: o arquivo é recusado.
    if (["1", "true"].includes(String(node(book.workbookPr)["@_date1904"]))) {
      return err({ code: "xlsx_invalid" });
    }
    const first = list(node(book.sheets).sheet)[0];
    const target = list(node(parsePart(rels).Relationships).Relationship).find(
      (relation) => relation["@_Id"] === first?.["@_id"],
    )?.["@_Target"];
    if (typeof target !== "string") return err({ code: "xlsx_invalid" });
    const sheetPath = target.startsWith("/") ? target.slice(1) : `xl/${target}`;

    const sheet = unzipParts(bytes, (name) => name === sheetPath, budget)[sheetPath];
    if (!sheet) return err({ code: "xlsx_invalid" });
    const strings = parts["xl/sharedStrings.xml"];
    spendMarkup(sheet, markup);
    if (strings) spendMarkup(strings, markup);
    const shared = strings ? list(node(parsePart(strings).sst).si).map(richText) : [];
    return ok(buildGrid(parsePart(sheet), shared, options.maxUncompressedBytes));
  } catch (error) {
    return err({ code: error instanceof TooLarge ? "xlsx_too_large" : "xlsx_invalid" });
  }
}
