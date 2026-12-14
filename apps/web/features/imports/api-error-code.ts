import { ApiError } from "@/lib/api/client";
import { uploadErrorText } from "./import-texts";

/**
 * Código `{ code }` do corpo do erro da API; `network` se ela não respondeu (status 0); sem código
 * (corpo estranho, erro que não é da API) vira `unknown`.
 */
export function apiErrorCode(e: unknown): string {
  if (!(e instanceof ApiError)) return "unknown";
  if (e.status === 0) return "network";
  if (typeof e.body !== "object" || e.body === null) return "unknown";
  const code = (e.body as { code?: unknown }).code;
  return typeof code === "string" ? code : "unknown";
}

/** Texto para a pessoa de um erro de ação da tela: o do código, ou o genérico. */
export function actionErrorText(e: unknown): string {
  return uploadErrorText(apiErrorCode(e));
}
