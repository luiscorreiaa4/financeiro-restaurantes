import {
  accessibleUnitIds,
  ChoiceDraftSchema,
  type ChoiceReceipt,
  can,
  type DiscardedQuestion,
  decideAccountAction,
  effectiveAccount,
  type InboundRefusal,
  type MembershipStatus,
  type OutboundPurpose,
  type Role,
  senderToActor,
  type TenantConversationRepo,
} from "@app/core";
import { and, eq, gt, inArray, ne, or, sql } from "drizzle-orm";
import {
  imports,
  inboundMessages,
  memberships,
  outboundMessages,
  pendingQuestions,
  whatsappOptIns,
} from "../schema";
import { type Database, type Transaction, withTenant } from "./client";
import {
  CORRECTION_DELIVERY,
  choiceReceipts,
  choiceReceiptsOf,
  insertCorrectionDelivery,
} from "./correction-delivery";
import { confirmDelivery } from "./delivery-check";
import { findDiscardedQuestion } from "./discarded-question";
import { canReadBatch, readBatch } from "./inbound-batch";
import { terminalInbound } from "./inbound-processing-repo";
import { markUnanswered, parseQueryDelivery, QUERY_DELIVERY_KIND } from "./query-delivery";
import { notNewerThan, questionDelivered, seenBy } from "./question-delivery";
import {
  AccountAccessError,
  lockAccount,
  readAccount,
  readAccountForInbound,
} from "./subscription-repo";
import { uuidv7 } from "./uuid";

/** O que a mensagem já deixou gravado: lançamento, um lote de importação, ou nada. */
export type SavedEffect = "entries" | "import" | null;

/**
 * Lida antes do aviso de falha. A empresa só é conhecida depois da atribuição, por isso sai da
 * própria mensagem (papel `app_ingest`) e o resto roda em `withTenant`.
 */
export function createSavedEffectCheck(ingestDb: Database, appDb: Database) {
  return async (messageId: string): Promise<SavedEffect> => {
    const [message] = await ingestDb
      .select({ tenantId: inboundMessages.tenantId })
      .from(inboundMessages)
      .where(eq(inboundMessages.id, messageId));
    if (!message?.tenantId) return null;
    return withTenant(appDb, message.tenantId, async (tx) => {
      // Os lançamentos de um lote aplicado se ligam ao lote, não à mensagem.
      if ((await readBatch(tx, messageId)).length > 0) return "entries";
      const [lot] = await tx
        .select({ id: imports.id })
        .from(imports)
        .where(and(eq(imports.inboundMessageId, messageId), ne(imports.status, "failed")))
        .limit(1);
      return lot ? "import" : null;
    });
  };
}

/** O que a pessoa recebeu de uma mensagem que tirou outra pergunta de cena. */
export interface DeliveredNotice {
  readonly discarded: DiscardedQuestion;
  readonly sent: readonly { readonly purpose: string; readonly text: string }[];
}

/**
 * Lida só quando a mensagem falhou de vez tendo alguma saída. Nulo se ela não descartou pergunta ou
 * se já tem desfecho gravado: nos dois casos o que saiu é a resposta dela. O papel `app_ingest` não
 * lê perguntas, por isso o descarte e as saídas são lidos em `withTenant`.
 */
export function createDeliveredNoticeCheck(ingestDb: Database, appDb: Database) {
  return async (messageId: string): Promise<DeliveredNotice | null> => {
    const [message] = await ingestDb
      .select({
        tenantId: inboundMessages.tenantId,
        userId: inboundMessages.userId,
        terminal: sql<boolean>`coalesce(${terminalInbound}, false)`,
      })
      .from(inboundMessages)
      .where(eq(inboundMessages.id, messageId));
    if (!message?.tenantId || !message.userId || message.terminal) return null;
    const { tenantId, userId } = message;
    return withTenant(appDb, tenantId, async (tx) => {
      const discarded = await findDiscardedQuestion(tx, { tenantId, userId, messageId });
      if (!discarded) return null;
      const sent = await tx
        .select({ purpose: outboundMessages.purpose, text: outboundMessages.text })
        .from(outboundMessages)
        .where(eq(outboundMessages.inboundMessageId, messageId));
      return { discarded, sent };
    });
  };
}

