import { IMPORT_FILE_NAME_MAX } from "@app/core/contracts";

const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const OFX_MIME = "application/x-ofx";

/**
 * Tipo do lote, nome e tipo do arquivo de importação que chega pelo WhatsApp (E14b, E14c). O nome
 * vem de quem enviou: fica só o último trecho, sem caractere de controle, no mesmo limite do upload
 * do painel, e nunca compõe caminho de arquivo.
 */
export function whatsappImportFile(media: {
  readonly fileName: string | null;
  readonly mimeType: string | null;
}): {
  kind: "spreadsheet_entries" | "bank_statement";
  fileName: string;
  contentType: string;
} {
  const name = (media.fileName?.split(/[\\/]/).pop() ?? "").replace(/\p{Cc}/gu, "").trim();
  const dot = name.lastIndexOf(".");
  const extension = dot < 0 ? "" : name.slice(dot).toLowerCase();
  const mime = media.mimeType?.split(";")[0]?.trim().toLowerCase();
  const is = (suffix: string, type: string) =>
    extension === suffix || (extension === "" && mime === type);
  const format = is(".ofx", OFX_MIME)
    ? ({ kind: "bank_statement", fallback: "extrato.ofx", contentType: OFX_MIME } as const)
    : is(".xlsx", XLSX_MIME)
      ? ({
          kind: "spreadsheet_entries",
          fallback: "planilha.xlsx",
          contentType: XLSX_MIME,
        } as const)
      : ({
          kind: "spreadsheet_entries",
          fallback: "planilha.csv",
          contentType: "text/csv",
        } as const);
  const { kind, fallback, contentType } = format;

  if (name === "" || name === "." || name === "..") {
    return { kind, fileName: fallback, contentType };
  }
  if (name.length <= IMPORT_FILE_NAME_MAX) return { kind, fileName: name, contentType };
  const suffix =
    extension.length < IMPORT_FILE_NAME_MAX ? name.slice(name.length - extension.length) : "";
  const fileName = name.slice(0, IMPORT_FILE_NAME_MAX - suffix.length) + suffix;
  return { kind, fileName, contentType };
}
