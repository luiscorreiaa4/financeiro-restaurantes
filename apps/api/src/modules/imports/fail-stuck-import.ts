import type { ImportRepo } from "@app/core";
import type { JobLogger } from "../../infra/logger";
import type { ImportPhase } from "./job-failure";
import { type ImportJobOutcome, importJobSchema } from "./queues";

/**
 * Consumidor das DLQs de importação: o job esgotou as tentativas sem passar pelo caso de uso (por
 * exemplo, expirou com o worker morto). Lote ainda na fase da fila vira `failed`. Idempotente.
 */
export function createFailStuckImport(deps: {
  imports: Pick<ImportRepo, "markFailed">;
  from: ImportPhase;
  logger: JobLogger;
}): (payload: unknown) => Promise<ImportJobOutcome> {
  return async (payload) => {
    const parsed = importJobSchema.safeParse(payload);
    if (!parsed.success) {
      deps.logger.error(
        { issues: parsed.error.issues.length },
        "job na DLQ de importação inválido",
      );
      return "skipped";
    }
    const { tenantId, importId } = parsed.data;
    if (!(await deps.imports.markFailed(tenantId, importId, "job_failed", deps.from))) {
      return "skipped";
    }
    deps.logger.warn({ importId, errorCode: "job_failed" }, "importação presa falhou na DLQ");
    return "done";
  };
}