/** Adaptador de `TenantConversationRepo`: papel `app`, sempre dentro de `withTenant` (regra 2). */
export function createTenantConversationRepo(db: Database): TenantConversationRepo {
  return {
    confirmDelivery: (request) => confirmDelivery(db, request),
    async decideInboundAccount(message, sender, clock) {
      const { tenantId } = sender;
      return withTenant(db, tenantId, async (tx) => {
        const snapshot = await lockAccount(tx, tenantId);
        const arrival = await readAccountForInbound(tx, tenantId, message.id);
        const [row] = await tx
          .select({ blocked: inboundMessages.writeBlocked, code: inboundMessages.error })
          .from(inboundMessages)
          .where(eq(inboundMessages.id, message.id))
          .for("update");
        const batch = await readBatch(tx, message.id);
        const saved = batch.length > 0;
        // Só a análise inicial pertence à entrega de WhatsApp. Uma versão posterior já
        // pertence ao fluxo do painel e não pode ser alterada por este job.
        const [file] =
          message.type === "document" && !saved
            ? await tx
                .select({ id: imports.id, unitId: imports.unitId })
                .from(imports)
                .where(initialImport(message.id, sender.userId))
                .for("update")
            : [];
        // O painel já assumiu o lote desta mensagem: o efeito dela existe, e não há o que barrar.
        const [taken] =
          message.type === "document" && !saved && !file
            ? await tx
                .select({ id: imports.id })
                .from(imports)
                .where(and(eq(imports.inboundMessageId, message.id), ne(imports.status, "failed")))
                .limit(1)
            : [];
        const then = arrival && effectiveAccount(arrival, message.receivedAt);
        const now = effectiveAccount(snapshot, clock.now());
        const actor = senderToActor(sender);
        const code = row?.code;
        const pending =
          code === "InboundTrial" || code === "InboundBlocked" || code === "InboundUnknown"
            ? code
            : null;
        const canRead =
          !!then &&
          [then, now].every((a) => a.status === "active" || a.status === "read_only") &&
          (!saved || (await canReadBatch(tx, sender, batch)));
        const limit = await rateLimitReceipt(tx, message.id, sender.userId);
        if (limit)
          return {
            tenantId,
            canRead,
            refusal: null,
            committed: true,
            noticePending: false,
            rateLimit: limit,
          };
        if (!pending) {
          const delivery = await correctionDelivery(tx, message.id, sender.userId);
          if (delivery) {
            const { sourceId, authorText, unitGuard, choice } = delivery.draft as {
              sourceId: unknown;
              authorText?: unknown;
              unitGuard?: { unitIds: string[]; fallbackText: string };
              choice?: Omit<ChoiceReceipt, "delivered">;
            };
            if (choice)
              return {
                tenantId,
                canRead,
                refusal: null,
                committed: true,
                noticePending: false,
                correctionNotice: null,
                choiceReceipt: {
                  ...choice,
                  delivered: await hasNotice(tx, message.id, Object.values(choice.texts)),
                },
              };
            // Perguntas de correção podem trazer descrições ou valores do lote citado.
            const source = typeof sourceId === "string" ? await readBatch(tx, sourceId) : [];
            const allowed =
              canRead &&
              (sourceId === null ||
                // Unidade inativada depois não cala a resposta sobre o que a pessoa já vê (RF04.R5).
                (source.length > 0 &&
                  (await canReadBatch(tx, sender, source, { includeInactive: true }))));
            const named = typeof authorText === "string" ? authorText : null;
            const sent =
              (await hasNotice(tx, message.id, delivery.question)) ||
              (named !== null && (await hasNotice(tx, message.id, named))) ||
              (unitGuard !== undefined &&
                (await hasNotice(tx, message.id, unitGuard.fallbackText)));
            const seesAuthor = sender.role === "owner" || sender.role === "manager";
            const accessible = accessibleUnitIds(sender);
            const lostUnit = unitGuard?.unitIds.some((id) => !accessible.includes(id));
            const text =
              unitGuard && lostUnit
                ? unitGuard.fallbackText
                : named !== null && seesAuthor
                  ? named
                  : delivery.question;
            return {
              tenantId,
              canRead,
              refusal: null,
              committed: true,
              noticePending: false,
              correctionNotice: allowed && !sent ? text : null,
              correctionSourceId: typeof sourceId === "string" ? sourceId : null,
            };
          }
        }
        let refusal: InboundRefusal | null = pending;
        if (!row || !then) refusal = "InboundUnknown";
        else if (
          !refusal &&
          (row.blocked ||
            !decideAccountAction(then, actor, "business_write").allowed ||
            !decideAccountAction(now, actor, "business_write").allowed)
        ) {
          refusal =
            then.restrictionReason === "trial_expired" || now.restrictionReason === "trial_expired"
              ? "InboundTrial"
              : "InboundBlocked";
        }
        if (
          file &&
          !refusal &&
          (!can(actor, "import:data") || !accessibleUnitIds(sender).includes(file.unitId))
        )
          refusal = "InboundBlocked";
        if (file && refusal) {
          await closeInitialImport(tx, message.id, sender.userId);
          await tx
            .update(inboundMessages)
            .set({ writeBlocked: true, error: refusal })
            .where(eq(inboundMessages.id, message.id));
          return { tenantId, refusal, canRead, committed: false, noticePending: true };
        }
        if (
          refusal &&
          !saved &&
          !taken &&
          code !== "InboundUndo" &&
          code !== "InboundEdit" &&
          !row?.blocked
        )
          await tx
            .update(inboundMessages)
            .set({ writeBlocked: true })
            .where(eq(inboundMessages.id, message.id));
        // Impedimento constatado e pergunta nunca enviada caem juntos (RF37.Obs3, DD-55(4)).
        if (refusal && (await blockUnsentDraft(tx, tenantId, sender.userId, message.id, refusal))) {
          if (!saved) {
            await tx
              .update(inboundMessages)
              .set({ writeBlocked: true, error: refusal })
              .where(
                and(eq(inboundMessages.id, message.id), eq(inboundMessages.status, "processing")),
              );
            return { tenantId, refusal, canRead, committed: false, noticePending: true };
          }
        }
        const choice =
          message.routedMembershipId && message.type === "text"
            ? await choiceDelivery(tx, message.id, sender.userId, clock.now())
            : null;
        const query = message.routedMembershipId
          ? await queryDelivery(tx, message.id, sender.userId)
          : null;
        const question = await questionState(tx, message.id, sender.userId, clock.now(), saved);
        return {
          tenantId,
          refusal,
          canRead,
          ...(choice ? { choiceDelivery: choice } : {}),
          ...(query ? { queryDelivery: query } : {}),
          ...(question ?? {}),
          committed: saved || !!file || !!taken || !!choice || !!query,
          savedEntries: saved,
          noticePending: pending !== null,
        };
      });
    },
    async closeUnattributable(message) {
      const { tenantId, userId, routedMembershipId } = message;
      // Sem a atribuição original completa não há nada desta mensagem a encerrar.
      if (!tenantId || !userId || !routedMembershipId) return;
      await withTenant(db, tenantId, async (tx) => {
        await lockAccount(tx, tenantId);
        await discardUnsentQuestion(tx, tenantId, userId, message.id);
        await markUnanswered(tx, tenantId, message.id);
        if (message.type !== "document") return;
        const closed = await closeInitialImport(tx, message.id, userId);
        if (!closed) return;
        await tx
          .update(inboundMessages)
          .set({ writeBlocked: true })
          .where(eq(inboundMessages.id, message.id));
      });
    },
    async hasNotice(tenantId, messageId, text) {
      return withTenant(db, tenantId, (tx) => hasNotice(tx, messageId, text));
    },
    async markQueryUnanswered(tenantId, messageId) {
      await withTenant(db, tenantId, (tx) => markUnanswered(tx, tenantId, messageId));
    },
    async discardUnsentQuestion({ tenantId, userId, messageId, blockedBy }) {
      await withTenant(db, tenantId, async (tx) => {
        await lockAccount(tx, tenantId);
        if (blockedBy) await blockUnsentDraft(tx, tenantId, userId, messageId, blockedBy);
        await discardUnsentQuestion(tx, tenantId, userId, messageId);
      });
    },
    async canReadCompany(tenantId, clock) {
      try {
        const account = await withTenant(db, tenantId, (tx) => readAccount(tx, tenantId));
        const { status } = effectiveAccount(account, clock.now());
        return status === "active" || status === "read_only";
      } catch (error) {
        if (error instanceof AccountAccessError) return false;
        throw error;
      }
    },
    async closeAnsweredChoice({ tenantId, userId, questionId, messageId }) {
      await withTenant(db, tenantId, async (tx) => {
        // A mesma trava do `apply`: a consulta seguinte já enxerga o recibo recém-gravado.
        const [open] = await tx
          .select({ id: pendingQuestions.id })
          .from(pendingQuestions)
          .where(
            and(
              eq(pendingQuestions.tenantId, tenantId),
              eq(pendingQuestions.userId, userId),
              eq(pendingQuestions.id, questionId),
              eq(pendingQuestions.kind, "choice"),
              eq(pendingQuestions.status, "open"),
            ),
          )
          .for("update");
        if (!open || (await choiceReceipts(tx, tenantId, questionId, messageId)).newer) return;
        await tx
          .update(pendingQuestions)
          .set({ status: "answered" })
          .where(and(eq(pendingQuestions.tenantId, tenantId), eq(pendingQuestions.id, open.id)));
      });
    },
    async discardedQuestion(input) {
      return withTenant(db, input.tenantId, (tx) => findDiscardedQuestion(tx, input));
    },
    async choiceApplied(tenantId, questionId) {
      const rows = await withTenant(db, tenantId, (tx) =>
        tx
          .select({ id: pendingQuestions.id })
          .from(pendingQuestions)
          .where(choiceReceiptsOf(tenantId, questionId))
          .limit(1),
      );
      return rows.length > 0;
    },
    async questionOpen(tenantId, questionId) {
      const rows = await withTenant(db, tenantId, (tx) =>
        tx
          .select({ id: pendingQuestions.id })
          .from(pendingQuestions)
          .where(
            and(
              eq(pendingQuestions.tenantId, tenantId),
              eq(pendingQuestions.id, questionId),
              eq(pendingQuestions.status, "open"),
            ),
          )
          .limit(1),
      );
      return rows.length > 0;
    },
    async unitsAtArrival({ tenantId, membershipId, receivedAt, arrivalSnapshot }) {
      if (arrivalSnapshot === null) return [];
      // `received_at` chega em milissegundos; a visibilidade continua barrando o que veio depois.
      const { rows } = await withTenant(db, tenantId, (tx) =>
        tx.execute<{
          unit: { id: string; name: string; aliases: string[]; status: "active" | "inactive" };
          linked: boolean;
        }>(sql`
          with facts as (
            select distinct on (h.unit_id, h.membership_id) h.unit_id, h.membership_id, h.snapshot
            from subscription_routing h
            where h.tenant_id=${tenantId} and h.unit_id is not null
              and (h.membership_id is null or h.membership_id=${membershipId})
              and h.valid_from<${receivedAt.toISOString()}::timestamptz + interval '1 millisecond'
              and pg_visible_in_snapshot(h.recorded_xid::xid8, ${arrivalSnapshot}::pg_snapshot)
            order by h.unit_id, h.membership_id, h.ordinal desc
          )
          select u.snapshot as unit, coalesce(l.snapshot->>'linked'='true', false) as linked
          from facts u
          left join facts l on l.unit_id=u.unit_id and l.membership_id is not null
          where u.membership_id is null
          order by u.unit_id`),
      );
      return rows.map((row) => ({ ...row.unit, linked: row.linked }));
    },
    async prepareRateLimit({ tenantId, userId, messageId, notify }) {
      await withTenant(db, tenantId, async (tx) => {
        const [message] = await tx
          .update(inboundMessages)
          .set({ writeBlocked: true, error: "InboundLimited" })
          .where(
            and(
              eq(inboundMessages.id, messageId),
              eq(inboundMessages.userId, userId),
              eq(inboundMessages.status, "processing"),
            ),
          )
          .returning({ id: inboundMessages.id });
        if (!message || (await rateLimitReceipt(tx, messageId, userId))) return;
        // O recibo sobrevive à conclusão, que limpa o código da mensagem.
        await tx.insert(pendingQuestions).values({
          id: uuidv7(),
          tenantId,
          userId,
          inboundMessageId: messageId,
          draft: { kind: RATE_LIMIT, notify },
          question: "",
          status: "answered",
          expiresAt: new Date(),
        });
      });
    },
    async prepareCorrectionNotice(input) {
      const { tenantId, userId, messageId, sourceId, text, authorText, unitGuard } = input;
      await withTenant(db, tenantId, async (tx) => {
        const [message] = await tx
          .select({ id: inboundMessages.id })
          .from(inboundMessages)
          .where(
            and(
              eq(inboundMessages.id, messageId),
              eq(inboundMessages.userId, userId),
              eq(inboundMessages.status, "processing"),
            ),
          )
          .for("update");
        if (!message || (await correctionDelivery(tx, messageId, userId))) return;
        await insertCorrectionDelivery(tx, {
          tenantId,
          userId,
          messageId,
          sourceId,
          text,
          authorText,
          unitGuard,
        });
      });
    },
    async prepareRefusal(tenantId, messageId, code, text) {
      return withTenant(db, tenantId, async (tx) => {
        const [message] = await tx
          .update(inboundMessages)
          .set({ writeBlocked: true, error: code })
          .where(and(eq(inboundMessages.id, messageId), eq(inboundMessages.status, "processing")))
          .returning({ userId: inboundMessages.userId });
        if (!message) return false;
        if (message.userId) await discardUnsentQuestion(tx, tenantId, message.userId, messageId);
        return !(await hasNotice(tx, messageId, text));
      });
    },
    async recordOptIn({ tenantId, userId, inboundMessageId }) {
      return withTenant(db, tenantId, async (tx) => {
        const rows = await tx
          .insert(whatsappOptIns)
          .values({ id: uuidv7(), tenantId, userId, source: "first_message", inboundMessageId })
          .onConflictDoNothing()
          .returning({ id: whatsappOptIns.id });
        // CONVIDADO vira ATIVO na primeira mensagem (RF05.R8, CA07); desativado não volta.
        await tx
          .update(memberships)
          .set({ status: "active" })
          .where(
            and(
              eq(memberships.tenantId, tenantId),
              eq(memberships.userId, userId),
              eq(memberships.status, "invited"),
            ),
          );
        return rows.length > 0;
      });
    },

    async membershipFactsWhenSent(tenantId, userId, outboundMessageId) {
      const { rows } = await withTenant(db, tenantId, (tx) =>
        tx.execute<{
          membership_id: string;
          status: MembershipStatus;
          role: Role;
          deactivated_at: string | null;
        }>(sql`
          select membership_id,snapshot->>'status' as status,snapshot->>'role' as role,
            snapshot->>'deactivatedAt' as deactivated_at
          from (
            select distinct on (h.membership_id) h.membership_id,h.user_id,h.snapshot
            from subscription_routing h
            join outbound_messages o on o.id=${outboundMessageId} and o.tenant_id=h.tenant_id
            where h.tenant_id=${tenantId} and h.membership_id is not null and h.unit_id is null
              and h.valid_from<=o.created_at
            order by h.membership_id,h.ordinal desc
          ) latest where user_id=${userId}`),
      );
      return rows.map((row) => ({
        membershipId: row.membership_id,
        status: row.status,
        role: row.role,
        deactivatedAt: row.deactivated_at === null ? null : new Date(row.deactivated_at),
      }));
    },

    async findReplyTarget(tenantId, waMessageId) {
      const [row] = await withTenant(db, tenantId, (tx) =>
        tx
          .select({
            outboundMessageId: outboundMessages.id,
            inboundMessageId: outboundMessages.inboundMessageId,
            purpose: outboundMessages.purpose,
          })
          .from(outboundMessages)
          .where(
            and(
              eq(outboundMessages.tenantId, tenantId),
              eq(outboundMessages.waMessageId, waMessageId),
            ),
          )
          .limit(1),
      );
      return row ? { ...row, purpose: row.purpose as OutboundPurpose } : null;
    },

    async hasPendingQuestion({ tenantId, userId, messageId, now }) {
      const rows = await withTenant(db, tenantId, (tx) =>
        tx
          .select({ id: pendingQuestions.id })
          .from(pendingQuestions)
          .where(
            and(
              eq(pendingQuestions.tenantId, tenantId),
              eq(pendingQuestions.userId, userId),
              eq(pendingQuestions.status, "open"),
              gt(pendingQuestions.expiresAt, now),
              notNewerThan(messageId),
              // A lista nunca enviada segue para o tratador, que a descarta.
              or(
                seenBy(messageId),
                and(eq(pendingQuestions.kind, "choice"), sql`not ${questionDelivered}`),
                and(eq(pendingQuestions.inboundMessageId, messageId), questionDelivered),
              ),
            ),
          )
          .limit(1),
      );
      return rows.length > 0;
    },
  };
}

