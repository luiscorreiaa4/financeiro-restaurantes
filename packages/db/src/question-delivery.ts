import { and, eq, sql } from "drizzle-orm";
import { inboundMessages, pendingQuestions } from "../schema";
import type { Transaction } from "./client";

// Os nomes das tabelas vão por extenso: no `select`, o Drizzle tira a tabela das colunas
// interpoladas, e a correlação da subconsulta viraria `tenant_id = tenant_id`.

/**
 * Trava a pergunta aberta da pessoa e a mensagem que a originou. Devolve o id, ou nulo se não há.
 *
 * Uma escrita que espera a trava da linha não relê as outras tabelas (READ COMMITTED), e é nelas que
 * se vê se a pergunta saiu e se a origem ainda pode entregá-la. Por isso quem vai tirar a pergunta de
 * cena chama isto antes e avalia a condição no comando seguinte: com as duas presas, a origem não
 * volta à fila até o commit. A ordem é a de quem processa a origem: mensagem, depois pergunta.
 */
export async function lockOpenQuestion(
  tx: Transaction,
  { tenantId, userId }: { tenantId: string; userId: string },
): Promise<string | null> {
  const mine = and(
    eq(pendingQuestions.tenantId, tenantId),
    eq(pendingQuestions.userId, userId),
    eq(pendingQuestions.status, "open"),
  );
  const [current] = await tx
    .select({ id: pendingQuestions.id, originId: pendingQuestions.inboundMessageId })
    .from(pendingQuestions)
    .where(mine)
    .limit(1);
  if (!current) return null;
  await tx
    .select({ id: inboundMessages.id })
    .from(inboundMessages)
    .where(eq(inboundMessages.id, current.originId))
    .for("share");
  const [locked] = await tx
    .select({ id: pendingQuestions.id })
    .from(pendingQuestions)
    .where(and(mine, eq(pendingQuestions.id, current.id)))
    .for("update");
  return locked?.id ?? null;
}

/** A pergunta desta linha saiu para a pessoa. */
export const questionDelivered = sql<boolean>`exists (select 1 from outbound_messages sent
  where sent.tenant_id = pending_questions.tenant_id
    and sent.inbound_message_id = pending_questions.inbound_message_id
    and sent.purpose = 'question')`;

/** A origem da pergunta não chegou depois da mensagem `messageId`. */
export const notNewerThan = (messageId: string) => sql`
  (select origin.received_at from inbound_messages origin
     where origin.id = pending_questions.inbound_message_id)
  <= (select current.received_at from inbound_messages current
     where current.id = ${messageId}::uuid)`;

/**
 * A pessoa não mandou a mensagem `messageId` antes da que originou a pergunta, pelo `timestamp` da
 * Meta nas duas. Sem os dois, vale só a ordem de chegada (`notNewerThan`).
 */
export const notSentBeforeOrigin = (messageId: string) => sql`not exists (
  select 1 from inbound_messages origin
  join inbound_messages current on current.id = ${messageId}::uuid
  where origin.id = pending_questions.inbound_message_id
    and case when current.raw #>> '{message,timestamp}' ~ '^[0-9]{1,11}$'
          and origin.raw #>> '{message,timestamp}' ~ '^[0-9]{1,11}$'
        then (current.raw #>> '{message,timestamp}')::bigint
          < (origin.raw #>> '{message,timestamp}')::bigint
        else false end)`;

/**
 * A mensagem que originou a pergunta ainda pode ser retomada e entregá-la. Depois da falha
 * definitiva (ou de encerrada sem envio), o rascunho nunca perguntado não segura ninguém.
 */
export const originAlive = sql<boolean>`exists (select 1 from inbound_messages origin
  where origin.id = pending_questions.inbound_message_id
    and origin.status in ('received', 'processing'))`;

/** Folga para o `timestamp` da Meta, em segundos inteiros, contra o relógio do banco. */
const REPLY_CLOCK_TOLERANCE_SECONDS = 2;

/**
 * A pergunta já tinha saído quando a pessoa mandou a mensagem `messageId`. Vale o envio por ela e,
 * no máximo, a chegada: nunca o momento em que o worker processa.
 */
export const seenBy = (messageId: string) => sql<boolean>`exists (
  select 1 from outbound_messages sent
  join inbound_messages reply on reply.id = ${messageId}::uuid
  where sent.tenant_id = pending_questions.tenant_id
    and sent.inbound_message_id = pending_questions.inbound_message_id
    and sent.purpose = 'question'
    and sent.created_at <= least(reply.received_at,
      case when reply.raw #>> '{message,timestamp}' ~ '^[0-9]{1,11}$'
        then to_timestamp((reply.raw #>> '{message,timestamp}')::bigint)
          + make_interval(secs => ${REPLY_CLOCK_TOLERANCE_SECONDS})
      end))`;

/**
 * A mensagem `messageId` não pode tirar esta pergunta de cena: é de mensagem mais nova, ou a pessoa
 * a recebeu depois de ter mandado a sua.
 */
export const outOfReach = (messageId: string) =>
  sql<boolean>`(not coalesce(${notNewerThan(messageId)}, false)
    or (${questionDelivered} and not ${seenBy(messageId)}))`;

/**
 * A troca pedida em `messageId` pode ocupar o lugar desta pergunta: venceu ou, ao alcance dela, é
 * outra lista ou um rascunho que nunca saiu e cuja origem já não pode entregá-lo. A de lançamento ou
 * de consulta que ainda vale fica (RF15.R5 e R8).
 */
export const replaceableByChoice = (messageId: string) =>
  sql<boolean>`(pending_questions.expires_at <= now()
    or (not ${outOfReach(messageId)}
      and (pending_questions.kind = 'choice'
        or (not ${questionDelivered} and not ${originAlive}))))`;
