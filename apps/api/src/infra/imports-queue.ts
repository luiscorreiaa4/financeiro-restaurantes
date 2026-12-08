import type { PgBoss } from "pg-boss";
import { ANALYZE_IMPORT_QUEUE, APPLY_IMPORT_QUEUE } from "../modules/imports/queues";

export const ANALYZE_IMPORT_DLQ = "analyze-import-dlq";
export const APPLY_IMPORT_DLQ = "apply-import-dlq";

const DLQ_RETENTION_SECONDS = 14 * 24 * 60 * 60;

export interface ImportQueueConfig {
  readonly retryLimit: number;
  readonly retryDelay: number;
  readonly retryBackoff: boolean;
  /** Só vale com `retryBackoff`. */
  readonly retryDelayMax?: number;
  readonly expireInSeconds: number;
}

export interface ImportQueuesConfig {
  readonly analyze: ImportQueueConfig;
  readonly apply: ImportQueueConfig;
}

const RETRY = { retryLimit: 3, retryDelay: 10, retryBackoff: true, retryDelayMax: 120 };

export const IMPORT_QUEUE_CONFIG: ImportQueuesConfig = {
  // 5.000 linhas: até 50 lotes de classificação por tipo.
  analyze: { ...RETRY, expireInSeconds: 900 },
  apply: { ...RETRY, expireInSeconds: 600 },
};

async function ensure(boss: PgBoss, queue: string, dlq: string, config: ImportQueueConfig) {
  await boss.createQueue(dlq, { retentionSeconds: DLQ_RETENTION_SECONDS });
  // `exclusive` + singletonKey = lote e versão: reenfileirar o mesmo pedido não duplica o job.
  await boss.createQueue(queue, { policy: "exclusive", deadLetter: dlq, ...config });
  await boss.updateQueue(queue, { ...config, deadLetter: dlq });
}

/**
 * Cria (se faltarem) as filas de importação e suas DLQs (DLQ antes da fila) e converge a
 * configuração. Idempotente; chamada pelo servidor (que enfileira) e pelo worker (que consome).
 */
export async function ensureImportQueues(
  boss: PgBoss,
  config: ImportQueuesConfig = IMPORT_QUEUE_CONFIG,
): Promise<void> {
  await ensure(boss, ANALYZE_IMPORT_QUEUE, ANALYZE_IMPORT_DLQ, config.analyze);
  await ensure(boss, APPLY_IMPORT_QUEUE, APPLY_IMPORT_DLQ, config.apply);
}
