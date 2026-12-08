const SEPARATORS = [";", "\t", ","] as const;
/** Linhas (as vazias contam) e colunas por linha: o resto do arquivo nem é lido. */
const MAX_CSV_LINES = 100_000;
const MAX_CSV_COLUMNS = 256;

/** O separador que mais aparece, fora de aspas, na primeira linha não vazia. */
function detectSeparator(text: string): string {
  const counts = new Map<string, number>(SEPARATORS.map((separator) => [separator, 0]));
  let quoted = false;
  let hasContent = false;
  for (const char of text) {
    if (char === '"') quoted = !quoted;
    if (!quoted && char === "\n") {
      if (hasContent) break;
      continue;
    }
    if (char !== "\r") hasContent = true;
    const count = counts.get(char);
    if (!quoted && count !== undefined) counts.set(char, count + 1);
  }
  let best: string = SEPARATORS[0];
  for (const separator of SEPARATORS) {
    if ((counts.get(separator) ?? 0) > (counts.get(best) ?? 0)) best = separator;
  }
  return best;
}

/**
 * CSV com aspas no padrão RFC 4180 e separador `;`, tabulação ou `,` (RF35). Linhas vazias no meio
 * são mantidas, para a posição da linha continuar igual à do arquivo. `null`: o arquivo passa dos
 * tetos de linhas ou de colunas.
 */
export function parseCsv(text: string): string[][] | null {
  const separator = detectSeparator(text);
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  let pending = false;

  for (let index = 0; index < text.length; index++) {
    const char = text[index] as string;
    pending = true;
    if (quoted) {
      if (char !== '"') cell += char;
      else if (text[index + 1] === '"') {
        cell += '"';
        index++;
      } else quoted = false;
    } else if (char === '"' && cell === "") {
      quoted = true;
    } else if (char === separator) {
      row.push(cell);
      // O separador abre mais uma célula além das já guardadas.
      if (row.length >= MAX_CSV_COLUMNS) return null;
      cell = "";
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[index + 1] === "\n") index++;
      if (rows.length === MAX_CSV_LINES) return null;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      pending = false;
    } else {
      cell += char;
    }
  }
  if (pending) {
    if (rows.length === MAX_CSV_LINES) return null;
    row.push(cell);
    rows.push(row);
  }
  return rows;
}
