import type { ClaimedInboundMessage, InboundMessageType, InboundProcessingRepo } from "@app/core";
import { and, eq, inArray, sql } from "drizzle-orm";
import { inboundMessages } from "../schema";
import type { Database } from "./client";

/**
 * Adaptador de `InboundProcessingRepo`. Como o `createInboundIngestRepo`, recebe um `Database`
 * com o papel `app_ingest`: na E4 a mensagem ainda não tem tenant. A E5 passa a atribuí-lo.
 */
export function createInboundProcessingRepo(db: Database): InboundProcessingRepo {
  return {
    async claim(id): Promise<ClaimedInboundMessage | null> {
      const [row] = await db
        .update(inboundMessages)
        .set({ status: "processing", updatedAt: sql`now()` })
        .where(and(eq(inboundMessages.id, id), inArray(inboundMessages.status, CLAIMABLE)))
        .returning({
          id: inboundMessages.id,
          receivedAt: inboundMessages.receivedAt,
          arrivalUserId: inboundMessages.arrivalUserId,
          arrivalSnapshot: inboundMessages.arrivalSnapshot,
          tenantId: inboundMessages.tenantId,
          userId: inboundMessages.userId,
          routedMembershipId: inboundMessages.routedMembershipId,
          writeBlocked: inboundMessages.writeBlocked,
          processingCode: inboundMessages.error,
          waMessageId: inboundMessages.waMessageId,
          waId: inboundMessages.waId,
          waUserId: inboundMessages.waUserId,
          type: inboundMessages.type,
          text: inboundMessages.text,
          // `context.id` do webhook: a mensagem que o usuário citou ao responder.
          replyToWaMessageId: sql<string | null>`${inboundMessages.raw} #>> '{message,context,id}'`,
          // Áudio, imagem e documento: o id da mídia e a legenda vêm no pedaço `message` do payload.
          mediaId: sql<
            string | null
          >`coalesce(${inboundMessages.raw} #>> '{message,audio,id}', ${inboundMessages.raw} #>> '{message,image,id}', ${inboundMessages.raw} #>> '{message,document,id}')`,
          mediaMimeType: sql<
            string | null
          >`coalesce(${inboundMessages.raw} #>> '{message,audio,mime_type}', ${inboundMessages.raw} #>> '{message,image,mime_type}', ${inboundMessages.raw} #>> '{message,document,mime_type}')`,
          mediaCaption: sql<
            string | null
          >`coalesce(${inboundMessages.raw} #>> '{message,image,caption}', ${inboundMessages.raw} #>> '{message,document,caption}')`,
          mediaFileName: sql<
            string | null
          >`${inboundMessages.raw} #>> '{message,document,filename}'`,
        });
      if (!row) return null;
      const { mediaId, mediaMimeType, mediaCaption, mediaFileName, ...rest } = row;
      return {
        ...rest,
        type: row.type as InboundMessageType,
        media:
          mediaId === null
            ? null
            : {
                id: mediaId,
                mimeType: mediaMimeType,
                caption: mediaCaption,
                fileName: mediaFileName,
              },
      };
    },

    async markProcessed(id) {
      const rows = await db
        .update(inboundMessages)
        .set({ status: "processed", error: null, updatedAt: sql`now()` })
        .where(and(eq(inboundMessages.id, id), eq(inboundMessages.status, "processing")))
        .returning({ id: inboundMessages.id });
      return rows.length > 0;
    },

    async markFailed(id, errorCode) {
      // A rota pode ter confirmado o efeito depois do claim, inclusive se markProcessed caiu.
      const [row] = await db
        .update(inboundMessages)
        .set({
          status: "failed",
          error: sql`case when ${terminalInbound} then error else ${errorCode} end`,
          updatedAt: sql`now()`,
        })
        .where(and(eq(inboundMessages.id, id), inArray(inboundMessages.status, CLAIMABLE)))
        .returning({
          delivered: sql<boolean>`coalesce(${terminalInbound},false) or exists (
          select 1 from outbound_messages where inbound_message_id = ${id}::uuid
        )`,
        });
      return row?.delivered ? "delivery" : !!row;
    },
  };
}

const CLAIMABLE = ["received", "processing"];

/** Efeito ou impedimento já gravado. Só a conclusão de processamento limpa o código. */
export const terminalInbound = sql`error in ('InboundUndo','InboundEdit')
  or (write_blocked and error in
    ('InboundTrial','InboundBlocked','InboundUnknown','InboundLimited','InboundAmbiguous'))`;
