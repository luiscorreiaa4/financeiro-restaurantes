import { strFromU8, unzipSync } from "fflate";

// Leitor mínimo de XLSX só para os testes: devolve as abas por nome, com cada linha como lista de
// textos (célula vazia ou ausente vira ""). Número sai como foi gravado (reais, ponto decimal).
// O leitor de produção (`readXlsx`) lê só a primeira aba.

const unescapeXml = (text: string) =>
  text
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");

function attr(tag: string, name: string): string | undefined {
  return new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];
}

function columnIndex(reference: string): number {
  const letters = /^[A-Z]+/.exec(reference)?.[0] ?? "A";
  return [...letters].reduce((total, letter) => total * 26 + letter.charCodeAt(0) - 64, 0) - 1;
}

export function sheetNames(bytes: Uint8Array): string[] {
  const workbook = strFromU8(unzipSync(bytes)["xl/workbook.xml"] as Uint8Array);
  return [...workbook.matchAll(/<sheet\b[^>]*>/g)].map((m) =>
    unescapeXml(attr(m[0], "name") ?? ""),
  );
}

export function readSheets(bytes: Uint8Array): Record<string, string[][]> {
  const files = unzipSync(bytes);
  const text = (name: string) => strFromU8(files[name] as Uint8Array);
  const sharedXml = files["xl/sharedStrings.xml"] ? text("xl/sharedStrings.xml") : "";
  const shared = [...sharedXml.matchAll(/<si>([\s\S]*?)<\/si>/g)].map((si) =>
    unescapeXml([...(si[1] ?? "").matchAll(/<t[^>]*>([^<]*)<\/t>/g)].map((t) => t[1]).join("")),
  );
  const rels = new Map(
    [...text("xl/_rels/workbook.xml.rels").matchAll(/<Relationship\b[^>]*>/g)].map((m) => [
      attr(m[0], "Id"),
      attr(m[0], "Target") ?? "",
    ]),
  );
  const result: Record<string, string[][]> = {};
  for (const sheetTag of text("xl/workbook.xml").matchAll(/<sheet\b[^>]*>/g)) {
    const name = unescapeXml(attr(sheetTag[0], "name") ?? "");
    const target = rels.get(attr(sheetTag[0], "r:id") ?? attr(sheetTag[0], "id")) ?? "";
    const path = target.startsWith("/") ? target.slice(1) : `xl/${target}`;
    const rows: string[][] = [];
    for (const row of text(path).matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      const cells: string[] = [];
      for (const cell of (row[1] ?? "").matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const value = /<v>([^<]*)<\/v>/.exec(cell[2] ?? "")?.[1];
        const inline = /<t[^>]*>([^<]*)<\/t>/.exec(cell[2] ?? "")?.[1];
        const index = columnIndex(attr(` ${cell[1]}`, "r") ?? "A1");
        let content = "";
        if (attr(` ${cell[1]}`, "t") === "s" && value !== undefined) {
          content = shared[Number(value)] ?? "";
        } else if (inline !== undefined) {
          content = unescapeXml(inline);
        } else if (value !== undefined) {
          content = value;
        }
        cells[index] = content;
      }
      rows.push(Array.from(cells, (c) => c ?? ""));
    }
    result[name] = rows;
  }
  return result;
}
