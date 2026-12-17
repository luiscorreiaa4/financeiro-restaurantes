import type { JobQueue } from "@app/core";
import type { createMessageReprocessAdmin } from "@app/db";
import { PROCESS_INBOUND_QUEUE, type ProcessInboundJob } from "../inbound/ingest-webhook";

export type ReprocessOutcome = "requeued" | "not_found" | "not_failed" | "has_entries" | "busy";

/**
 * A fila não aceitou o job. `reverted`: a mensagem voltou a `failed` (`true`), já não estava
 * `received` (`false`) ou a volta falhou também (`"error"`, a mensagem pode ficar `received`
 * sem job).
 */
export class ReprocessEnqueueError extends Error {
  constructor(readonly reverted: boolean | "error") {
    super("falha ao reenfileirar a mensagem");
    this.name = "ReprocessEnqueueError";
  }
}

/**
 * Reprocessar mensagem com falha (RF38, C13): troca `failed` por `received` (UPDATE condicional,
 * com a trilha) e só então enfileira o mesmo job do webhook, na mesma fila e com a mesma chave
 * (`singletonKey = wa_message_id`). Quem não mudou a linha não enfileira. O enfileiramento fica
 * fora das transações do banco; se falhar, a mensagem volta a `failed` e o erro sobe
 * (`ReprocessEnqueueError`), para a mensagem nunca ficar `received` sem job.
 *
 * `jobId` nulo: a chave já tem job `created`, `retry` ou `active` (inclusive o que está terminando
 * em falha na última tentativa), que talvez nunca processe esta mensagem. Reverte para `failed` e
 * responde `busy` (tente de novo em instantes); se a reversão não pegou, o job pendente já
 * reivindicou a mensagem (`processing`) e o desfecho é `requeued`.
 */
export function createReprocessMessage(deps: {
  admin: Pick<ReturnType<typeof createMessageReprocessAdmin>, "requeueFailed" | "revertRequeue">;
  queue: JobQueue;
}) {
  const revert = async (messageId: string, previousError: string | null) => {
    try {
      return await deps.admin.revertRequeue(messageId, previousError);
    } catch {
      return "error" as const;
    }
  };
  return async (messageId: string, actorUserId: string): Promise<ReprocessOutcome> => {
    const result = await deps.admin.requeueFailed(messageId, actorUserId);
    if (result.kind !== "requeued") return result.kind;
    const job: ProcessInboundJob = { inboundMessageId: messageId, waMessageId: result.waMessageId };
    let jobId: string | null;
    try {
      ({ jobId } = await deps.queue.enqueue(PROCESS_INBOUND_QUEUE, job, {
        singletonKey: result.waMessageId,
      }));
    } catch {
      throw new ReprocessEnqueueError(await revert(messageId, result.previousError));
    }
    if (jobId !== null) return "requeued";
    const reverted = await revert(messageId, result.previousError);
    if (reverted === "error") throw new ReprocessEnqueueError("error");
    return reverted ? "busy" : "requeued";
  };
}
