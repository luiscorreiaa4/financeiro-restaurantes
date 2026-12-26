import { DEFAULT_TIMEZONE } from "@app/core";
import { type JobResult, PgBoss } from "pg-boss";
import { z } from "zod";
import type { ExportJobAttempt, ExportJobOutcome } from "../modules/exports/queues";
import {
  packageJobSchema,
  purgeJobSchema,
  runSubscriptionJob,
  SUBSCRIPTION_EXPORT_QUEUE,
  SUBSCRIPTION_PURGE_QUEUE,
  SUBSCRIPTION_QUEUE,
} from "../modules/subscription/queues";
import type { JobLogger } from "./logger";
import {
  ensureSubscriptionQueues,
  SUBSCRIPTION_CONFIG,
  SUBSCRIPTION_EXPORT_CONFIG,
  SUBSCRIPTION_EXPORT_DLQ,
  SUBSCRIPTION_PURGE_CONFIG,
  SUBSCRIPTION_PURGE_DLQ,
  type SubscriptionQueueConfig,
} from "./subscription-queue";

export interface SubscriptionWorker {
  stop(): Promise<void>;
}
interface Options {
  connectionString: string;
  logger: JobLogger;
  onError: (e: Error) => void;
  clock: { now(): Date };
  processAccount: (tenantId: string) => Promise<void>;
  /** Gera, entrega e remove cópias do pacote integral (RF37.R6). */
  processPackage: (payload: unknown, attempt: ExportJobAttempt) => Promise<ExportJobOutcome>;
  /** Consome a DLQ do pacote: o pedido não fica preso. */
  failStuckPackage: (payload: unknown) => Promise<ExportJobOutcome>;
  /** Remove os arquivos de conta encerrada (RF37.R6). Lança enquanto a limpeza não for provada. */
  processPurge: (payload: unknown) => Promise<void>;
  /** Consome a DLQ da limpeza: alerta a equipe. */
  failStuckPurge: (payload: unknown) => Promise<void>;
  pollingIntervalSeconds?: number;
  queueConfig?: SubscriptionQueueConfig;
  exportQueueConfig?: SubscriptionQueueConfig;
  purgeQueueConfig?: SubscriptionQueueConfig;
}

export async function startSubscriptionWorker(options: Options): Promise<SubscriptionWorker> {
  const boss = new PgBoss({ connectionString: options.connectionString });
  boss.on("error", options.onError);
  await boss.start();
  const stop = () => boss.stop({ graceful: true, timeout: 30000, close: true });
  try {
    const config = options.queueConfig ?? SUBSCRIPTION_CONFIG;
    const exportConfig = options.exportQueueConfig ?? SUBSCRIPTION_EXPORT_CONFIG;
    const purgeConfig = options.purgeQueueConfig ?? SUBSCRIPTION_PURGE_CONFIG;
    await ensureSubscriptionQueues(boss, config, exportConfig, purgeConfig);
    const queue = SUBSCRIPTION_QUEUE;
    const sweep = async () => {
      // A conexão administrativa só vê IDs e prazos. Não limitar à última ocorrência recuperada.
      const { rows } = await boss
        .getDb()
        .executeSql(
          "select tenant_id from subscription_deadlines() where due_at <= $1 order by due_at, tenant_id",
          [options.clock.now()],
        );
      for (const row of rows) {
        const tenantId = z.uuid().parse(row.tenant_id);
        await boss.send(queue, { tenantId }, { singletonKey: tenantId });
      }
      // Conta encerrada sai de `subscription_deadlines`: a limpeza pendente é retomada daqui,
      // inclusive depois de uma queda entre o fechamento e o envio do job (RF37.R6).
      const pending = await boss
        .getDb()
        .executeSql(
          "select tenant_id, generation from subscription_purges where verified_at is null order by created_at, id",
          [],
        );
      for (const row of pending.rows) {
        const job = purgeJobSchema.parse({ tenantId: row.tenant_id, generation: row.generation });
        await boss.send(SUBSCRIPTION_PURGE_QUEUE, job, {
          singletonKey: `${job.tenantId}:${job.generation}`,
        });
      }
    };
    await boss.schedule(
      queue,
      "0 0 * * *",
      { sweep: true },
      { tz: DEFAULT_TIMEZONE, key: "daily", missed: "once", singletonKey: "sweep" },
    );
    await boss.work(
      queue,
      {
        batchSize: 8,
        perJobResults: true,
        pollingIntervalSeconds: options.pollingIntervalSeconds ?? 2,
      },
      async (jobs) =>
        Promise.all(
          jobs.map(async (job): Promise<JobResult> => {
            const status = await runSubscriptionJob(job.data, job.retryCount >= config.retryLimit, {
              sweep,
              logger: options.logger,
              processAccount: options.processAccount,
            });
            return { id: job.id, status };
          }),
        ),
    );
    const exportJob = {
      schema: packageJobSchema,
      invalid: "invalid_export_job",
      config: exportConfig,
    };
    const purgeJob = { schema: purgeJobSchema, invalid: "invalid_purge_job", config: purgeConfig };
    for (const [name, kind, run] of [
      [SUBSCRIPTION_EXPORT_QUEUE, exportJob, options.processPackage],
      [SUBSCRIPTION_EXPORT_DLQ, exportJob, options.failStuckPackage],
      [SUBSCRIPTION_PURGE_QUEUE, purgeJob, options.processPurge],
      [SUBSCRIPTION_PURGE_DLQ, purgeJob, options.failStuckPurge],
    ] as const)
      await boss.work(
        name,
        {
          batchSize: 1,
          perJobResults: true,
          pollingIntervalSeconds: options.pollingIntervalSeconds ?? 2,
        },
        async (jobs) => {
          const results: JobResult[] = [];
          for (const job of jobs) {
            // Payload fora do contrato não melhora com retry.
            if (!kind.schema.safeParse(job.data).success) {
              options.logger.error({ code: kind.invalid }, "Tarefa da assinatura inválida");
              results.push({ id: job.id, status: "deadletter" });
              continue;
            }
            const attempt = { retryCount: job.retryCount, retryLimit: kind.config.retryLimit };
            // O caso de uso já registrou o erro; "failed" aplica a política da fila.
            const status = await run(job.data, attempt).then(
              () => "completed" as const,
              () => "failed" as const,
            );
            results.push({ id: job.id, status });
          }
          return results;
        },
      );
    await boss.send(queue, { sweep: true }, { singletonKey: "sweep" });
    return { stop };
  } catch (error) {
    await stop();
    throw error;
  }
}
