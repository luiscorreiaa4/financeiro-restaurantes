import type { JobQueue } from "@app/core";
import { z } from "zod";
import type { JobLogger } from "../../infra/logger";

export const SUBSCRIPTION_QUEUE = "subscription-reconcile";
export const SUBSCRIPTION_RETRY_LIMIT = 5;
/** Geração, entrega e remoção das cópias do pacote integral (RF37.R6). */
export const SUBSCRIPTION_EXPORT_QUEUE = "subscription-export";
/** Remoção física dos arquivos de conta encerrada (RF37.R6). */
export const SUBSCRIPTION_PURGE_QUEUE = "subscription-purge";

export class BillingEffectExhausted extends Error {
  constructor() {
    super("billing_effect_exhausted");
    this.name = "BillingEffectExhausted";
  }
}
export const subscriptionJobSchema = z.union([
  z.strictObject({ sweep: z.literal(true) }),
  z.strictObject({ tenantId: z.uuid() }),
]);

/** Só ids e a chave opaca do arquivo. Com `fileKey`, o job remove a cópia vencida. */
export const packageJobSchema = z.strictObject({
  tenantId: z.uuid(),
  packageId: z.uuid(),
  fileKey: z.string().max(200).optional(),
});

/** O manifesto do encerramento: só ids. */
export const purgeJobSchema = z.strictObject({ tenantId: z.uuid(), generation: z.uuid() });

/**
 * Leva ao worker o comando que o dono acabou de gravar. A chave é o comando, não a empresa: a fila
 * descarta a chave de um job em andamento, e ele pode ter lido a conta antes deste comando. Dois
 * jobs da mesma empresa são seguros, porque tudo relê sob a trava. Se a fila falhar, a varredura
 * diária retoma.
 */
export function createWakeBilling(deps: { queue: JobQueue; logger: JobLogger }) {
  return async (tenantId: string, commandId: string): Promise<void> => {
    try {
      await deps.queue.enqueue(SUBSCRIPTION_QUEUE, { tenantId }, { singletonKey: commandId });
    } catch {
      deps.logger.warn(
        { code: "subscription_wake_failed", tenantId },
        "Comando da assinatura espera a varredura",
      );
    }
  };
}

export async function runSubscriptionJob(
  input: unknown,
  lastAttempt: boolean,
  deps: {
    logger: JobLogger;
    sweep(): Promise<void>;
    processAccount(tenantId: string): Promise<void>;
  },
): Promise<"completed" | "failed" | "deadletter"> {
  const data = subscriptionJobSchema.safeParse(input);
  if (!data.success) {
    deps.logger.warn({ code: "invalid_subscription_job" }, "Tarefa de assinatura inválida");
    return "deadletter";
  }
  try {
    if ("sweep" in data.data) await deps.sweep();
    else await deps.processAccount(data.data.tenantId);
    return "completed";
  } catch (error) {
    if (error instanceof BillingEffectExhausted) return "deadletter";
    if (lastAttempt)
      deps.logger.error({ code: "subscription_job_failed" }, "Falha persistente na reconciliação");
    return "failed";
  }
}
