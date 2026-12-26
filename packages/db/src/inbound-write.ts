import {
  accessibleUnitIds,
  can,
  decideAccountAction,
  type EntryChange,
  effectiveAccount,
  type InboundRefusal,
  type InboundWrite,
  normalizeBrazilianPhone,
  senderToActor,
} from "@app/core";
import { and, eq } from "drizzle-orm";
import { categories, inboundMessages, users } from "../schema";
import { assertWritableIn } from "./account-write";
import { type Database, type Transaction, withTenant } from "./client";
import {
  AccountAccessError,
  lockAccount,
  readAccount,
  readAccountForInbound,
} from "./subscription-repo";

/** Só é lançado após o commit da recusa. Não há escrita de negócio neste caminho. */
export class InboundWriteDenied extends Error {
  constructor(readonly code: InboundRefusal) {
    super(code);
    this.name = "InboundWriteDenied";
  }
}

/** A pergunta respondida perdeu a validade antes do commit: a resposta será lida sozinha. */
export class StalePendingQuestionError extends Error {
  constructor() {
    super("a pergunta respondida já não vale");
    this.name = "StalePendingQuestionError";
  }
}

/** Corrida entre dois consumidores da mesma correção ou do mesmo desfazer. */
export class InboundChangeCommitted extends Error {
  constructor(readonly operation: "InboundUndo" | "InboundEdit") {
    super(operation);
  }
}

export async function withInboundWrite<T>(
  db: Database,
  tenantId: string,
  proof: InboundWrite | undefined,
  changes: readonly EntryChange[],
  write: (tx: Transaction) => Promise<T>,
  onDenied?: (tx: Transaction) => Promise<void>,
): Promise<T> {
  if (!proof) return withTenant(db, tenantId, write);
  const { messageId, sender, clock } = proof;
  const result = await withTenant(db, tenantId, async (tx) => {
    let refusal: InboundRefusal | null = null;
    try {
      const snapshot = await lockAccount(tx, tenantId);
      const [message] = await tx
        .select({
          userId: inboundMessages.userId,
          routedMembershipId: inboundMessages.routedMembershipId,
          status: inboundMessages.status,
          receivedAt: inboundMessages.receivedAt,
          waId: inboundMessages.waId,
          writeBlocked: inboundMessages.writeBlocked,
          error: inboundMessages.error,
        })
        .from(inboundMessages)
        .where(eq(inboundMessages.id, messageId))
        .for("update");
      if (
        message?.status !== "processing" ||
        message.userId !== sender.userId ||
        message.routedMembershipId !== sender.membershipId ||
        message.writeBlocked
      )
        throw new AccountAccessError("forbidden");
      if (message.error === "InboundUndo" || message.error === "InboundEdit")
        throw new InboundChangeCommitted(message.error);
      const arrival = await readAccountForInbound(tx, tenantId, messageId);
      // O vínculo inclui inativas para leitura histórica. A autoridade de escrita
      // relida sob a trava só inclui as ativas, inclusive para comparar o escopo.
      const accessible = accessibleUnitIds(sender);
      const activeIds = sender.tenantUnits
        .filter((unit) => unit.status === "active" && accessible.includes(unit.id))
        .map((unit) => unit.id);
      const expected = senderToActor({ ...sender, unitIds: activeIds });
      if (
        !arrival ||
        !decideAccountAction(
          effectiveAccount(arrival, message.receivedAt),
          expected,
          "business_write",
        ).allowed
      )
        throw new AccountAccessError("forbidden");
      const [person] = await tx
        .select({ phone: users.phoneE164 })
        .from(users)
        .where(eq(users.id, sender.userId));
      const phone = message.waId ? normalizeBrazilianPhone(message.waId) : null;
      if (!person?.phone || !phone?.ok || !phone.value.lookupCandidates.includes(person.phone))
        throw new AccountAccessError("forbidden");
      const unitIds = new Set(changes.map((c) => c.entry.unitId));
      if (!unitIds.size) unitIds.add(proof.unitId ?? activeIds[0] ?? "");
      for (const unitId of [...unitIds].sort()) {
        if (!activeIds.includes(unitId)) throw new AccountAccessError("forbidden");
        await assertWritableIn(
          tx,
          tenantId,
          { kind: "channel", membershipId: sender.membershipId, userId: sender.userId, unitId },
          "business_write",
          clock,
          expected,
        );
      }
      for (const { entry, version } of changes) {
        const [category] = entry.categoryId
          ? await tx
              .select({ sensitive: categories.isSensitive })
              .from(categories)
              .where(eq(categories.id, entry.categoryId))
          : [];
        if (
          !can(
            expected,
            version.version === 1
              ? "entry:create"
              : entry.deletedAt
                ? "entry:delete"
                : "entry:edit",
            {
              unitId: entry.unitId,
              isOwnEntry: entry.createdBy === sender.userId,
              categoryIsSensitive: entry.categoryId !== null && category?.sensitive !== false,
            },
          )
        )
          throw new AccountAccessError("forbidden");
      }
      // O INSERT/UPDATE ainda pode esperar uma trava de recurso. Se o prazo passar
      // nessa espera, desfazemos o negócio, preservando a recusa e o custo real.
      const value = await tx.transaction(async (nested) => {
        const output = await write(nested);
        const final = decideAccountAction(
          effectiveAccount(snapshot, clock.now()),
          expected,
          "business_write",
        );
        if (!final.allowed) throw new AccountAccessError(final.reason);
        return output;
      });
      return { ok: true, value } as const;
    } catch (error) {
      if (!(error instanceof AccountAccessError)) throw error;
      refusal =
        error.reason === "read_only" &&
        effectiveAccount(await readAccount(tx, tenantId), clock.now()).restrictionReason ===
          "trial_expired"
          ? "InboundTrial"
          : "InboundBlocked";
    }
    await tx
      .update(inboundMessages)
      .set({ writeBlocked: true, error: refusal })
      .where(and(eq(inboundMessages.id, messageId), eq(inboundMessages.status, "processing")));
    await onDenied?.(tx);
    return { ok: false, refusal } as const;
  });
  if (!result.ok) throw new InboundWriteDenied(result.refusal);
  return result.value;
}
