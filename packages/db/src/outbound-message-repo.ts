import type { OutboundPurpose } from "@app/core";
import { and, asc, eq, gt } from "drizzle-orm";
import { outboundMessages } from "../schema";
import { type Database, withTenant } from "./client";
import { chargeQuery } from "./query-delivery";
import { uuidv7 } from "./uuid";

export interface NewOutboundMessage {
  readonly waMessageId: string;
  /** E.164 sem o "+" (formato `wa_id` da Meta). */
  readonly toWaId: string;
  readonly text: string;
  readonly purpose: OutboundPurpose;
  readonly tenantId: string | null;
  readonly inboundMessageId: string | null;
  readonly repliedToWaMessageId: string | null;
}

export interface StoredOutboundMessage {
  readonly waMessageId: string;
  readonly text: string;
  readonly purpose: OutboundPurpose;
  readonly createdAt: Date;
}

/**
 * Registro das mensagens que enviamos (papel `app_ingest`, porque a resposta a um número
 * desconhecido não tem tenant). Hoje alimenta o `DevMessageSender` e o chat de
 * desenvolvimento; o envio real (E10) grava aqui também, para a correção por reply.
 *
 * O relatório de uma consulta é gravado junto com a cobrança dela, numa transação do papel `app`:
 * ou as duas linhas existem, ou nenhuma (RF20.Obs5). No envio real o transporte vem antes: se este
 * registro falhar depois, a pessoa recebeu e não há saída nem cobrança. A retentativa reenvia; sem
 * outra tentativa, a consulta entregue não conta.
 */
export interface OutboundMessageRepo {
  save(message: NewOutboundMessage): Promise<void>;
  /** Mensagens para `toWaId` gravadas depois de `since`, da mais antiga para a mais nova. */
  listSince(toWaId: string, since: Date): Promise<readonly StoredOutboundMessage[]>;
}

export function createOutboundMessageRepo(dbs: {
  ingest: Database;
  app: Database;
}): OutboundMessageRepo {
  const { ingest: db, app } = dbs;
  return {
    async save(message) {
      const row = { id: uuidv7(), ...message };
      const { tenantId, inboundMessageId, purpose } = message;
      // Sem empresa ou sem origem não há o que cobrar, mas a saída não se perde.
      if (purpose !== "report" || tenantId === null || inboundMessageId === null) {
        await db.insert(outboundMessages).values(row);
        return;
      }
      await withTenant(app, tenantId, async (tx) => {
        await tx.insert(outboundMessages).values(row);
        await chargeQuery(tx, tenantId, inboundMessageId);
      });
    },

    async listSince(toWaId, since) {
      const rows = await db
        .select({
          waMessageId: outboundMessages.waMessageId,
          text: outboundMessages.text,
          purpose: outboundMessages.purpose,
          createdAt: outboundMessages.createdAt,
        })
        .from(outboundMessages)
        .where(and(eq(outboundMessages.toWaId, toWaId), gt(outboundMessages.createdAt, since)))
        .orderBy(asc(outboundMessages.createdAt), asc(outboundMessages.id));
      return rows.map((row) => ({ ...row, purpose: row.purpose as OutboundPurpose }));
    },
  };
}
