import { type ConstructorOptions, type JobResult, PgBoss } from "pg-boss";
import {
  ANALYZE_IMPORT_QUEUE,
  APPLY_IMPORT_QUEUE,
  type ImportJobAttempt,
  type ImportJobOutcome,
  importJobSchema,
} from "../modules/imports/queues";
import {
  ANALYZE_IMPORT_DLQ,
  APPLY_IMPORT_DLQ,
  ensureImportQueues,
  IMPORT_QUEUE_CONFIG,
  type ImportQueuesConfig,
} from "./imports-queue";
import type { JobLogger } from "./logger";

export interface ImportsWorker {
  stop(options?: { graceful?: boolean; timeout?: number }): Promise<void>;
}

type RunJob = (payload: unknown, attempt: ImportJobAttempt) => Promise<ImportJobOutcome>;
type FailStuck = (payload: unknown) => Promise<ImportJobOutcome>;

export interface StartImportsWorkerOptions {
  readonly connectionString: string;
  readonly analyzeImport: RunJob;
  readonly applyImport: RunJob;
  /** Consomem as DLQs (ver `createFailStuckImport`). */
  readonly failStuckAnalysis: FailStuck;
  readonly failStuckApply: FailStuck;
  readonly logger: JobLogger;
  readonly onError: (error: Error) => void;
  /** Só os testes mudam isto. */
  readonly queueConfig?: ImportQueuesConfig;
  readonly bossOptions?: Omit<ConstructorOptions, "connectionString">;
  readonly pollingIntervalSeconds?: number;
}

/** Worker do pg-boss para `analyze-import` e `apply-import`, com o papel administrativo. */
export async function startImportsWorker(
  options: StartImportsWorkerOptions,
): Promise<ImportsWorker> {
  const config = options.queueConfig ?? IMPORT_QUEUE_CONFIG;
  const boss = new PgBoss({ connectionString: options.connectionString, ...options.bossOptions });
  boss.on("error", options.onError);
  await boss.start();
  await ensureImportQueues(boss, config);

  const register = (queue: string, retryLimit: number, run: RunJob, validates: boolean) =>
    boss.work(
      queue,
      {
        batchSize: 1,
        pollingIntervalSeconds: options.pollingIntervalSeconds ?? 2,
        perJobResults: true,
      },
      async (jobs): Promise<JobResult[]> => {
        const results: JobResult[] = [];
        for (const job of jobs) {
          // Payload fora do contrato não melhora com retry: vai direto para a DLQ.
          if (validates && !importJobSchema.safeParse(job.data).success) {
            results.push({ id: job.id, status: "deadletter" });
            continue;
          }
          try {
            await run(job.data, { retryCount: job.retryCount, retryLimit });
            results.push({ id: job.id, status: "completed" });
          } catch {
            // O caso de uso já registrou o erro; "failed" aplica a política de retry da fila.
            results.push({ id: job.id, status: "failed" });
          }
        }
        return results;
      },
    );

  await register(ANALYZE_IMPORT_QUEUE, config.analyze.retryLimit, options.analyzeImport, true);
  await register(APPLY_IMPORT_QUEUE, config.apply.retryLimit, options.applyImport, true);
  // As DLQs não têm DLQ própria: o consumidor é idempotente e só conclui (inclusive o inválido).
  await register(ANALYZE_IMPORT_DLQ, 0, (data) => options.failStuckAnalysis(data), false);
  await register(APPLY_IMPORT_DLQ, 0, (data) => options.failStuckApply(data), false);
  options.logger.info(
    { queues: [ANALYZE_IMPORT_QUEUE, APPLY_IMPORT_QUEUE] },
    "worker de importação iniciado",
  );

  return {
    async stop(stopOptions) {
      await boss.stop({
        graceful: stopOptions?.graceful ?? true,
        timeout: stopOptions?.timeout ?? 30_000,
        close: true,
      });
    },
  };
}