/** O lote que esta entrega de WhatsApp criou e o painel ainda não assumiu. */
const initialImport = (messageId: string, userId: string) =>
  and(
    eq(imports.inboundMessageId, messageId),
    eq(imports.source, "whatsapp"),
    eq(imports.createdBy, userId),
    eq(imports.version, 1),
    eq(imports.status, "analyzing"),
  );

async function closeInitialImport(tx: Transaction, messageId: string, userId: string) {
  const rows = await tx
    .update(imports)
    .set({ status: "failed", errorCode: "not_allowed", version: 2 })
    .where(initialImport(messageId, userId))
    .returning({ id: imports.id });
  return rows.length > 0;
}

const RATE_LIMIT = "rate_limit";
async function rateLimitReceipt(tx: Transaction, messageId: string, userId: string) {
  const [row] = await tx
    .select({ draft: pendingQuestions.draft })
    .from(pendingQuestions)
    .where(
      and(
        eq(pendingQuestions.inboundMessageId, messageId),
        eq(pendingQuestions.userId, userId),
        sql`${pendingQuestions.draft}->>'kind' = ${RATE_LIMIT}`,
      ),
    )
    .limit(1);
  return row ? { notify: (row.draft as { notify?: unknown }).notify === true } : null;
}

async function correctionDelivery(tx: Transaction, messageId: string, userId: string) {
  const [row] = await tx
    .select({ draft: pendingQuestions.draft, question: pendingQuestions.question })
    .from(pendingQuestions)
    .where(
      and(
        eq(pendingQuestions.inboundMessageId, messageId),
        eq(pendingQuestions.userId, userId),
        eq(pendingQuestions.status, "answered"),
        sql`${pendingQuestions.draft}->>'kind' = ${CORRECTION_DELIVERY}`,
      ),
    )
    .limit(1);
  return row;
}

