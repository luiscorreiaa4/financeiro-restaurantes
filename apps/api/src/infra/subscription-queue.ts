import type { PgBoss } from "pg-boss";
import {
  SUBSCRIPTION_EXPORT_QUEUE,
  SUBSCRIPTION_PURGE_QUEUE,
  SUBSCRIPTION_QUEUE,
  SUBSCRIPTION_RETRY_LIMIT,
} from "../modules/subscription/queues";

export const SUBSCRIPTION_DLQ = "subscription-reconcile-dlq";
export const SUBSCRIPTION_EXPORT_DLQ = "subscription-export-dlq";
export const SUBSCRIPTION_PURGE_DLQ = "subscription-purge-dlq";
const DLQ_RETENTION_SECONDS = 14 * 86400;
export interface SubscriptionQueueConfig {
  retryLimit: number;
  retryDelay: number;
  retryBackoff: boolean;
  retryDelayMax?: number;
  expireInSeconds: number;
  retentionSeconds?: number;
}
export const SUBSCRIPTION_CONFIG: SubscriptionQueueConfig = {
  retryLimit: SUBSCRIPTION_RETRY_LIMIT,
  retryDelay: 10,
  retryBackoff: true,
  retryDelayMax: 300,
  expireInSeconds: 600,
};
export const SUBSCRIPTION_EXPORT_CONFIG: SubscriptionQueueConfig = {
  ...SUBSCRIPTION_CONFIG,
  // Um job gera todas as partes de até 100 mil lançamentos; o retry retoma as que faltam.
  expireInSeconds: 1800,
  // A remoção espera 7 dias (startAfter): 8 dias dão folga para ela não sumir da fila.
  retentionSeconds: 8 * 86400,
};
/** Enumerar e remover milhares de arquivos leva minutos; o retry retoma do que sobrou. */
export const SUBSCRIPTION_PURGE_CONFIG: SubscriptionQueueConfig = {
  ...SUBSCRIPTION_CONFIG,
  expireInSeconds: 1800,
};
/** `exclusive`: com `singletonKey`, um pacote ou uma remoção nunca corre em dobro. Idempotente. */
export async function ensureSubscriptionQueues(
  boss: PgBoss,
  config = SUBSCRIPTION_CONFIG,
  exportConfig = SUBSCRIPTION_EXPORT_CONFIG,
  purgeConfig = SUBSCRIPTION_PURGE_CONFIG,
) {
  for (const [queue, deadLetter, options] of [
    [SUBSCRIPTION_QUEUE, SUBSCRIPTION_DLQ, config],
    [SUBSCRIPTION_EXPORT_QUEUE, SUBSCRIPTION_EXPORT_DLQ, exportConfig],
    [SUBSCRIPTION_PURGE_QUEUE, SUBSCRIPTION_PURGE_DLQ, purgeConfig],
  ] as const) {
    await boss.createQueue(deadLetter, { retentionSeconds: DLQ_RETENTION_SECONDS });
    await boss.createQueue(queue, { policy: "exclusive", ...options, deadLetter });
    await boss.updateQueue(queue, { ...options, deadLetter });
  }
}
