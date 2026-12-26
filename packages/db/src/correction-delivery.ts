import type { ChoiceReceipt } from "@app/core";
import { and, eq, sql } from "drizzle-orm";
import { inboundMessages, pendingQuestions } from "../schema";
import type { Transaction } from "./client";
import { uuidv7 } from "./uuid";

export const CORRECTION_DELIVERY = "correction_delivery";

export interface CorrectionDeliveryInput {
  readonly tenantId: string;
  readonly userId: string;
  readonly messageId: string;
  readonly sourceId: string | null;
  readonly text: string;
  readonly authorText?: string;
  readonly unitGuard?: { readonly unitIds: readonly string[]; readonly fallbackText: string };
  /** Confirmação de uma escolha: o texto certo é decidido no envio, pelo estado de então. */
  readonly choice?: Omit<ChoiceReceipt, "delivered">;
}

/**
 * Recibo do desfecho já decidido, gravado antes do envio. É fechado, como o da consulta: não ocupa
 * nem fecha a pergunta da pessoa.
 */
export async function insertCorrectionDelivery(
  tx: Transaction,
  { tenantId, userId, messageId, text, ...input }: CorrectionDeliveryInput,
) {
  const { sourceId, authorText, unitGuard, choice } = input;
  await tx.insert(pendingQuestions).values({
    id: uuidv7(),
    tenantId,
    userId,
    inboundMessageId: messageId,
    draft: {
      kind: CORRECTION_DELIVERY,
      sourceId,
      ...(authorText ? { authorText } : {}),
      ...(unitGuard ? { unitGuard } : {}),
      ...(choice ? { choice } : {}),
    },
    question: text,
    status: "answered",
    expiresAt: new Date(),
  });
}

/**
 * Recibos já gravados para a lista: `same` é o desta mensagem (só falta entregar); `newer`, o de
 * uma resposta posterior, que uma anterior não pode desfazer nem encerrar.
 */
export async function choiceReceipts(
  tx: Transaction,
  tenantId: string,
  questionId: string,
  messageId: string,
): Promise<{ same: boolean; newer: boolean }> {
  const rows = await tx
    .select({
      same: sql<boolean>`${pendingQuestions.inboundMessageId} = ${messageId}::uuid`,
      newer: sql<boolean>`(${inboundMessages.receivedAt}, ${inboundMessages.id}) > (
        select mine.received_at, mine.id from inbound_messages mine where mine.id = ${messageId}::uuid)`,
    })
    .from(pendingQuestions)
    .innerJoin(inboundMessages, eq(inboundMessages.id, pendingQuestions.inboundMessageId))
    .where(choiceReceiptsOf(tenantId, questionId));
  return { same: rows.some((row) => row.same), newer: rows.some((row) => row.newer) };
}

export const choiceReceiptsOf = (tenantId: string, questionId: string) =>
  and(
    eq(pendingQuestions.tenantId, tenantId),
    sql`${pendingQuestions.draft}->>'kind' = ${CORRECTION_DELIVERY}`,
    sql`${pendingQuestions.draft}->'choice'->>'questionId' = ${questionId}`,
  );
