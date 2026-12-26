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
