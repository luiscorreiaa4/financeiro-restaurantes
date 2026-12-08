import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import writeXlsxFile from "write-excel-file/node";
import { readXlsx } from "./read-xlsx";

const LIMIT = { maxUncompressedBytes: 40 * 1024 * 1024 };

/** Monta um XLSX mínimo à mão, para os casos que a biblioteca de escrita não produz. */
function rawXlsx(sheetData: string, extra: Record<string, string> = {}): Uint8Array {
  const files: Record<string, string> = {
    "xl/workbook.xml":
      '<workbook xmlns:r="urn:r"><sheets><sheet name="A" sheetId="1" r:id="rId9"/><sheet name="B" sheetId="2" r:id="rId8"/></sheets></workbook>',
    "xl/_rels/workbook.xml.rels":
      '<Relationships><Relationship Id="rId8" Target="worksheets/sheet1.xml"/><Relationship Id="rId9" Target="/xl/worksheets/sheet2.xml"/></Relationships>',
    "xl/worksheets/sheet1.xml": "<worksheet><sheetData/></worksheet>",
    "xl/worksheets/sheet2.xml": `<worksheet><sheetData>${sheetData}</sheetData></worksheet>`,
    ...extra,
  };
  return zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, strToU8(v)])));
}

describe("readXlsx", () => {
  it("devolve a grade de um arquivo gerado por planilha, com número e data como texto da célula", async () => {
    const buffer = await writeXlsxFile([
      [{ value: "data" }, { value: "descrição" }, { value: "valor" }],
      [{ value: "01/11/2026" }, { value: "Açougue & Cia" }, { value: 12.5, type: Number }],
    ]).toBuffer();
    const result = readXlsx(new Uint8Array(buffer), LIMIT);
    expect(result).toEqual({
      ok: true,
      value: {
        rows: [
          ["data", "descrição", "valor"],
          ["01/11/2026", "Açougue & Cia", "12.5"],
        ],
        numericColumns: [new Set(), new Set([2])],
      },
    });
  });

  it("lê a primeira aba pelo workbook, posiciona pela referência e preenche os buracos", () => {
    const bytes = rawXlsx(
      '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="inlineStr"><is><t xml:space="preserve"> x </t></is></c></row>' +
        '<row r="3"><c r="B3"><v>45291</v></c></row><row r="4"><c r="A4" s="1"/></row>',
      {
        "xl/sharedStrings.xml": "<sst><si><r><t>da</t></r><r><t>ta</t></r></si></sst>",
      },
    );
    expect(readXlsx(bytes, LIMIT)).toEqual({
      ok: true,
      value: {
        rows: [["data", "", " x "], [], ["", "45291"]],
        numericColumns: [new Set(), new Set(), new Set([1])],
      },
    });
  });

  it("aceita milhares de entidades predefinidas", () => {
    const rows = Array.from(
      { length: 3000 },
      (_, i) => `<row r="${i + 1}"><c r="A${i + 1}" t="str"><v>a &amp; b</v></c></row>`,
    ).join("");
    const result = readXlsx(rawXlsx(rows), LIMIT);
    expect(result.ok && result.value.rows.length).toBe(3000);
    expect(result.ok && result.value.rows[2999]).toEqual(["a & b"]);
  });

  it("recusa antes de inflar o arquivo que descompacta acima do limite", () => {
    const bytes = rawXlsx(`<row r="1"><c r="A1"><v>${"1".repeat(5000)}</v></c></row>`);
    expect(bytes.length).toBeLessThan(1000);
    expect(readXlsx(bytes, { maxUncompressedBytes: 2000 })).toEqual({
      ok: false,
      error: { code: "xlsx_too_large" },
    });
  });

  it("recusa linha em posição absurda em vez de alocar a grade", () => {
    const bytes = rawXlsx('<row r="1048576"><c r="A1048576"><v>1</v></c></row>');
    expect(readXlsx(bytes, LIMIT)).toEqual({ ok: false, error: { code: "xlsx_too_large" } });
  });

  it("recusa o sistema de datas de 1904, que deslocaria todas as datas em silêncio", () => {
    const bytes = rawXlsx("", {
      "xl/workbook.xml":
        '<workbook xmlns:r="urn:r"><workbookPr date1904="1"/><sheets><sheet name="A" sheetId="1" r:id="rId9"/></sheets></workbook>',
    });
    expect(readXlsx(bytes, LIMIT)).toEqual({ ok: false, error: { code: "xlsx_invalid" } });
  });

  it("recusa o que não é XLSX e XML com DOCTYPE", () => {
    const invalid = { ok: false, error: { code: "xlsx_invalid" } };
    expect(readXlsx(strToU8("data;valor"), LIMIT)).toEqual(invalid);
    expect(readXlsx(zipSync({ "a.txt": strToU8("x") }), LIMIT)).toEqual(invalid);
    const doctype = rawXlsx("", {
      "xl/worksheets/sheet2.xml": '<!DOCTYPE x [<!ENTITY a "b">]><worksheet/>',
    });
    expect(readXlsx(doctype, LIMIT)).toEqual(invalid);
  });
});

