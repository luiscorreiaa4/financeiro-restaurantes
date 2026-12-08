import type { JobQueue } from "@app/core";
import { IMPORT_ERROR_CODES, type ImportErrorCode } from "@app/core/contracts";
import { z } from "zod";

export const ANALYZE_IMPORT_QUEUE = "analyze-import";
export const APPLY_IMPORT_QUEUE = "apply-import";

/** Só ids: arquivo, mapeamento e quem pediu o job relê do lote. */
export const importJobSchema = z.object({ tenantId: z.uuid(), importId: z.uuid() });

export type ImportJob = z.infer<typeof importJobSchema>;

export interface ImportJobAttempt {
  /** Quantas vezes o job já foi retentado (0 na primeira execução). */
  readonly retryCount: number;
  readonly retryLimit: number;
}

export type ImportJobOutcome = "done" | "skipped";

export { IMPORT_ERROR_CODES, type ImportErrorCode };

/**
 * A chave leva a versão do lote: repetir o mesmo pedido não duplica o job, e um remapeamento
 * enfileira outro mesmo que o anterior ainda esteja terminando.
 */
const enqueue = (queue: JobQueue, name: string, job: ImportJob, version: number) =>
  queue.enqueue(
    name,
    { tenantId: job.tenantId, importId: job.importId },
    { singletonKey: `${job.importId}:${version}` },
  );

/** `version`: a do lote em `analyzing` (1 na criação; a devolvida por `setMapping`). */
export const enqueueAnalyzeImport = (queue: JobQueue, job: ImportJob, version: number) =>
  enqueue(queue, ANALYZE_IMPORT_QUEUE, job, version);

/** `version`: a devolvida por `confirm`. */
export const enqueueApplyImport = (queue: JobQueue, job: ImportJob, version: number) =>
  enqueue(queue, APPLY_IMPORT_QUEUE, job, version);