async function queryDelivery(tx: Transaction, messageId: string, userId: string) {
  const [row] = await tx
    .select({ draft: pendingQuestions.draft })
    .from(pendingQuestions)
    .where(
      and(
        eq(pendingQuestions.inboundMessageId, messageId),
        eq(pendingQuestions.userId, userId),
        sql`${pendingQuestions.draft}->>'kind' = ${QUERY_DELIVERY_KIND}`,
      ),
    )
    .limit(1);
  return row ? parseQueryDelivery(row.draft) : null;
}

async function choiceDelivery(tx: Transaction, messageId: string, userId: string, now: Date) {
  const [choice] = await tx
    .select({
      id: pendingQuestions.id,
      status: pendingQuestions.status,
      expiresAt: pendingQuestions.expiresAt,
      draft: pendingQuestions.draft,
    })
    .from(pendingQuestions)
    .where(
      and(
        eq(pendingQuestions.inboundMessageId, messageId),
        eq(pendingQuestions.userId, userId),
        eq(pendingQuestions.kind, "choice"),
      ),
    )
    .limit(1);
  if (!choice) return null;
  const draft = ChoiceDraftSchema.safeParse(choice.draft);
  if (!draft.success || choice.status !== "open" || choice.expiresAt <= now)
    return "complete" as const;
  const [sent] = await tx
    .select({ id: outboundMessages.id })
    .from(outboundMessages)
    .where(
      and(
        eq(outboundMessages.inboundMessageId, messageId),
        eq(outboundMessages.purpose, "question"),
      ),
    )
    .limit(1);
  return sent ? ("complete" as const) : { ...draft.data, questionId: choice.id };
}

