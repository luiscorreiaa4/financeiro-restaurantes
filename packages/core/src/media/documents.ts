/** Tamanho máximo de um documento (RF35, campo Arquivo; RF31.Obs3). */
export const DOCUMENT_MAX_BYTES = 10 * 1024 * 1024;

export type DocumentKind = "nfe_xml" | "spreadsheet" | "ofx" | "pdf" | "other";

const BY_EXTENSION: Readonly<Record<string, DocumentKind>> = {
  xml: "nfe_xml",
  xlsx: "spreadsheet",
  csv: "spreadsheet",
  ofx: "ofx",
  pdf: "pdf",
};

const BY_MIME: Readonly<Record<string, DocumentKind>> = {
  "application/xml": "nfe_xml",
  "text/xml": "nfe_xml",
  "text/csv": "spreadsheet",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "spreadsheet",
  "application/x-ofx": "ofx",
  "application/pdf": "pdf",
};

/**
 * Que tipo de documento é, pela extensão e, sem extensão conhecida, pelo mime. `other` nunca é
 * baixado nem aberto (RF31.CA04). Extensão desconhecida não cai no mime: "virus.exe" é `other`
 * mesmo com mime de XML.
 */
export function classifyDocument(input: {
  readonly fileName: string | null;
  readonly mimeType: string | null;
}): DocumentKind {
  const name = input.fileName?.trim() ?? "";
  const dot = name.lastIndexOf(".");
  if (dot >= 0 && dot < name.length - 1) {
    return BY_EXTENSION[name.slice(dot + 1).toLowerCase()] ?? "other";
  }
  const mime = input.mimeType?.split(";")[0]?.trim().toLowerCase() ?? "";
  return BY_MIME[mime] ?? "other";
}
