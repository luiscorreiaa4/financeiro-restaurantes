import {
  accountAllows,
  type Clock,
  can,
  type EntryChange,
  type EntryStore,
  type FeeReapplicationPlan,
  planFeeReapplication,
  resolvePanelContext,
} from "@app/core";
import type {
  FeeReapplicationRecord,
  FeeReapplicationScope,
  FeeReapplyBatch,
  FeeReapplyRepo,
  FeeReapplyStopCode,
  PanelAccessStore,
} from "@app/db";
import type { JobLogger } from "../../infra/logger";
import {
  type FeeReapplyJobAttempt,
  type FeeReapplyJobOutcome,
  feeReapplyJobSchema,
} from "./queues";

/** Tamanho do lote da reaplicação (RF08/RF09, DD de F6a). */
export const FEE_REAPPLY_BATCH_SIZE = 200;

export interface RunFeeReapplyHooks {
  /** Roda fora da transação, depois de ler o lote e antes de gravar. */
  readonly afterRead?: () => Promise<void>;
  /** Roda fora da transação, imediatamente antes de cada tentativa de gravação. */
  readonly beforeApply?: (changes: readonly EntryChange[]) => Promise<void>;
  /** Roda dentro da transação de gravação, após entradas/versões/progresso e antes do commit. */
  readonly afterEffect?: () => Promise<void>;
}

export interface RunFeeReapplyDeps {
  repo: FeeReapplyRepo;
  /** Mantido por compatibilidade de composição; a gravação atômica usa `repo.commitBatch`. */
  store: Pick<EntryStore, "applyChanges">;
  /** Vínculo atual de quem confirmou (o job refaz a autorização, como a exportação). */
  access: PanelAccessStore;
  clock: Clock;
  logger: JobLogger;
  /** Só os testes mudam isto. */
  batchSize?: number;
  /** Ganchos determinísticos só para testes. */
  hooks?: RunFeeReapplyHooks;
}

const scopeOf = (record: FeeReapplicationRecord): FeeReapplicationScope => ({
  targetKind: record.targetKind,
  targetId: record.targetId,
  from: record.from,
  to: record.to,
});

/** Prévia: conta, sem gravar, o que a reaplicação mudaria. `null` se o alvo não existe. */
export async function previewFeeReapplication(
  deps: Pick<RunFeeReapplyDeps, "repo" | "clock" | "batchSize">,
  tenantId: string,
  actorId: string,
  scope: FeeReapplicationScope,
): Promise<{
  matched: number;
  deltaNetCents: number;
  feePercentBp: number;
  feeFixedCents: number;
} | null> {
  const rate = await deps.repo.findTarget(tenantId, scope.targetKind, scope.targetId);
  if (rate === null) return null;
  const ctx = { actorId, channel: "web" as const, at: deps.clock.now() };
  const size = deps.batchSize ?? FEE_REAPPLY_BATCH_SIZE;
  let matched = 0;
  let deltaNetCents = 0;
  let after: string | null = null;
  for (;;) {
    const batch: FeeReapplyBatch = await deps.repo.loadBatch(tenantId, scope, after, size);
    if (batch.entries.length === 0) break;
    const plan = planFeeReapplication(batch.entries, batch.catalog, ctx);
    matched += plan.matched;
    deltaNetCents += plan.deltaNetCents;
    after = batch.entries[batch.entries.length - 1]?.id ?? null;
    if (batch.entries.length < size) break;
  }
  return { matched, deltaNetCents, ...rate };
}

type BatchStepResult =
  | { readonly kind: "ok" }
  | { readonly kind: "stopped"; readonly errorCode: FeeReapplyStopCode }
  | { readonly kind: "not_running" };

/**
 * Worker `fee-reapply` (F6a, RF08 e RF09 Alteração). A linha é a fonte da verdade: período, alvo e
 * taxa vista vêm dela, nunca do payload. Autor das versões = quem confirmou (o dono), canal `web`.
 * Cada lote e retry validam assinatura, autor e taxa na mesma transação que grava lançamentos,
 * versões e progresso confirmado (`repo.commitBatch`). Nunca persiste mensagem de erro nem loga
 * valor ou descrição.
 */
