import {
  type Clock,
  decideAccountAction,
  ENTRY_EXPORT_COLUMNS,
  type EntryVersionInput,
  type ExportFileStore,
  type ExportHistoryRow,
  effectiveAccount,
  FULL_EXPORT_EXTRA_COLUMNS,
  HISTORY_EXPORT_COLUMNS,
  historyRows,
  type JobQueue,
} from "@app/core";
import {
  EXPORT_MAX_PENDING,
  EXPORT_MAX_ROWS,
  EXPORT_RETENTION_DAYS,
  type ExportErrorCode,
  type ExportStatus,
} from "@app/core/contracts";
import {
  AccountAccessError,
  activeOwners,
  cancellationGeneration,
  clearPartFile,
  completeDeliveryNotice,
  countPendingPackages,
  type Database,
  type EntryNames,
  entryReader,
  expiredPartFiles,
  exportsRepo,
  findDeliveryPackage,
  findPackage,
  findPackageByRequest,
  freezePackage,
  listPackageParts,
  lockAccount,
  lockPartByFile,
  type PackageRow,
  type PartRow,
  replacePartFile,
  reserveDeliveryNotice,
  resumablePackages,
  type Transaction,
  updatePackage,
  uuidv7,
  withTenant,
} from "@app/db";
import { writeCsv, zipFiles } from "../../infra/exports/export-writers";
import { exportFileKey } from "../../infra/exports/local-export-store";
import type { JobLogger } from "../../infra/logger";
import type { ExportJobAttempt, ExportJobOutcome } from "../exports/queues";
import type { BillingNotice } from "./billing-gateway";
import { packageJobSchema, SUBSCRIPTION_EXPORT_QUEUE } from "./queues";

const DAY_MS = 86_400_000;
/** Validade da cópia e janela garantida depois do aviso aceito (RF29.R5, RF37.R6). */
const WINDOW_MS = EXPORT_RETENTION_DAYS * DAY_MS;
/** A varredura é diária: renovar com dois dias de folga tolera uma varredura perdida. */
const RENEWAL_MARGIN_MS = 2 * DAY_MS;
/** RF37.R6: dia civil do cancelamento em que a entrega automática começa. */
const DELIVERY_DAY = 84;
/** PROVISÓRIO (F9 C3): pedidos do dono sem desfecho, por empresa. O mesmo teto da exportação comum. */
const MAX_PENDING_PACKAGES = EXPORT_MAX_PENDING;

export interface FullExportOwner {
  readonly tenantId: string;
  readonly userId: string;
}
export interface PackageRef {
  readonly id: string;
  readonly status: ExportStatus;
  /** Falso na repetição da mesma chave. */
  readonly created: boolean;
}
/** Transação que autoriza quem pede e roda o pedido, na empresa dele. */
export type OwnerTransaction = <T>(run: (tx: Transaction) => Promise<T>) => Promise<T>;
export interface FullExportDeps {
  appDb: Database;
  store: ExportFileStore;
  queue: JobQueue;
  clock: Pick<Clock, "now">;
  logger: JobLogger;
  /** Resolver é aceite. O adaptador deduplica pela identidade do aviso. */
  notify: (notice: BillingNotice) => Promise<void>;
}

/** `stale`: a geração já não vale, zero efeito. `denied`: o titular perdeu o acesso ao pacote. */
type Permission = "allowed" | "denied" | "stale";
type Work = { pkg: PackageRow; parts: PartRow[] };

/** O dono já tem o máximo de pedidos sem desfecho nesta empresa. */
export class TooManyPendingPackages extends Error {
  constructor() {
    super("too_many_pending_packages");
    this.name = "TooManyPendingPackages";
  }
}

/** Encerra o job sem retentar: o motivo já está gravado, ou não há o que gravar. */
class Stopped extends Error {
  constructor(readonly outcome: ExportJobOutcome) {
    super("full_export_stopped");
  }
}

const DELIVERY_ALERTS = {
  delivery_generation_failed: "entrega automática sem as cópias após todas as tentativas",
  delivery_notice_failed: "aviso de entrega não aceito após todas as tentativas",
};