/** Linhas com `cells` células vazias cada: minúsculo comprimido, enorme como árvore XML. */
const padded = (rows: number, cells: number) =>
  rawXlsx(
    Array.from({ length: rows }, (_, i) => `<row r="${i + 1}">${"<c/>".repeat(cells)}</row>`).join(
      "",
    ),
  );

function timed<T>(label: string, run: () => T): { result: T; ms: number } {
  const startedAt = performance.now();
  const result = run();
  const ms = Math.round(performance.now() - startedAt);
  console.log(`${label}: ${ms} ms`);
  return { result, ms };
}

describe("readXlsx contra arquivo que explode ao ser lido", () => {
  const TOO_LARGE = { ok: false, error: { code: "xlsx_too_large" } };

  for (const [rows, cells] of [
    [5001, 1900],
    [99_000, 26],
  ] as const) {
    it(`recusa depressa ${rows} linhas com ${cells} células vazias`, { timeout: 120_000 }, () => {
      const bytes = padded(rows, cells);
      expect(bytes.length).toBeLessThan(500_000);
      const { result, ms } = timed(`${rows}x${cells} (${bytes.length} bytes)`, () =>
        readXlsx(bytes, LIMIT),
      );
      expect(result).toEqual(TOO_LARGE);
      expect(ms).toBeLessThan(5000);
    });
  }

  for (const [what, sheet] of [
    [
      "atributos",
      `<row><c ${Array.from({ length: 1_100_000 }, (_, i) => `a${i}=""`).join(" ")}/></row>`,
    ],
    ["entidades", `<row><c t="str"><v>${"&amp;".repeat(1_100_000)}</v></c></row>`],
  ] as const) {
    it(`recusa depressa milhões de ${what} com poucos elementos`, { timeout: 120_000 }, () => {
      const bytes = rawXlsx(sheet);
      const { result, ms } = timed(`${what} (${bytes.length} bytes)`, () => readXlsx(bytes, LIMIT));
      expect(result).toEqual(TOO_LARGE);
      expect(ms).toBeLessThan(5000);
    });
  }

  it("recusa o texto compartilhado repetido em milhares de células", () => {
    const rows = Array.from(
      { length: 5000 },
      (_, i) => `<row r="${i + 1}"><c r="A${i + 1}" t="s"><v>0</v></c></row>`,
    ).join("");
    const bytes = rawXlsx(rows, {
      "xl/sharedStrings.xml": `<sst><si><t>${"x".repeat(10_000)}</t></si></sst>`,
    });
    expect(readXlsx(bytes, { maxUncompressedBytes: 20 * 1024 * 1024 })).toEqual(TOO_LARGE);
  });

  it("aceita uma planilha legítima de 5.000 linhas e 25 colunas", {
    timeout: 120_000,
  }, async () => {
    const data = Array.from({ length: 5000 }, (_, r) =>
      Array.from({ length: 25 }, (_, c) =>
        c % 2 === 0
          ? { value: r * 25 + c, type: Number }
          : { value: `Item ${r} coluna ${c}`, type: String },
      ),
    );
    const bytes = new Uint8Array(await writeXlsxFile(data).toBuffer());
    const { result } = timed(`5000x25 (${bytes.length} bytes)`, () =>
      readXlsx(bytes, { maxUncompressedBytes: 20 * 1024 * 1024 }),
    );
    expect(result.ok && result.value.rows.length).toBe(5000);
    expect(result.ok && result.value.rows[4999]).toHaveLength(25);
  });
});
