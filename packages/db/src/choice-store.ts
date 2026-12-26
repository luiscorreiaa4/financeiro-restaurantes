import {
  type ChoiceStore,
  canUseChannel,
  effectiveAccount,
  type MembershipStatus,
  type Role,
} from "@app/core";
import { and, eq, sql } from "drizzle-orm";
import { memberships, membershipUnits, pendingQuestions, units } from "../schema";
import { type Database, type Transaction, withTenant } from "./client";
import { choiceReceipts, insertCorrectionDelivery } from "./correction-delivery";
import { lockOpenQuestion, questionDelivered, replaceableByChoice } from "./question-delivery";
import { AccountAccessError, lockAccount } from "./subscription-repo";
import { isUuid } from "./uuid";

/**
 * Adaptador de `ChoiceStore` (`trocar unidade` e `trocar empresa`, DE-25): papel `app`, sempre
 * dentro de `withTenant`. A escolha mora no vínculo (`default_unit_id`, `preferred_at`); a
 * pergunta pendente de tipo `choice` só guarda a lista numerada e fecha depois do envio (DE-26).
 */
export function createChoiceStore(db: Database): ChoiceStore {
  return {
    async open(input) {
      const { tenantId, userId } = input;
      return withTenant(db, tenantId, async (tx) => {
        const current = await lockOpenQuestion(tx, input);
        if (current) {
          // Uma pergunta aberta por colaborador (RF15.R8): a substituível sai de cena. A que nunca
          // saiu vence, em vez de cancelada, para a retomada dela não ficar calada (RF19.R4).
          await tx
            .update(pendingQuestions)
            .set({
              status: sql`case when pending_questions.kind = 'clarify' and not ${questionDelivered}
                then 'expired' else 'cancelled' end`,
            })
            .where(
              and(eq(pendingQuestions.id, current), replaceableByChoice(input.inboundMessageId)),
            );
        }
        // Sobrou uma aberta, a que ainda vale ou a que entrou no caminho: o índice único recusa a
        // lista.
        const inserted = await tx
          .insert(pendingQuestions)
          .values({
            id: input.id,
            tenantId,
            userId,
            inboundMessageId: input.inboundMessageId,
            draft: input.draft,
            question: input.question,
            kind: "choice",
            expiresAt: input.expiresAt,
          })
          .onConflictDoNothing()
          .returning({ id: pendingQuestions.id });
        return inserted.length > 0;
      });
    },

    async apply({ tenantId, userId, questionId, target, chosenId, now, receipt }) {
      if (!isUuid(chosenId)) return false;
      const messageId = receipt.inboundMessageId;
      const destination = target === "unit" ? tenantId : chosenId;
      // Preferência e recibo numa transação só: a retentativa da resposta entrega o recibo e nunca
      // volta a gravar a escolha (RF19.CA03).
      return withTenant(db, tenantId, async (tx) => {
        const enter = (id: string) =>
          tx.execute(sql`select set_config('app.tenant_id', ${id}, true)`);
        // Trava na ordem dos demais escritores: assinatura, pergunta, vínculo, unidade. O contexto
        // só vai à empresa escolhida para a assinatura e o vínculo dela, e volta em seguida.
        await enter(destination);
        const readable = await lockReadable(tx, destination, now);
        await enter(tenantId);
        if (!readable) return false;

        const [open] = await tx
          .select({ id: pendingQuestions.id })
          .from(pendingQuestions)
          .where(
            and(
              eq(pendingQuestions.tenantId, tenantId),
              eq(pendingQuestions.userId, userId),
              eq(pendingQuestions.id, questionId),
              eq(pendingQuestions.status, "open"),
            ),
          )
          .for("update");
        if (!open) return false;
        const earlier = await choiceReceipts(tx, tenantId, questionId, messageId);
        if (earlier.same) return true;
        if (earlier.newer) return false;

        await enter(destination);
        const saved = await savePreference(tx, { destination, userId, target, chosenId, now });
        await enter(tenantId);
        if (!saved) return false;

        await insertCorrectionDelivery(tx, {
          tenantId,
          userId,
          messageId,
          sourceId: null,
          text: receipt.texts.chosen,
          choice: { questionId, target, chosenId, label: receipt.label, texts: receipt.texts },
        });
        return true;
      });
    },
  };
}

/** Empresa que o canal pode mostrar (RF37): ativa ou somente leitura. */
async function lockReadable(tx: Transaction, tenantId: string, now: Date) {
  try {
    const { status } = effectiveAccount(await lockAccount(tx, tenantId), now);
    return status === "active" || status === "read_only";
  } catch (error) {
    if (error instanceof AccountAccessError) return false;
    throw error;
  }
}

/**
 * Autorização e gravação sob a mesma trava: papel e situação do vínculo, unidade ativa e acesso a
 * ela não mudam entre a leitura e o commit. Roda com o contexto já na empresa de destino.
 */
async function savePreference(
  tx: Transaction,
  input: {
    destination: string;
    userId: string;
    target: "unit" | "tenant";
    chosenId: string;
    now: Date;
  },
): Promise<boolean> {
  const { destination, userId, target, chosenId, now } = input;
  const [link] = await tx
    .select({
      id: memberships.id,
      role: memberships.role,
      status: memberships.status,
      deactivatedAt: memberships.deactivatedAt,
      allUnits: memberships.allUnits,
    })
    .from(memberships)
    .where(and(eq(memberships.tenantId, destination), eq(memberships.userId, userId)))
    .for("update");
  if (
    !link ||
    !canUseChannel({
      role: link.role as Role,
      status: link.status as MembershipStatus,
      deactivatedAt: link.deactivatedAt,
    })
  )
    return false;

  if (target === "unit") {
    const [unit] = await tx
      .select({ id: units.id })
      .from(units)
      .where(
        and(eq(units.tenantId, destination), eq(units.id, chosenId), eq(units.status, "active")),
      )
      .for("share");
    if (!unit) return false;
    if (!link.allUnits) {
      const [access] = await tx
        .select({ id: membershipUnits.id })
        .from(membershipUnits)
        .where(
          and(
            eq(membershipUnits.tenantId, destination),
            eq(membershipUnits.membershipId, link.id),
            eq(membershipUnits.unitId, chosenId),
          ),
        )
        .for("share");
      if (!access) return false;
    }
  }
  const saved = await tx
    .update(memberships)
    .set(target === "unit" ? { defaultUnitId: chosenId } : { preferredAt: now })
    .where(and(eq(memberships.tenantId, destination), eq(memberships.id, link.id)))
    .returning({ id: memberships.id });
  return saved.length > 0;
}
