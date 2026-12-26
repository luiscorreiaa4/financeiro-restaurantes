import { type QueryDelivery, WhatsappQuerySchema } from "@app/core";
import { and, eq, sql } from "drizzle-orm";
import { pendingQuestions } from "../schema";
import type { Transaction } from "./client";

/**
 * Entrega pendente da resposta de uma consulta (RF20). Mora numa linha fechada de
 * `pending_questions`: não é pergunta aberta e nunca é respondida pelo usuário.
 */
export const QUERY_DELIVERY_KIND = "query_delivery";

export function queryDeliveryRow(
  tenantId: string,
  userId: string,
  inboundMessageId: string,
  { id, ...delivery }: QueryDelivery & { readonly id: string },
) {
  return {
    id,
    tenantId,
    userId,
    inboundMessageId,
    draft: { kind: QUERY_DELIVERY_KIND, ...delivery },
    question: "",
    status: "answered" as const,
    expiresAt: new Date(),
  };
}

/** Rascunho ilegível falha: nunca pode virar uma nova interpretação da mensagem. */
export function parseQueryDelivery(draft: unknown): QueryDelivery {
  const { outcome, query, today } = (draft ?? {}) as Record<string, unknown>;
  switch (outcome) {
    case "question":
      return { outcome };
    case "quota":
    case "interpret_failed":
    case "follow_up":
    case "unit_not_found":
      return { outcome };
    case "report":
    case "denied": {
      if (typeof today !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(today)) {
        throw new Error("entrega de consulta com data inválida");
      }
      const computed = { query: WhatsappQuerySchema.parse(query), today };
      return outcome === "report" ? { outcome, ...computed } : { outcome, ...computed };
    }
    default:
      throw new Error("entrega de consulta com resultado desconhecido");
  }
}

/**
 * A entrega admitida vira consulta cobrada; repetir não cobra de novo. Tipo, autor e instante saem
 * dela: conta no mês em que a vaga foi ocupada. Com `onlyIfSent`, só se o relatório saiu.
 */
export async function chargeQuery(
  tx: Transaction,
  tenantId: string,
  inboundMessageId: string,
  { onlyIfSent = false } = {},
) {
  const sent = onlyIfSent
    ? sql`and exists (select 1 from outbound_messages sent
        where sent.tenant_id = pending_questions.tenant_id
          and sent.inbound_message_id = pending_questions.inbound_message_id
          and sent.purpose = 'report')`
    : sql``;
  await tx.execute(sql`
    insert into whatsapp_queries
      (id, tenant_id, user_id, inbound_message_id, query_kind, created_at)
    select id, tenant_id, user_id, inbound_message_id, draft -> 'query' ->> 'query', created_at
      from pending_questions
     where tenant_id = ${tenantId}::uuid
       and inbound_message_id = ${inboundMessageId}::uuid
       and draft ->> 'kind' = ${QUERY_DELIVERY_KIND}
       and draft ->> 'outcome' = 'report'
       ${sent}
     limit 1
    on conflict (inbound_message_id) do nothing`);
}

/**
 * Solta a vaga da consulta desta mensagem: a resposta não vai sair, ou a admissão tem de ser refeita
 * (RF20.Obs5). Só `WhatsappQueryStore.record` a ocupa de novo.
 */
export async function markUnanswered(tx: Transaction, tenantId: string, messageId: string) {
  // Saiu antes da queda: cobra em vez de soltar, mesmo que o acesso tenha se perdido depois.
  await chargeQuery(tx, tenantId, messageId, { onlyIfSent: true });
  await tx
    .update(pendingQuestions)
    .set({ draft: sql`${pendingQuestions.draft} || '{"unanswered":true}'::jsonb` })
    .where(
      and(
        eq(pendingQuestions.tenantId, tenantId),
        eq(pendingQuestions.inboundMessageId, messageId),
        // O tipo do recibo mora no rascunho, não na coluna `kind`.
        sql`${pendingQuestions.draft} ->> 'kind' = ${QUERY_DELIVERY_KIND}`,
      ),
    );
}
