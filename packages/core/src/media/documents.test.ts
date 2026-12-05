import { describe, expect, it } from "vitest";
import { classifyDocument, DOCUMENT_MAX_BYTES } from "./documents";

describe("classifyDocument (RF31.CA04, RF35)", () => {
  it("a extensão manda", () => {
    expect(classifyDocument({ fileName: "nota.XML", mimeType: null })).toBe("nfe_xml");
    expect(classifyDocument({ fileName: "a.xlsx", mimeType: "text/csv" })).toBe("spreadsheet");
    expect(classifyDocument({ fileName: "a.csv", mimeType: null })).toBe("spreadsheet");
    expect(classifyDocument({ fileName: "extrato.ofx", mimeType: null })).toBe("ofx");
    expect(classifyDocument({ fileName: "danfe.pdf", mimeType: null })).toBe("pdf");
  });

  it("sem extensão conhecida, o mime decide", () => {
    expect(classifyDocument({ fileName: null, mimeType: "text/csv" })).toBe("spreadsheet");
    expect(classifyDocument({ fileName: "arquivo", mimeType: "application/xml" })).toBe("nfe_xml");
    expect(classifyDocument({ fileName: null, mimeType: "text/xml" })).toBe("nfe_xml");
    expect(classifyDocument({ fileName: null, mimeType: "application/x-ofx" })).toBe("ofx");
    expect(classifyDocument({ fileName: null, mimeType: "application/pdf" })).toBe("pdf");
    expect(
      classifyDocument({
        fileName: null,
        mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      }),
    ).toBe("spreadsheet");
  });

  it("o resto é other (nunca é baixado)", () => {
    expect(classifyDocument({ fileName: "virus.exe", mimeType: "application/xml" })).toBe("other");
    expect(classifyDocument({ fileName: null, mimeType: null })).toBe("other");
  });

  it("limite de 10 MB", () => {
    expect(DOCUMENT_MAX_BYTES).toBe(10 * 1024 * 1024);
  });
});