export function createRunFeeReapply(
  deps: RunFeeReapplyDeps,
): (payload: unknown, attempt?: FeeReapplyJobAttempt) => Promise<FeeReapplyJobOutcome> {
  const size = deps.batchSize ?? FEE_REAPPLY_BATCH_SIZE;

  /** Transição que não afetou linha: avisa (só ids e nome da operação, sem dado). */
  async function settle(done: Promise<boolean>, reapplicationId: string, op: string) {
    if (!(await done)) {
      deps.logger.warn({ reapplicationId, op }, "reaplicação: nenhuma linha afetada na transição");
    }
  }

  /** Regra efetiva do alvo no catálogo lido junto com o lote (a mesma que o plano vai usar). */
  function batchRate(record: FeeReapplicationRecord, batch: FeeReapplyBatch) {
    if (record.targetKind === "payment_method") {
      return batch.catalog.paymentMethods.get(record.targetId) ?? null;
    }
    const channel = batch.catalog.salesChannels.get(record.targetId);
    return channel ? { feePercentBp: channel.feePercentBp, feeFixedCents: 0 } : null;
  }

  /**
   * Autorização atual de quem confirmou (como a exportação, A.8-2): ainda dono ativo com
   * `catalog:manage` e a conta ainda grava (RF37). Falha fechado. Devolve `membershipId` para
   * travar o vínculo exato na transação de gravação.
   */
  async function loadAuthorMembership(record: FeeReapplicationRecord): Promise<string | null> {
    const resolution = resolvePanelContext(
      await deps.access.listPanelMemberships(record.createdBy),
      {
        tenantId: record.tenantId,
        unitId: "all",
      },
    );
    if (!resolution.ok || resolution.source !== "cookie") return null;
    const { context } = resolution;
    if (context.tenantId !== record.tenantId) return null;
    if (!can(context.actor, "catalog:manage")) return null;
    if (!accountAllows(context.accountStatus, context.actor.role).write) return null;
    if (
      deps.repo.checkAuthor &&
      !(await deps.repo.checkAuthor(record.tenantId, {
        userId: record.createdBy,
        membershipId: context.membershipId,
        clock: deps.clock,
      }))
    ) {
      return null;
    }
    return context.membershipId;
  }

  async function commitWithFallback(
    tenantId: string,
    record: FeeReapplicationRecord,
    membershipId: string,
    changes: readonly EntryChange[],
    progress: { matched: number; updated: number; skipped: number },
  ) {
    await deps.hooks?.beforeApply?.(changes);
    if (deps.repo.commitBatch) {
      return deps.repo.commitBatch(tenantId, {
        record,
        membershipId,
        changes,
        progress,
        clock: deps.clock,
        afterEffect: deps.hooks?.afterEffect,
      });
    }
    if (changes.length > 0 && !(await deps.store.applyChanges(tenantId, changes))) {
      return { outcome: "stale_entries" } as const;
    }
    if (progress.matched + progress.updated + progress.skipped > 0) {
      await settle(deps.repo.addProgress(tenantId, record.id, progress), record.id, "addProgress");
    }
    await deps.hooks?.afterEffect?.();
    return { outcome: "applied" } as const;
  }

  /** Aplica o plano + progresso atomicamente; se a guarda de versão recusar, relê e replaneja. */
  async function applyBatch(
    tenantId: string,
    record: FeeReapplicationRecord,
    membershipId: string,
    batch: FeeReapplyBatch,
  ): Promise<BatchStepResult> {
    const ctx = { actorId: record.createdBy, channel: "web" as const, at: deps.clock.now() };
    const first = planFeeReapplication(batch.entries, batch.catalog, ctx);
    const firstCommit = await commitWithFallback(tenantId, record, membershipId, first.changes, {
      matched: first.matched,
      updated: first.matched,
      skipped: first.skipped,
    });
    if (firstCommit.outcome === "applied") return { kind: "ok" };
    if (firstCommit.outcome === "stopped") {
      return { kind: "stopped", errorCode: firstCommit.errorCode };
    }
    if (firstCommit.outcome === "not_running") return { kind: "not_running" };

    // A releitura aplica o mesmo recorte do lote: quem saiu dele não é replanejado nem sobrescrito.
    const fresh = await deps.repo.loadEntries(
      tenantId,
      scopeOf(record),
      batch.entries.map((e) => e.id),
    );
    const freshRate = batchRate(record, fresh);
    if (
      freshRate === null ||
      freshRate.feePercentBp !== record.feePercentBp ||
      freshRate.feeFixedCents !== record.feeFixedCents
    ) {
      return {
        kind: "stopped",
        errorCode: freshRate === null ? "target_not_found" : "rate_changed",
      };
    }

    const left = batch.entries.length - fresh.entries.length;
    const second: FeeReapplicationPlan = planFeeReapplication(fresh.entries, fresh.catalog, ctx);
    const secondCommit = await commitWithFallback(tenantId, record, membershipId, second.changes, {
      matched: second.matched,
      updated: second.matched,
      skipped: second.skipped + left,
    });
    if (secondCommit.outcome === "applied") return { kind: "ok" };
    if (secondCommit.outcome === "stopped") {
      return { kind: "stopped", errorCode: secondCommit.errorCode };
    }
    if (secondCommit.outcome === "not_running") return { kind: "not_running" };

    // Ainda divergiu: um por vez, acoplando cada atualização ao seu progresso sob trava.
    let pendingSkipped = second.skipped + left;
    let pendingMatched = 0;
    for (const change of second.changes as EntryChange[]) {
      const single = await commitWithFallback(tenantId, record, membershipId, [change], {
        matched: 1,
        updated: 1,
        skipped: 0,
      });
      if (single.outcome === "applied") continue;
      if (single.outcome === "stale_entries") {
        pendingMatched += 1;
        pendingSkipped += 1;
        continue;
      }
      if (single.outcome === "stopped") {
        if (pendingMatched + pendingSkipped > 0) {
          await settle(
            deps.repo.addProgress(tenantId, record.id, {
              matched: pendingMatched,
              updated: 0,
              skipped: pendingSkipped,
            }),
            record.id,
            "addProgress",
          );
        }
        return { kind: "stopped", errorCode: single.errorCode };
      }
      return { kind: "not_running" };
    }
    if (pendingMatched + pendingSkipped > 0) {
      const tail = await commitWithFallback(tenantId, record, membershipId, [], {
        matched: pendingMatched,
        updated: 0,
        skipped: pendingSkipped,
      });
      if (tail.outcome === "stopped") return { kind: "stopped", errorCode: tail.errorCode };
      if (tail.outcome === "not_running") return { kind: "not_running" };
    }
    return { kind: "ok" };
  }

  async function process(
    tenantId: string,
    record: FeeReapplicationRecord,
  ): Promise<"done" | "failed"> {
    const failWith = async (code: FeeReapplyStopCode) => {
      await settle(deps.repo.markFailed(tenantId, record.id, code), record.id, "markFailed");
      return "failed" as const;
    };

    const rate = await deps.repo.findTarget(tenantId, record.targetKind, record.targetId);
    if (rate === null) return failWith("target_not_found");
    if (rate.feePercentBp !== record.feePercentBp || rate.feeFixedCents !== record.feeFixedCents) {
      return failWith("rate_changed");
    }

    const scope = scopeOf(record);
    let after: string | null = null;
    let lastMembershipId: string | null = null;
    for (;;) {
      const membershipId = await loadAuthorMembership(record);
      if (membershipId === null) return failWith("not_allowed");
      lastMembershipId = membershipId;

      const batch: FeeReapplyBatch = await deps.repo.loadBatch(tenantId, scope, after, size);
      if (batch.entries.length === 0) break;
      const current = batchRate(record, batch);
      if (
        current === null ||
        current.feePercentBp !== record.feePercentBp ||
        current.feeFixedCents !== record.feeFixedCents
      ) {
        return failWith(current === null ? "target_not_found" : "rate_changed");
      }

      await deps.hooks?.afterRead?.();

      const step = await applyBatch(tenantId, record, membershipId, batch);
      if (step.kind === "stopped") return failWith(step.errorCode);
      if (step.kind === "not_running") return "done";

      after = batch.entries[batch.entries.length - 1]?.id ?? null;
      if (batch.entries.length < size) break;
    }

    const membershipId = lastMembershipId ?? (await loadAuthorMembership(record));
    if (membershipId === null) return failWith("not_allowed");

    if (deps.repo.commitDone) {
      const done = await deps.repo.commitDone(tenantId, {
        record,
        membershipId,
        clock: deps.clock,
      });
      if (done.outcome === "stopped") return failWith(done.errorCode);
      return "done";
    }
    await settle(deps.repo.markDone(tenantId, record.id), record.id, "markDone");
    return "done";
  }

  return async (payload, attempt) => {
    const parsed = feeReapplyJobSchema.safeParse(payload);
    if (!parsed.success) {
      deps.logger.error({ issues: parsed.error.issues.length }, "job fee-reapply inválido");
      return "skipped";
    }
    const { tenantId, reapplicationId } = parsed.data;

    // Assume a linha: queued -> running. `running` é retry; terminado não se repete.
    const current = await deps.repo.get(tenantId, reapplicationId);
    if (current === null || current.tenantId !== tenantId) {
      deps.logger.info({ reapplicationId }, "reaplicação inexistente, job ignorado");
      return "skipped";
    }
    if (current.status === "queued") {
      if (!(await deps.repo.markRunning(tenantId, reapplicationId))) return "skipped";
    } else if (current.status !== "running") {
      deps.logger.info({ reapplicationId }, "reaplicação já tratada, job ignorado");
      return "skipped";
    }

    const startedAt = performance.now();
    try {
      const outcome = await process(tenantId, current);
      deps.logger.info(
        { reapplicationId, outcome, durationMs: Math.round(performance.now() - startedAt) },
        "reaplicação de taxa concluída",
      );
      return "done";
    } catch (error) {
      const lastAttempt = attempt !== undefined && attempt.retryCount >= attempt.retryLimit;
      if (lastAttempt) {
        await settle(
          deps.repo.markFailed(tenantId, reapplicationId, "job_failed"),
          reapplicationId,
          "markFailed",
        );
      }
      deps.logger.warn(
        {
          reapplicationId,
          errorName: error instanceof Error ? error.name : "UnknownError",
          lastAttempt,
        },
        lastAttempt
          ? "reaplicação falhou após todas as tentativas"
          : "erro na reaplicação, vai retentar",
      );
      throw error;
    }
  };
}

/**
 * Consumidor da DLQ de `fee-reapply`: o job esgotou as tentativas sem passar pelo caso de uso
 * (por exemplo, expirou com o worker morto). Linha `queued` ou `running` vira `failed`. Idempotente.
 */
export function createFailStuckFeeReapply(deps: {
  repo: FeeReapplyRepo;
  logger: JobLogger;
}): (payload: unknown) => Promise<FeeReapplyJobOutcome> {
  return async (payload) => {
    const parsed = feeReapplyJobSchema.safeParse(payload);
    if (!parsed.success) {
      deps.logger.error(
        { issues: parsed.error.issues.length },
        "job na DLQ de fee-reapply inválido",
      );
      return "skipped";
    }
    const { tenantId, reapplicationId } = parsed.data;
    if (!(await deps.repo.markFailed(tenantId, reapplicationId, "job_failed"))) return "skipped";
    deps.logger.warn(
      { reapplicationId, errorCode: "job_failed" },
      "reaplicação presa falhou na DLQ",
    );
    return "done";
  };
}
