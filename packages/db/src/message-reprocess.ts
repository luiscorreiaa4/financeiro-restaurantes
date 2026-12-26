import { and, eq, notExists, sql } from "drizzle-orm";
import { entries, imports, inboundMessages } from "../schema";
import { type Database, withTenant } from "./client";
import { terminalInbound } from "./inbound-processing-repo";
import { createInternalAuditStore } from "./internal-audit-store";
import { markUnanswered } from "./query-delivery";
import { isUuid } from "./uuid";

export type RequeueResult =
  | {
      kind: "requeued";
      /** Chave da fila (`singletonKey`) do job que o chamador precisa enfileirar. */
      waMessageId: string;
      tenantId: string | null;
      /** Código curto do erro de antes, para `revertRequeue` se o envio à fila falhar. */
      previousError: string | null;
    }
  | { kind: "not_found" | "not_failed" | "has_entries" };

/** Desfaz a transação da trilha quando o requeue não aconteceu (nada foi decidido pelo banco). */
class NotRequeued extends Error {
  constructor(readonly outcome: "not_found" | "not_failed" | "has_entries") {
    super(outcome);
    this.name = "NotRequeued";
  }
}

/**
 * Reprocessar mensagem com falha (RF38, C13, C23). Três papéis, cada um no que já podia:
 * - `ingest` (`app_ingest`, o do worker): lê o estado e a chave `wa_message_id` e escreve o
 *   estado de uma mensagem sem empresa; `app_internal` não tem UPDATE nem lê essa coluna;
 * - `app` sob `withTenant`: lê `entries` e escreve o estado da mensagem de uma empresa, na mesma
 *   transação do guarda de lançamento; `app_internal` não lê `entries` sem autorização do dono;
 * - `internal` (`app_internal`): a trilha `message.reprocess`.
 *
 * Papéis diferentes são transações diferentes, então a ordem é: abre a transação da trilha, grava a
 * trilha, faz o UPDATE condicional e só então confirma a trilha. Se o UPDATE não mudou a linha, a
 * trilha é desfeita (nada foi reprocessado); se a trilha não grava, o UPDATE nem começa; se a
 * confirmação da trilha falha depois do UPDATE, o estado volta a `failed` (compensação).
 */
export function createMessageReprocessAdmin(dbs: {
  internal: Database;
  ingest: Database;
  app: Database;
}) {
  const { internal, ingest, app } = dbs;

  /** Sem conteúdo: só o que decide o requeue. */
  async function readState(id: string) {
    const [row] = await ingest
      .select({
        tenantId: inboundMessages.tenantId,
        waMessageId: inboundMessages.waMessageId,
        status: inboundMessages.status,
        error: inboundMessages.error,
      })
      .from(inboundMessages)
      .where(eq(inboundMessages.id, id));
    return row ?? null;
  }

  // Só a entrega do aviso ficou pendente. O código sobrevive ao reenfileiramento da F10.
  const requeued = {
    status: "received",
    error: sql`case when ${terminalInbound} then error end`,
    updatedAt: sql`now()`,
  } as const;

  /** `received` só se ainda `failed` e sem lançamento ligado; a mensagem sem empresa não tem. */
  async function updateRow(id: string, tenantId: string | null) {
    if (tenantId === null) {
      const rows = await ingest
        .update(inboundMessages)
        .set(requeued)
        .where(and(eq(inboundMessages.id, id), eq(inboundMessages.status, "failed")))
        .returning({ id: inboundMessages.id });
      return rows.length > 0 ? "requeued" : "not_failed";
    }
    return withTenant(app, tenantId, async (tx) => {
      // O FOR UPDATE espera quem está gravando lançamento para esta mensagem (a chave
      // estrangeira trava a linha); o UPDATE seguinte já enxerga o que ele confirmou.
      await tx
        .select({ id: inboundMessages.id })
        .from(inboundMessages)
        .where(eq(inboundMessages.id, id))
        .for("update");
      const rows = await tx
        .update(inboundMessages)
        .set(requeued)
        .where(
          and(
            eq(inboundMessages.id, id),
            eq(inboundMessages.status, "failed"),
            notExists(
              tx.select({ one: sql`1` }).from(entries).where(eq(entries.inboundMessageId, id)),
            ),
            // Lote já aplicado pelo painel: os lançamentos se ligam à mensagem pelo lote.
            notExists(
              tx
                .select({ one: sql`1` })
                .from(entries)
                .innerJoin(imports, eq(imports.id, entries.importId))
                .where(eq(imports.inboundMessageId, id)),
            ),
          ),
        )
        .returning({ id: inboundMessages.id });
      if (rows.length > 0) {
        // A vaga da consulta foi perdida na falha: só a nova admissão a ocupa, não a entrega antiga.
        await markUnanswered(tx, tenantId, id);
        return "requeued" as const;
      }
      const [current] = await tx
        .select({ status: inboundMessages.status })
        .from(inboundMessages)
        .where(eq(inboundMessages.id, id));
      return current?.status === "failed" ? ("has_entries" as const) : ("not_failed" as const);
    });
  }

  async function revertRequeue(id: string, previousError: string | null): Promise<boolean> {
    if (!isUuid(id)) return false;
    const rows = await ingest
      .update(inboundMessages)
      .set({ status: "failed", error: previousError, updatedAt: sql`now()` })
      .where(and(eq(inboundMessages.id, id), eq(inboundMessages.status, "received")))
      .returning({ id: inboundMessages.id });
    return rows.length > 0;
  }

  return {
    /**
     * `failed` → `received` com o erro limpo (a data de recebimento não muda). Quem recebe
     * `requeued` precisa enfileirar o job; nos demais casos nada mudou e nada foi registrado.
     */
    async requeueFailed(id: string, actorUserId: string): Promise<RequeueResult> {
      if (!isUuid(id)) return { kind: "not_found" };
      let applied = false;
      let previousError: string | null = null;
      try {
        return await internal.transaction(async (tx) => {
          // Serializa por mensagem: o segundo clique espera e já encontra o estado novo.
          await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`reprocess:${id}`}))`);
          const state = await readState(id);
          if (state === null) return { kind: "not_found" };
          if (state.status !== "failed") return { kind: "not_failed" };
          // Trilha antes do UPDATE: sem trilha gravada, o requeue não acontece.
          await createInternalAuditStore(tx).record({
            actorUserId,
            action: "message.reprocess",
            tenantId: state.tenantId,
            target: id,
          });
          const outcome = await updateRow(id, state.tenantId);
          if (outcome !== "requeued") throw new NotRequeued(outcome);
          applied = true;
          previousError = state.error;
          return {
            kind: "requeued",
            waMessageId: state.waMessageId,
            tenantId: state.tenantId,
            previousError: state.error,
          };
        });
      } catch (error) {
        if (error instanceof NotRequeued) return { kind: error.outcome };
        // A trilha não foi confirmada, mas o UPDATE já valeu: devolve a mensagem a `failed`.
        if (applied) await revertRequeue(id, previousError);
        throw error;
      }
    },

    /** Compensação: `received` (recém-reenfileirada) volta a `failed` com o erro de antes. */
    revertRequeue,
  };
}
