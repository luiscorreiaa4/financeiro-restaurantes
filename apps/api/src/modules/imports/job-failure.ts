import type { ImportRecord, ImportRepo } from "@app/core";
import type { JobLogger } from "../../infra/logger";
import { describeError } from "../inbound/process-inbound";
import type { ImportErrorCode, ImportJobAttempt } from "./queues";

export type ImportPhase = "analyzing" | "importing";

/** Falha definitiva do lote: só o código curto, e só se ele ainda está na mesma fase e versão. */
export async function failImport(
  deps: { imports: Pick<ImportRepo, "markFailed">; logger: JobLogger },
  record: ImportRecord,
  from: ImportPhase,
  code: ImportErrorCode,
): Promise<"done" | "skipped"> {
  const marked = await deps.imports.markFailed(
    record.tenantId,
    record.id,
    code,
    from,
    record.version,
  );
  if (!marked) return "skipped";
  deps.logger.warn({ importId: record.id, errorCode: code }, "importação falhou");
  return "done";
}

/**
 * Erro inesperado: na última tentativa o lote vira `failed`. Loga só o nome e o código do erro,
 * nunca a mensagem (o Drizzle põe nela descrições e valores).
 */
export async function handleImportError(
  deps: { imports: Pick<ImportRepo, "markFailed">; logger: JobLogger },
  record: ImportRecord,
  from: ImportPhase,
  error: unknown,
  attempt: ImportJobAttempt | undefined,
): Promise<void> {
  const lastAttempt = attempt !== undefined && attempt.retryCount >= attempt.retryLimit;
  if (lastAttempt) await failImport(deps, record, from, "job_failed");
  deps.logger.warn(
    { importId: record.id, error: describeError(error), lastAttempt },
    lastAttempt ? "importação falhou após todas as tentativas" : "erro na importação, vai retentar",
  );
}
