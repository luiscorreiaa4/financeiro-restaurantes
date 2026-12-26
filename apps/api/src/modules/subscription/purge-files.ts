import type { TenantFileArea } from "@app/core";
import { type ClosureManifest, type Database, pendingPurge, recordPurge } from "@app/db";
import type { JobLogger } from "../../infra/logger";
import { purgeJobSchema } from "./queues";

export interface PurgeEvidence {
  /** Arquivos removidos nesta execução, por armazenamento. A prova no banco soma todas. */
  readonly removed: Readonly<Record<string, number>>;
  readonly verifiedAt: Date;
}

export interface PurgeFilesDeps {
  /** Conexão administrativa: a conta já está encerrada e o papel `app` não grava a prova. */
  adminDb: Database;
  /** Um por armazenamento com arquivo de cliente. A F11 acrescenta aqui o do PDF. */
  stores: Readonly<Record<string, TenantFileArea>>;
  clock: { now(): Date };
  logger: JobLogger;
}

/**
 * Remoção física dos arquivos de conta encerrada (RF37.R6). Parte do prefixo da empresa, não das
 * chaves do banco, que já não existem: leva auxiliar, temporário e órfão. Repetível. O dreno
 * (`createFileGate`) garante que nada é gravado depois do fechamento.
 */
export function createPurgeFiles(deps: PurgeFilesDeps) {
  const { adminDb, stores, clock, logger } = deps;

  /** Nulo se não há o que limpar: geração antiga, conta aberta ou limpeza já comprovada. */
  async function purgeTenantFiles(manifest: ClosureManifest): Promise<PurgeEvidence | null> {
    if (!(await pendingPurge(adminDb, manifest))) return null;
    const { tenantId } = manifest;
    const removed: Record<string, number> = {};
    let complete = true;
    for (const [name, store] of Object.entries(stores)) {
      try {
        for (const key of await store.list(tenantId)) {
          // Um arquivo que falha não segura os outros; a conclusão é que fica para depois.
          const done = await store.purge({ tenantId, key }).then(
            () => true,
            () => false,
          );
          if (done) removed[name] = (removed[name] ?? 0) + 1;
        }
        if ((await store.list(tenantId)).length > 0) complete = false;
      } catch {
        complete = false;
      }
    }
    const verifiedAt = clock.now();
    await recordPurge(adminDb, manifest, removed, complete ? verifiedAt : null);
    // Só o código: a mensagem do armazenamento pode levar caminho ou nome.
    if (!complete) throw new Error("purge_incomplete");
    return { removed, verifiedAt };
  }

  return {
    purgeTenantFiles,

    async processPurge(payload: unknown): Promise<void> {
      const job = purgeJobSchema.safeParse(payload);
      if (!job.success) {
        logger.error({ code: "invalid_purge_job" }, "Tarefa de limpeza inválida");
        return;
      }
      const evidence = await purgeTenantFiles(job.data);
      if (evidence)
        logger.info(
          { code: "purge_verified", ...job.data, removed: evidence.removed },
          "arquivos da conta encerrada removidos e conferidos",
        );
    },

    /** DLQ: a varredura diária tenta de novo, mas a equipe precisa saber. */
    async failStuckPurge(payload: unknown): Promise<void> {
      const job = purgeJobSchema.safeParse(payload);
      if (!job.success || !(await pendingPurge(adminDb, job.data))) return;
      logger.error(
        { code: "purge_failed", ...job.data },
        "Conta encerrada com arquivos ainda não removidos",
      );
    },
  };
}
