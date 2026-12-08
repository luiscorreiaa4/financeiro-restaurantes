import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { readGrid } from "./read-grid";

describe("readGrid: tetos", () => {
  it("CSV com linhas demais vira too_many_rows", () => {
    expect(readGrid(strToU8("\n".repeat(200_000)), "a.csv")).toEqual({
      errorCode: "too_many_rows",
    });
  });

  it("XLSX que descompacta acima de duas vezes o limite do documento é recusado", () => {
    const bytes = zipSync({
      "xl/workbook.xml": strToU8(
        '<workbook xmlns:r="r"><sheets><sheet name="a" r:id="rId1"/></sheets></workbook>',
      ),
      "xl/_rels/workbook.xml.rels": strToU8(
        '<Relationships><Relationship Id="rId1" Target="s.xml"/></Relationships>',
      ),
      "xl/s.xml": strToU8(
        `<worksheet><sheetData/><!--${"a".repeat(25 * 1024 * 1024)}--></worksheet>`,
      ),
    });
    expect(readGrid(bytes, "a.xlsx")).toEqual({ errorCode: "xlsx_too_large" });
  });
});
