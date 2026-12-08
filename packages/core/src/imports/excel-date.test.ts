import { describe, expect, it } from "vitest";
import { excelSerialToDate } from "./excel-date";

describe("excelSerialToDate (sistema 1900 do Excel)", () => {
  it("converte o serial em data de negócio", () => {
    expect(excelSerialToDate("45291")).toBe("2023-12-31");
    expect(excelSerialToDate("1")).toBe("1900-01-01");
  });

  it("pula o 29/02/1900 que o Excel inventa (dia 60)", () => {
    expect(excelSerialToDate("59")).toBe("1900-02-28");
    expect(excelSerialToDate("60")).toBeNull();
    expect(excelSerialToDate("61")).toBe("1900-03-01");
  });

  it("ignora a hora (fração do dia)", () => {
    expect(excelSerialToDate("45291.999988")).toBe("2023-12-31");
  });

  it("recusa o que não é serial", () => {
    for (const text of ["0", "-1", "abc", "", "1e5", "20261101", "45291,5"]) {
      expect(excelSerialToDate(text)).toBeNull();
    }
  });
});
