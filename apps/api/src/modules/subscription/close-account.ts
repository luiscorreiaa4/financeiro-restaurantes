import type { JobQueue } from "@app/core";
import {
  type ClosureOutcome,
  cancellationGeneration,
  closeAccount,
  type Database,
  withTenant,
} from "@app/db";
import { DrizzleQueryError } from "drizzle-orm";
import type { JobLogger } from "../../infra/logger";
import { SUBSCRIPTION_PURGE_QUEUE } from "./queues";

export type ClosureResult = ClosureOutcome;

export interface CloseAccountDeps {
  /** Só o fechamento usa: elimina histórico e marca `closed`, o que o papel `app` não pode. */
  adminDb: Database;
  appDb: Database;
  queue: JobQueue;
  clock: { now(): Date };
  logger: JobLogger;
  staffEmails: ReadonlySet<string>;
}

/** Encerramento irreversível (RF37.R6). As condições e o SQL moram em `closeAccount` (`@app/db`). */
export function createCloseAccount(deps: CloseAccountDeps) {
  const { adminDb, logger } = deps;

  async function closeIfEligible(
    tenantId: string,
    generation: string,
    now: Date,
  ): Promise<ClosureResult> {
    const { staffEmails } = deps;
    const input = { tenantId, generation, now, staffEmails };
    const result = await closeAccount(adminDb, input).catch((error: unknown) => {
      // O Drizzle põe o SQL e os parâmetros (ids e e-mails da equipe) na mensagem.
      const cause = error instanceof DrizzleQueryError ? error.cause : error;
      const sqlState = (cause as { code?: unknown } | undefined)?.code;
      logger.warn({ code: "closure_failed", tenantId, sqlState }, "encerramento desfeito");
      throw new Error("closure_failed");
    });
    if (result.status === "suspended")
      logger.error(
        { code: "closure_suspended", reason: result.reason, tenantId },
        "Encerramento suspenso: falta uma condição da entrega ou da cobrança",
      );
    if (result.status === "closed") {
      logger.info({ code: "account_closed", tenantId, generation }, "conta encerrada");
      // Depois do commit. Se a fila falhar, a varredura diária retoma pelo manifesto.
      await deps.queue
        .enqueue(
          SUBSCRIPTION_PURGE_QUEUE,
          { tenantId, generation },
          { singletonKey: `${tenantId}:${generation}` },
        )
        .catch(() => {
          logger.warn({ code: "purge_enqueue_failed", tenantId }, "limpeza fica para a varredura");
        });
    }
    return result;
  }

  return {
    closeIfEligible,

    /** Passo diário da conta, depois da cobrança e da entrega. */
    async closeDue(tenantId: string): Promise<void> {
      const generation = await withTenant(deps.appDb, tenantId, (tx) =>
        cancellationGeneration(tx, tenantId),
      );
      if (generation === null) return;
      const result = await closeIfEligible(tenantId, generation, deps.clock.now());
      // Há arquivo em trânsito: a política da fila repete em instantes, sem segurar a conta.
      if (result.status === "waiting" && result.reason === "operations")
        throw new Error("closure_operations_in_progress");
    },
  };
}
