import { IMPORT_FILE_NAME_MAX } from "@app/core/contracts";

const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

/**
 * Nome e tipo da planilha que chega pelo WhatsApp (E14b). O nome vem de quem enviou: fica só o
 * último trecho, sem caractere de controle, no mesmo limite do upload do painel, e nunca compõe
 * caminho de arquivo.
 */
export function whatsappSpreadsheet(media: {
  readonly fileName: string | null;
  readonly mimeType: string | null;
}): { fileName: string; contentType: string } {
  const name = (media.fileName?.split(/[\\/]/).pop() ?? "").replace(/\p{Cc}/gu, "").trim();
  const dot = name.lastIndexOf(".");
  const extension = dot < 0 ? "" : name.slice(dot).toLowerCase();
  const mime = media.mimeType?.split(";")[0]?.trim().toLowerCase();
  const isXlsx = extension === ".xlsx" || (extension === "" && mime === XLSX_MIME);
  const contentType = isXlsx ? XLSX_MIME : "text/csv";

  if (name === "" || name === "." || name === "..") {
    return { fileName: isXlsx ? "planilha.xlsx" : "planilha.csv", contentType };
  }
  if (name.length <= IMPORT_FILE_NAME_MAX) return { fileName: name, contentType };
  const suffix =
    extension.length < IMPORT_FILE_NAME_MAX ? name.slice(name.length - extension.length) : "";
  return { fileName: name.slice(0, IMPORT_FILE_NAME_MAX - suffix.length) + suffix, contentType };
}
