import type { DiscardedQuestion } from "@app/core";
import { and, eq, sql } from "drizzle-orm";
import { pendingQuestions } from "../schema";
import type { Transaction } from "./client";
import { choiceReceiptsOf } from "./correction-delivery";

/**
 * O aviso "Deixei de lado…" devido por uma mensagem (RF15.R6). Mora no rascunho da pergunta que ela
 * tirou de cena, gravado na transação que a fechou: ou as duas coisas valem, ou nenhuma.
 */
export const discardedDraft = ({
  messageId,
  descriptions,
  scope,
}: Pick<DiscardedQuestion, "descriptions" | "scope"> & { messageId: string | null }) =>
  sql`${pendingQuestions.draft} || ${JSON.stringify({
    discarded: { by: messageId, descriptions, scope },
  })}::jsonb`;

export async function findDiscardedQuestion(
  tx: Transaction,
  { tenantId, userId, messageId }: { tenantId: string; userId: string; messageId: string },
): Promise<DiscardedQuestion | null> {
  const [row] = await tx
    .select({
      id: pendingQuestions.id,
      kind: pendingQuestions.kind,
      discarded: sql<{
        descriptions: string[];
        scope: string;
      }>`${pendingQuestions.draft}->'discarded'`,
    })
    .from(pendingQuestions)
    .where(
      and(
        eq(pendingQuestions.tenantId, tenantId),
        eq(pendingQuestions.userId, userId),
        sql`${pendingQuestions.draft}->'discarded'->>'by' = ${messageId}`,
      ),
    )
    .limit(1);
  if (!row) return null;
  const { descriptions, scope } = row.discarded;
  const receipts = await tx
    .select({ id: pendingQuestions.id })
    .from(pendingQuestions)
    .where(choiceReceiptsOf(tenantId, row.id))
    .limit(1);
  return {
    kind: row.kind as DiscardedQuestion["kind"],
    descriptions,
    scope,
    applied: receipts.length > 0,
  };
}