async function questionState(
  tx: Transaction,
  messageId: string,
  userId: string,
  now: Date,
  saved: boolean,
) {
  const rows = await tx
    .select({
      status: pendingQuestions.status,
      expiresAt: pendingQuestions.expiresAt,
      question: pendingQuestions.question,
      blockedBy: sql<InboundRefusal | null>`${pendingQuestions.draft}->>'blockedBy'`,
      entryDraft: sql<boolean>`${pendingQuestions.kind} = 'clarify'
        and ${pendingQuestions.draft}->>'kind' is distinct from 'query'`,
    })
    .from(pendingQuestions)
    .where(
      and(eq(pendingQuestions.inboundMessageId, messageId), eq(pendingQuestions.userId, userId)),
    );
  if (rows.length === 0) return null;
  const open = rows.find((row) => row.status === "open" && row.expiresAt > now);
  const blockedBy = rows.find((row) => row.blockedBy)?.blockedBy;
  if (!open && blockedBy) return { question: "blocked" as const, blockedBy };
  // Cancelamento é sempre comunicado a quem pediu; o resto pode ter saído de cena sem aviso.
  if (!open && rows.some((row) => row.status === "cancelled"))
    return { question: "closed" as const };
  const sent = await tx
    .select({ purpose: outboundMessages.purpose })
    .from(outboundMessages)
    .where(eq(outboundMessages.inboundMessageId, messageId));
  // Lote gravado cujo restante venceu ou foi substituído sem nunca ser perguntado.
  const neverAsked = !sent.some((row) => row.purpose === "question");
  // Vencimento natural não muda o estado da linha: o prazo conta do mesmo jeito.
  const lapsed = (r: (typeof rows)[number]) =>
    r.status === "expired" || (r.status === "open" && r.expiresAt <= now);
  if (!open && saved && neverAsked && rows.some((r) => r.entryDraft && lapsed(r)))
    return { question: "superseded" as const };
  if (open)
    return {
      question: "open" as const,
      openQuestion: { text: open.question, sent: sent.some((row) => row.purpose === "question") },
    };
  return { question: sent.length > 0 ? ("closed" as const) : ("unanswered" as const) };
}