const SILENT_ACTIONS: Record<string, string> = { delete: "Exclusão", restore: "Restauração" };

/**
 * O histórico comum só tem linha para campo alterado. O pacote integral prova todas as versões
 * (RF37.CA03), então a que não mudou campo visível ganha uma linha com o nome da ação.
 */
function fullHistory(
  versions: ReadonlyArray<EntryVersionInput & { action: string }>,
  names: EntryNames,
): ExportHistoryRow[] {
  return versions.flatMap((version) => {
    const rows = historyRows([version], names, { includeSensitive: true });
    if (rows.length > 0) return rows;
    // Um retrato vazio de propósito dá o cabeçalho da linha com os rótulos do core.
    const [head] = historyRows([{ ...version, after: null }], names);
    if (!head) throw new Error("versão sem linha no histórico");
    return [{ ...head, field: SILENT_ACTIONS[version.action] ?? "Alteração" }];
  });
}

/**
 * Pacote integral do dono (RF37.R6). O pedido congela a seleção no banco; o worker só gera cópias
 * dela. Toda gravação reautoriza dono e geração sob a trava da conta. Nunca loga conteúdo.
 */
export function createFullExport(deps: FullExportDeps) {
  const { appDb, store, logger } = deps;
  const inTenant = <T>(tenantId: string, run: (tx: Transaction) => Promise<T>) =>
    withTenant(appDb, tenantId, run);

  async function permissionFor(
    tx: Transaction,
    tenantId: string,
    pkg: Pick<PackageRow, "userId" | "generation" | "clientRequestId">,
  ): Promise<Permission> {
    const account = effectiveAccount(await lockAccount(tx, tenantId), deps.clock.now());
    if (account.status === "closed") return "stale";
    const automatic = pkg.clientRequestId === null;
    if (automatic) {
      if (account.status !== "canceled") return "stale";
      if ((await cancellationGeneration(tx, tenantId)) !== pkg.generation) return "stale";
    }
    if (!(await activeOwners(tx, tenantId)).includes(pkg.userId)) return "denied";
    const intent = automatic ? "delivery" : "full_export";
    return decideAccountAction(account, { kind: "owner_no_unit" }, intent).allowed
      ? "allowed"
      : "denied";
  }

  async function markFailed(
    tx: Transaction,
    tenantId: string,
    pkg: PackageRow,
    errorCode: ExportErrorCode,
  ) {
    await updatePackage(tx, tenantId, pkg.id, { status: "failed", errorCode });
    await audit(tx, tenantId, pkg, "export_failed", { errorCode });
  }

  /** Na entrega automática ninguém pediu: a auditoria fica sem autor. */
  function audit(
    tx: Transaction,
    tenantId: string,
    pkg: Pick<PackageRow, "id" | "userId" | "clientRequestId">,
    action: "export_requested" | "export_ready" | "export_failed",
    metadata: Record<string, unknown>,
  ) {
    const actorId = pkg.clientRequestId === null ? null : pkg.userId;
    return exportsRepo.audit(tx, {
      tenantId,
      actorId,
      action,
      exportId: pkg.id,
      metadata: { content: "integral", ...metadata },
    });
  }

  /**
   * Relê o pacote e reautoriza na mesma transação da gravação. Sem permissão, grava a recusa (o
   * que já foi entregue fica como fato) e devolve o desfecho; o commit vem antes de parar o job.
   */
  async function guarded<T>(
    tenantId: string,
    packageId: string,
    run: (tx: Transaction, work: Work) => Promise<T>,
  ): Promise<T> {
    const result = await inTenant(tenantId, async (tx) => {
      const found = await findPackage(tx, tenantId, packageId);
      if (!found) return new Stopped("skipped");
      const permission = await permissionFor(tx, tenantId, found);
      if (permission === "stale") return new Stopped("skipped");
      // Relido sob a trava: o retrato anterior a ela pode ser de antes de outro worker.
      const pkg = await findPackage(tx, tenantId, packageId);
      if (!pkg) return new Stopped("skipped");
      if (permission === "denied") {
        const delivered = pkg.notifiedAt !== null || pkg.status === "failed";
        const finished = pkg.clientRequestId !== null && pkg.status === "ready";
        if (delivered || finished) return new Stopped("skipped");
        await markFailed(tx, tenantId, pkg, "forbidden");
        return new Stopped("done");
      }
      return { value: await run(tx, { pkg, parts: await listPackageParts(tx, tenantId, pkg.id) }) };
    });
    if (result instanceof Stopped) throw result;
    return result.value;
  }

  const enqueuePackage = (tenantId: string, packageId: string) =>
    deps.queue.enqueue(
      SUBSCRIPTION_EXPORT_QUEUE,
      { tenantId, packageId },
      { singletonKey: packageId },
    );

  const enqueueRemoval = (tenantId: string, packageId: string, fileKey: string, delayMs = 0) =>
    deps.queue.enqueue(
      SUBSCRIPTION_EXPORT_QUEUE,
      { tenantId, packageId, fileKey },
      { singletonKey: fileKey, startAfterSeconds: Math.ceil(delayMs / 1000) },
    );

  /** Melhor esforço: a remoção agendada antes do `put` cobre o que falhar aqui. */
  async function discard(fileKey: string) {
    try {
      await store.delete(fileKey);
    } catch {
      logger.warn({ code: "export_file_discard_failed" }, "cópia do pacote fica para a remoção");
    }
  }

  async function buildPart(tenantId: string, packageId: string, part: PartRow) {
    const { rows, history } = await inTenant(tenantId, async (tx) => {
      const rows = await entryReader.packageRows(tx, packageId, part.position);
      if (rows.length !== part.rowCount) throw new Error("parte incompleta");
      const frozen = new Map(rows.map((row) => [row.id, row.version]));
      const versions = (await entryReader.exportVersions(tx, [...frozen.keys()])).filter(
        (version) => version.version <= (frozen.get(version.entryId) ?? 0),
      );
      return { rows, history: fullHistory(versions, await entryReader.exportVersionNames(tx)) };
    });
    return zipFiles({
      "lancamentos.csv": writeCsv({
        name: "Lançamentos",
        columns: [...ENTRY_EXPORT_COLUMNS, ...FULL_EXPORT_EXTRA_COLUMNS],
        rows,
      }),
      "historico.csv": writeCsv({
        name: "Histórico",
        columns: HISTORY_EXPORT_COLUMNS,
        rows: history,
      }),
    });
  }

  /** Cada cópia tem chave nova, com a remoção agendada antes do `put`: nada fica órfão. */
  async function publishPart(tenantId: string, packageId: string, part: PartRow, until?: Date) {
    const bytes = await buildPart(tenantId, packageId, part);
    const fileKey = exportFileKey(tenantId, uuidv7(), "zip");
    const now = deps.clock.now().getTime();
    const expiresAt = new Date(Math.min(now + WINDOW_MS, until?.getTime() ?? Infinity));
    await enqueueRemoval(tenantId, packageId, fileKey, expiresAt.getTime() - now);
    try {
      await store.put(fileKey, bytes);
      await guarded(tenantId, packageId, async (tx) => {
        if (!(await replacePartFile(tx, tenantId, part, { fileKey, expiresAt })))
          throw new Error("parte trocada por outro worker");
      });
    } catch (error) {
      await discard(fileKey);
      throw error;
    }
    if (part.fileKey !== null) await discard(part.fileKey);
  }

  /** Cópia dentro do prazo e presente no armazenamento. */
  async function isLive(part: PartRow): Promise<boolean> {
    if (part.fileKey === null || part.expiresAt === null) return false;
    return part.expiresAt > deps.clock.now() && (await store.get(part.fileKey)) !== null;
  }

  const expiresWithin = (part: PartRow, margin: number) =>
    part.expiresAt === null || part.expiresAt.getTime() - deps.clock.now().getTime() <= margin;

  /**
   * Entrega já aceita. `true` se ela segue válida: cópias renovadas antes de vencer, ou janela
   * encerrada com cobertura inteira. `false` pede nova entrega, com mais sete dias.
   */
  async function keepDelivery(tenantId: string, { pkg, parts }: Work, until: Date) {
    const short = parts.filter((part) => part.expiresAt === null || part.expiresAt < until);
    if (deps.clock.now() >= until) return parts.length > 0 && short.length === 0;
    for (const part of parts) if (!(await isLive(part))) return false;
    for (const part of short)
      if (expiresWithin(part, RENEWAL_MARGIN_MS)) await publishPart(tenantId, pkg.id, part, until);
    return true;
  }

  async function generate(tenantId: string, { pkg, parts }: Work) {
    const automatic = pkg.clientRequestId === null;
    const pending: PartRow[] = [];
    for (const part of parts)
      if (!(await isLive(part)) || (automatic && expiresWithin(part, RENEWAL_MARGIN_MS)))
        pending.push(part);
    if (pkg.status === "ready" && pkg.notifiedAt === null && pending.length === 0) return;

    await guarded(tenantId, pkg.id, async (tx, current) => {
      // Outro worker concluiu esta entrega enquanto este conferia as cópias.
      if (current.pkg.notifiedAt?.getTime() !== pkg.notifiedAt?.getTime())
        throw new Error("entrega alterada por outro worker");
      await updatePackage(tx, tenantId, pkg.id, {
        status: "generating",
        errorCode: null,
        notifiedAt: null,
        deliveryUntil: null,
      });
    });
    for (const part of pending) await publishPart(tenantId, pkg.id, part);
    await guarded(tenantId, pkg.id, async (tx, current) => {
      if (current.pkg.status !== "generating") return;
      await updatePackage(tx, tenantId, pkg.id, { status: "ready" });
      const rowCount = parts.reduce((sum, part) => sum + part.rowCount, 0);
      await audit(tx, tenantId, pkg, "export_ready", { rowCount, parts: parts.length });
    });
    logger.info({ packageId: pkg.id, parts: pending.length }, "pacote integral pronto");
  }

  function assertDeliverable({ pkg, parts }: Work) {
    const now = deps.clock.now();
    const covered = parts.every(
      (p) => p.fileKey !== null && p.expiresAt !== null && p.expiresAt > now,
    );
    if (pkg.status !== "ready" || pkg.notifiedAt !== null || parts.length === 0 || !covered)
      throw new Error("entrega alterada por outro worker");
  }

  async function deliver(tenantId: string, packageId: string) {
    const notice = await guarded(tenantId, packageId, async (tx, work) => {
      assertDeliverable(work);
      const { userId: recipientId, generation } = work.pkg;
      if (generation === null) throw new Error("entrega sem geração");
      const now = deps.clock.now();
      const reserved = await reserveDeliveryNotice(tx, { tenantId, generation, recipientId }, now);
      return { ...reserved, tenantId, recipientId };
    });
    try {
      await deps.notify(notice);
    } catch {
      // A mensagem do adaptador pode citar o destinatário: não sai daqui.
      throw new Error("delivery_notice_failed");
    }
    await guarded(tenantId, packageId, async (tx, work) => {
      assertDeliverable(work);
      const now = deps.clock.now();
      await completeDeliveryNotice(tx, tenantId, notice.id, now);
      await updatePackage(tx, tenantId, packageId, {
        notifiedAt: now,
        deliveryUntil: new Date(now.getTime() + WINDOW_MS),
      });
    });
  }

  async function removeFile(
    tenantId: string,
    packageId: string,
    fileKey: string,
  ): Promise<ExportJobOutcome> {
    if (!fileKey.startsWith(`exports/${tenantId}/`)) return "skipped";
    return inTenant(tenantId, async (tx) => {
      const part = await lockPartByFile(tx, tenantId, fileKey);
      if (part?.expiresAt && part.expiresAt > deps.clock.now()) return "skipped";
      await store.delete(fileKey);
      if (part) await clearPartFile(tx, tenantId, part.id);
      logger.info({ packageId }, "cópia vencida do pacote apagada");
      return "done";
    });
  }

  /** Falha terminal: só o pedido que ainda gerava. A entrega automática volta na varredura. */
  async function failGenerating(tx: Transaction, tenantId: string, pkg: PackageRow) {
    if (pkg.status !== "queued" && pkg.status !== "generating") return false;
    await markFailed(tx, tenantId, pkg, "generation_failed");
    return true;
  }

  /** O que ainda falta na entrega automática, ou nulo se ela segue válida. */
  function deliveryProblem({ pkg, parts }: Work): keyof typeof DELIVERY_ALERTS | null {
    if (pkg.status !== "ready") return "delivery_generation_failed";
    const until = pkg.deliveryUntil;
    if (until === null) return "delivery_notice_failed";
    const uncovered = parts.some(
      (part) =>
        (part.expiresAt === null || part.expiresAt < until) &&
        expiresWithin(part, RENEWAL_MARGIN_MS),
    );
    return uncovered ? "delivery_generation_failed" : null;
  }

  async function closeFailed(tenantId: string, packageId: string) {
    try {
      await guarded(tenantId, packageId, (tx, { pkg }) => failGenerating(tx, tenantId, pkg));
    } catch (error) {
      if (!(error instanceof Stopped)) throw error;
    }
  }

  return {
    /**
     * Idempotente por dono e chave. Lança `AccountAccessError` sem dono ativo ou depois de D90 e
     * `TooManyPendingPackages` no teto. A rota passa em `within` a transação que confere a sessão.
     */
    async requestFullExport(
      owner: FullExportOwner,
      requestId: string,
      within: OwnerTransaction = (run) => inTenant(owner.tenantId, run),
    ): Promise<PackageRef> {
      const { tenantId, userId } = owner;
      const ref = await within(async (tx): Promise<PackageRef> => {
        const account = effectiveAccount(await lockAccount(tx, tenantId), deps.clock.now());
        if (!(await activeOwners(tx, tenantId)).includes(userId))
          throw new AccountAccessError("forbidden");
        const decision = decideAccountAction(account, { kind: "owner_no_unit" }, "full_export");
        if (!decision.allowed) throw new AccountAccessError(decision.reason);
        const existing = await findPackageByRequest(tx, tenantId, userId, requestId);
        if (existing)
          return { id: existing.id, status: existing.status as ExportStatus, created: false };
        // Contado sob a trava da conta: dois pedidos simultâneos não passam juntos do teto.
        if ((await countPendingPackages(tx, tenantId, userId)) >= MAX_PENDING_PACKAGES)
          throw new TooManyPendingPackages();
        const id = uuidv7();
        const pkg = { id, userId, clientRequestId: requestId, generation: null };
        const created = await freezePackage(tx, {
          ...pkg,
          tenantId,
          createdAt: deps.clock.now(),
          maxRows: EXPORT_MAX_ROWS,
        });
        if (!created) throw new Error("pedido de exportação em conflito");
        await audit(tx, tenantId, pkg, "export_requested", {});
        return { id, status: "queued", created: true };
      });
      // Depois do commit. Se a fila falhar, a mesma chave ou a varredura diária reenfileira.
      if (ref.status === "queued" || ref.status === "generating")
        await enqueuePackage(tenantId, ref.id);
      return ref;
    },

    /** Passo diário da conta: cria a entrega de cada dono desde D84 e retoma o que ficou aberto. */
    async scheduleDeliveries(tenantId: string): Promise<void> {
      const plan = await inTenant(tenantId, async (tx) => {
        const now = deps.clock.now();
        const account = effectiveAccount(await lockAccount(tx, tenantId), now);
        if (account.status === "closed") return null;
        const due =
          account.status === "canceled" &&
          account.cancellationDay !== null &&
          account.cancellationDay >= DELIVERY_DAY;
        const generation = due ? await cancellationGeneration(tx, tenantId) : null;
        const owners = generation === null ? [] : await activeOwners(tx, tenantId);
        for (const userId of owners) {
          if (generation === null || (await findDeliveryPackage(tx, tenantId, userId, generation)))
            continue;
          await freezePackage(tx, {
            id: uuidv7(),
            tenantId,
            userId,
            clientRequestId: null,
            generation,
            createdAt: now,
            maxRows: EXPORT_MAX_ROWS,
          });
        }
        return {
          withoutOwner: generation !== null && owners.length === 0,
          packages: await resumablePackages(tx, tenantId, generation),
          expired: await expiredPartFiles(tx, tenantId, now),
        };
      });
      if (!plan) return;
      if (plan.withoutOwner)
        logger.error(
          { code: "delivery_without_owner", tenantId },
          "Cancelamento sem dono ativo: entrega e encerramento suspensos",
        );
      for (const packageId of plan.packages) await enqueuePackage(tenantId, packageId);
      for (const { packageId, fileKey } of plan.expired)
        await enqueueRemoval(tenantId, packageId, fileKey);
    },

    async processPackage(payload: unknown, attempt?: ExportJobAttempt): Promise<ExportJobOutcome> {
      const parsed = packageJobSchema.safeParse(payload);
      if (!parsed.success) {
        logger.error({ code: "invalid_export_job" }, "Tarefa do pacote integral inválida");
        return "skipped";
      }
      const { tenantId, packageId, fileKey } = parsed.data;
      if (fileKey !== undefined) return removeFile(tenantId, packageId, fileKey);
      const lastAttempt = attempt !== undefined && attempt.retryCount >= attempt.retryLimit;
      try {
        const work = await guarded(tenantId, packageId, async (_tx, current) => current);
        const automatic = work.pkg.clientRequestId === null;
        // O pedido do dono termina uma vez. Só a entrega automática se refaz.
        if (!automatic && (work.pkg.status === "ready" || work.pkg.status === "failed"))
          return "skipped";
        const until = work.pkg.deliveryUntil;
        if (automatic && until && (await keepDelivery(tenantId, work, until))) return "done";
        await generate(tenantId, work);
        if (automatic) await deliver(tenantId, packageId);
        return "done";
      } catch (error) {
        if (error instanceof Stopped) return error.outcome;
        if (lastAttempt) await closeFailed(tenantId, packageId);
        logger.warn(
          {
            packageId,
            errorName: error instanceof Error ? error.name : "UnknownError",
            lastAttempt,
          },
          "erro no pacote integral",
        );
        throw error;
      }
    },

    /**
     * DLQ: toda falha definitiva termina aqui, inclusive a do processo que morreu. O pedido não
     * fica preso em `generating`, e este é o único ponto que alerta a equipe: sem cópias ou aviso
     * o encerramento fica suspenso (RF37.R6). Relê e reautoriza, então só alerta o que ainda vale.
     */
    async failStuckPackage(payload: unknown): Promise<ExportJobOutcome> {
      const parsed = packageJobSchema.safeParse(payload);
      // A remoção que falhou volta na varredura diária.
      if (!parsed.success || parsed.data.fileKey !== undefined) return "skipped";
      const { tenantId, packageId } = parsed.data;
      try {
        const { failed, problem } = await guarded(tenantId, packageId, async (tx, work) => ({
          failed: await failGenerating(tx, tenantId, work.pkg),
          problem: work.pkg.clientRequestId === null ? deliveryProblem(work) : null,
        }));
        if (problem) logger.error({ code: problem, packageId }, DELIVERY_ALERTS[problem]);
        return failed || problem ? "done" : "skipped";
      } catch (error) {
        if (error instanceof Stopped) return error.outcome;
        throw error;
      }
    },
  };
}

/**
 * Uma tarefa diária por conta. A cobrança vem primeiro, porque pode trazer a reversão, mas a falha
 * dela não atrasa a entrega. O erro da entrega tem precedência: ele sempre pode ser retentado. O
 * encerramento vem por último, depois da entrega (RF37.R6).
 */
export function createProcessAccount(steps: {
  billing(tenantId: string): Promise<void>;
  deliveries(tenantId: string): Promise<void>;
  closure(tenantId: string): Promise<void>;
}): (tenantId: string) => Promise<void> {
  return async (tenantId) => {
    const [billing] = await Promise.allSettled([steps.billing(tenantId)]);
    await steps.deliveries(tenantId);
    // Sem a cobrança em dia pode haver uma reversão que ainda não chegou: não encerra.
    if (billing.status === "rejected") throw billing.reason;
    await steps.closure(tenantId);
  };
}
