import {
  type InboundSenderRepo,
  isWithinServiceWindow,
  SERVICE_WINDOW_MS,
  userMessageSentAt,
} from "@app/core";
import { and, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import { inboundMessages } from "../schema";
import type { Database } from "./client";
import { terminalInbound } from "./inbound-processing-repo";

/**
 * Adaptador de `InboundSenderRepo` (papel `app_ingest`). A atribuição é um `UPDATE` guardado:
 * só preenche mensagem ainda sem dono, ou confirma o mesmo dono. Repetir (retry do job) é
 * inofensivo, e uma mensagem nunca troca de tenant.
 */
export function createInboundSenderRepo(db: Database): InboundSenderRepo {
  return {
    async blockUnresolved(id, code = "InboundUnknown") {
      const [row] = await db
        .update(inboundMessages)
        .set({
          writeBlocked: true,
          error: sql`case when ${terminalInbound} then error else ${code} end`,
        })
        .where(and(eq(inboundMessages.id, id), eq(inboundMessages.status, "processing")))
        .returning({
          notify: sql<boolean>`not exists (
          select 1 from outbound_messages where inbound_message_id = ${id}::uuid
            and tenant_id is null and purpose='notice'
        )`,
        });
      return row?.notify ?? false;
    },
    async lastUserMessageAt(phoneCandidates, now) {
      // `wa_id` é o número sem o "+" (E.164).
      const numbers = phoneCandidates.map((phone) => phone.replace(/^\+/, ""));
      if (numbers.length === 0) return null;
      // O envio nunca passa da chegada: só o que chegou dentro da janela pode mantê-la aberta.
      const rows = await db
        .select({
          receivedAt: inboundMessages.receivedAt,
          type: sql<string | null>`${inboundMessages.raw} #>> '{message,type}'`,
          timestamp: sql<string | null>`${inboundMessages.raw} #>> '{message,timestamp}'`,
        })
        .from(inboundMessages)
        .where(
          and(
            inArray(inboundMessages.waId, numbers),
            gt(inboundMessages.receivedAt, new Date(now.getTime() - SERVICE_WINDOW_MS)),
          ),
        );
      let last: Date | null = null;
      for (const row of rows) {
        const sent = userMessageSentAt(row, row.receivedAt);
        if (sent && isWithinServiceWindow(sent, now) && (!last || sent > last)) last = sent;
      }
      return last;
    },
    async assignSender(inboundMessageId, sender) {
      const rows = await db
        .update(inboundMessages)
        .set({
          tenantId: sender.tenantId,
          userId: sender.userId,
          routedMembershipId: sender.membershipId,
          updatedAt: sql`now()`,
        })
        .where(
          and(
            eq(inboundMessages.id, inboundMessageId),
            or(isNull(inboundMessages.userId), eq(inboundMessages.userId, sender.userId)),
            sender.membershipId
              ? and(
                  eq(inboundMessages.arrivalUserId, sender.userId),
                  or(
                    isNull(inboundMessages.routedMembershipId),
                    eq(inboundMessages.routedMembershipId, sender.membershipId),
                  ),
                )
              : undefined,
            or(isNull(inboundMessages.tenantId), eq(inboundMessages.tenantId, sender.tenantId)),
          ),
        )
        .returning({ id: inboundMessages.id });
      return rows.length > 0;
    },
  };
}