/**
 * Descarta o rascunho de lançamento que a mensagem abriu e nunca saiu, guardando o motivo para a
 * retentativa avisar. Pergunta de consulta vale em somente leitura e a lista tem caminho próprio.
 */
async function blockUnsentDraft(
  tx: Transaction,
  tenantId: string,
  userId: string,
  messageId: string,
  code: InboundRefusal,
) {
  const rows = await tx
    .update(pendingQuestions)
    .set({
      status: "cancelled",
      draft: sql`${pendingQuestions.draft} || jsonb_build_object('blockedBy', ${code}::text)`,
    })
    .where(
      and(
        eq(pendingQuestions.tenantId, tenantId),
        eq(pendingQuestions.userId, userId),
        eq(pendingQuestions.inboundMessageId, messageId),
        eq(pendingQuestions.status, "open"),
        eq(pendingQuestions.kind, "clarify"),
        sql`${pendingQuestions.draft}->>'kind' is distinct from 'query'`,
        sql`not ${questionDelivered}`,
      ),
    )
    .returning({ id: pendingQuestions.id });
  return rows.length > 0;
}

/** Recusada a mensagem, a pergunta que ela abriu e nunca saiu não pode receber resposta. */
async function discardUnsentQuestion(
  tx: Transaction,
  tenantId: string,
  userId: string,
  messageId: string,
) {
  await tx
    .update(pendingQuestions)
    .set({ status: "cancelled" })
    .where(
      and(
        eq(pendingQuestions.tenantId, tenantId),
        eq(pendingQuestions.userId, userId),
        eq(pendingQuestions.inboundMessageId, messageId),
        eq(pendingQuestions.status, "open"),
        sql`not ${questionDelivered}`,
      ),
    );
}

async function hasNotice(tx: Transaction, messageId: string, text?: string | string[]) {
  const [sent] = await tx
    .select({ id: outboundMessages.id })
    .from(outboundMessages)
    .where(
      and(
        eq(outboundMessages.inboundMessageId, messageId),
        eq(outboundMessages.purpose, "notice"),
        text === undefined ? undefined : inArray(outboundMessages.text, [text].flat()),
      ),
    )
    .limit(1);
  return !!sent;
}
