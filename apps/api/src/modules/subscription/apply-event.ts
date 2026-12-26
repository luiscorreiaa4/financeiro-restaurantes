import { isDeepStrictEqual } from "node:util";
import {
  type AccountSnapshot,
  daysBefore,
  effectiveAccount,
  type PaidPlan,
  planDirection,
  planExcess,
  quotePlan,
} from "@app/core";
import {
  AccountAccessError,
  subscriptionCommands as commands,
  subscriptionEffects as effects,
  subscriptionEvents as events,
  subscriptionInvoices as invoices,
  lockAccount,
  memberships,
  subscriptionQuotes as quotes,
  readAccount,
  subscriptions,
  type Transaction,
  tenants,
  usageIn,
  uuidv7,
  withTenant,
} from "@app/db";
import { and, desc, eq, gt, isNull, max, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import {
  type BillingDeps,
  type BillingEvent,
  billingEventSchema,
  businessDay,
  QUOTE_TTL_MS,
} from "./billing-gateway";

export type EventOutcome = "applied" | "superseded" | "duplicate" | "gap" | "invalid" | "conflict";
type Subscription = typeof subscriptions.$inferSelect;
type Command = typeof commands.$inferSelect;
type PlanEvent = Extract<BillingEvent, { kind: "planConfirmed" }>;
export const scheduledSchema = z.strictObject({
  commandId: z.uuid(),
  effectiveOn: z.iso.date(),
  nextBillingOn: z.iso.date(),
});
export const incrementVersion = sql`${subscriptions.version}+1`;
export async function subscriptionIn(tx: Transaction, tenantId: string) {
  const [row] = await tx.select().from(subscriptions).where(eq(subscriptions.tenantId, tenantId));
  if (!row) throw new Error("subscription_missing");
  return row;
}
export async function commandIn(tx: Transaction, tenantId: string, id: string) {
  const [row] = await tx
    .select()
    .from(commands)
    .where(and(eq(commands.tenantId, tenantId), eq(commands.id, id)));
  return row;
}
export { usageIn } from "@app/db";

/**
 * Termos aceitos no pedido (valor, plano, ciclo, unidades e vigência). Valem até o fim do contrato:
 * um catálogo publicado depois não muda a obrigação de quem já contratou.
 */
async function acceptedQuote(tx: Transaction, s: Subscription, command: Command) {
  if (!command.quoteId) return null;
  const [quote] = await tx
    .select()
    .from(quotes)
    .where(
      and(
        eq(quotes.tenantId, s.tenantId),
        eq(quotes.id, command.quoteId),
        eq(quotes.userId, command.userId),
      ),
    );
  return quote?.version === command.expectedVersion ? quote : null;
}
/** Uso contra as unidades aceitas e os tetos de hoje do plano. Teto não definido (P03) não restringe. */
async function acceptedExcess(
  tx: Transaction,
  quote: typeof quotes.$inferSelect,
  deps: BillingDeps,
) {
  const usage = await usageIn(tx, quote.tenantId);
  const { maxUnits, maxUsers } = deps.catalog.plans[quote.plan as PaidPlan];
  const { excessUnits, excessUsers } = planExcess(usage, {
    contractedUnits: quote.contractedUnits,
    maxUnits: maxUnits ?? quote.contractedUnits,
    maxUsers: maxUsers ?? usage.countedUsers,
  });
  return excessUnits > 0 || excessUsers > 0;
}
/** Só no registro do pedido: a cotação precisa ser a do catálogo e do uso de agora. */
export async function offerIn(
  tx: Transaction,
  s: Subscription,
  command: Command,
  snapshot: AccountSnapshot,
  deps: BillingDeps,
) {
  const quote = await acceptedQuote(tx, s, command);
  if (quote?.catalogVersion !== deps.catalog.version) return null;
  const selection = z
    .strictObject({
      plan: z.enum(["essential", "professional", "founder"]),
      billingCycle: z.enum(["monthly", "annual"]),
    })
    .safeParse({ plan: quote.plan, billingCycle: quote.billingCycle });
  if (!selection.success) return null;
  const result = quotePlan(
    {
      ...selection.data,
      contractedUnits: quote.contractedUnits,
      founderEligible: s.founderEligible,
      current: snapshot.billing.kind === "contract" ? snapshot.billing : null,
      usage: await usageIn(tx, s.tenantId),
    },
    deps.catalog,
  );
  if (
    !result.ok ||
    result.value.totalCents !== quote.totalCents ||
    result.value.discountCents !== quote.discountCents
  )
    return null;
  return { quote, ...result.value };
}
export async function remindOwners(
  tx: Transaction,
  tenantId: string,
  generation: string,
  milestone: string,
  now: Date,
) {
  const owners = await tx
    .select({ recipientId: memberships.userId })
    .from(memberships)
    .where(
      and(
        eq(memberships.tenantId, tenantId),
        eq(memberships.role, "owner"),
        eq(memberships.status, "active"),
        isNull(memberships.deactivatedAt),
      ),
    );
  if (owners.length)
    await tx
      .insert(effects)
      .values(
        owners.map(({ recipientId }) => ({
          id: uuidv7(),
          tenantId,
          generation,
          recipientId,
          action: "billing_notice",
          milestone,
          dueAt: now,
        })),
      )
      .onConflictDoNothing();
}

/** Reprojetar com a fatura exigível mais antiga, sem apagar restrições de origem desconhecida. */
export async function projectIn(tx: Transaction, tenantId: string, now: Date) {
  const snapshot = await readAccount(tx, tenantId);
  const account = effectiveAccount(snapshot, now);
  if (account.status === "canceled" || account.status === "closed") return account;
  if (
    snapshot.status !== account.status ||
    snapshot.restrictionReason !== account.restrictionReason
  ) {
    await tx
      .update(subscriptions)
      .set({ restrictionReason: account.restrictionReason, version: incrementVersion })
      .where(eq(subscriptions.tenantId, tenantId));
    await tx.update(tenants).set({ status: account.status }).where(eq(tenants.id, tenantId));
  }
  if (
    snapshot.billing.kind === "contract" &&
    snapshot.billing.oldestOpenDueOn &&
    (account.paymentStatus === "pending" || account.paymentStatus === "overdue")
  ) {
    const due = snapshot.billing.oldestOpenDueOn;
    const [invoice] = await tx
      .select({ id: invoices.id })
      .from(invoices)
      .where(
        and(eq(invoices.tenantId, tenantId), eq(invoices.dueOn, due), eq(invoices.status, "open")),
      )
      .orderBy(invoices.id)
      .limit(1);
    if (invoice) {
      const day = daysBefore(due, businessDay(now));
      await remindOwners(tx, tenantId, invoice.id, day >= 8 ? "D8" : day === 7 ? "D7" : "D1", now);
    }
  }
  return account;
}

async function activate(tx: Transaction, quote: typeof quotes.$inferSelect, nextBillingOn: string) {
  await tx
    .update(subscriptions)
    .set({
      billingKind: "contract",
      billingCycle: quote.billingCycle,
      contractedUnits: quote.contractedUnits,
      nextBillingOn,
      scheduledChange: null,
    })
    .where(eq(subscriptions.tenantId, quote.tenantId));
  await tx.update(tenants).set({ plan: quote.plan }).where(eq(tenants.id, quote.tenantId));
}
/** Uma mudança confirmada, mas não ativada, preserva sua causa técnica de retirada. */
export async function discardScheduled(
  tx: Transaction,
  tenantId: string,
  commandId: string,
  reason: "capacity_exceeded" | "canceled",
  now: Date,
) {
  const [discarded] = await tx
    .update(commands)
    .set({ status: "failed" })
    .where(
      and(
        eq(commands.tenantId, tenantId),
        eq(commands.id, commandId),
        eq(commands.action, "changePlan"),
        eq(commands.status, "applied"),
      ),
    )
    .returning({ id: commands.id });
  if (!discarded) throw new Error("invalid_scheduled_change");
  await tx.insert(effects).values({
    id: uuidv7(),
    tenantId,
    generation: commandId,
    commandId,
    action: "billing_reduction_discarded",
    milestone: reason,
    dueAt: now,
    completedAt: now,
  });
}

export async function settleScheduled(
  tx: Transaction,
  s: Subscription,
  snapshot: AccountSnapshot,
  now: Date,
  deps: BillingDeps,
) {
  if (!s.scheduledChange || s.cancellationId || snapshot.status === "closed") return;
  const change = scheduledSchema.parse(s.scheduledChange);
  if (change.effectiveOn > businessDay(now)) return;
  const cmd = await commandIn(tx, s.tenantId, change.commandId);
  if (cmd?.status !== "applied" || change.effectiveOn !== s.nextBillingOn)
    throw new Error("invalid_scheduled_change");
  const quote = await acceptedQuote(tx, s, cmd);
  if (!quote || quote.effectiveOn > change.effectiveOn) throw new Error("invalid_scheduled_quote");
  if (await acceptedExcess(tx, quote, deps)) {
    await tx
      .update(subscriptions)
      .set({ scheduledChange: null })
      .where(eq(subscriptions.tenantId, s.tenantId));
    await discardScheduled(tx, s.tenantId, cmd.id, "capacity_exceeded", now);
    await remindOwners(tx, s.tenantId, cmd.id, "capacity_exceeded", now);
  } else await activate(tx, quote, change.nextBillingOn);
  await tx
    .update(subscriptions)
    .set({ version: incrementVersion })
    .where(eq(subscriptions.tenantId, s.tenantId));
}

/**
 * O registro só aceita vigência na virada do ciclo (redução) ou no dia da cotação (as demais). No dia
 * da própria virada as duas coincidem, e decide a comparação de direitos. Nulo: não dá para saber.
 */
function isReduction(
  quote: typeof quotes.$inferSelect,
  snapshot: AccountSnapshot,
  deps: BillingDeps,
): boolean | null {
  if (snapshot.billing.kind !== "contract") return false;
  const quotedOn = businessDay(new Date(quote.expiresAt.getTime() - QUOTE_TTL_MS));
  if (quote.effectiveOn !== quotedOn) return true;
  const direction = planDirection(
    {
      plan: quote.plan as PaidPlan,
      contractedUnits: quote.contractedUnits,
      current: snapshot.billing,
    },
    deps.catalog,
  );
  return direction === null ? null : direction === "downgrade";
}

async function confirmPlan(
  tx: Transaction,
  s: Subscription,
  snapshot: AccountSnapshot,
  cmd: Command,
  event: PlanEvent,
  now: Date,
  deps: BillingDeps,
  superseded: boolean,
): Promise<boolean | "superseded"> {
  const quote = await acceptedQuote(tx, s, cmd);
  if (!quote) return false;
  if (
    event.plan !== quote.plan ||
    event.billingCycle !== quote.billingCycle ||
    event.contractedUnits !== quote.contractedUnits ||
    event.nextBillingOn <= quote.effectiveOn
  )
    return false;
  if (superseded && cmd.status === "failed") return "superseded";
  if (cmd.status !== "pending" || s.cancellationId || s.scheduledChange) return false;
  const reduction = isReduction(quote, snapshot, deps);
  if (reduction === null) return false;
  if (reduction) {
    // Uma renovação emitida entre o pedido e a confirmação já cobrou o ciclo: a redução passa para
    // a virada seguinte (RF37, Alteração).
    const turn = s.nextBillingOn;
    if (!turn || quote.effectiveOn > turn) return false;
    const nextTurnKnown = event.nextBillingOn > turn;
    await tx
      .update(subscriptions)
      .set({
        scheduledChange: {
          commandId: cmd.id,
          effectiveOn: turn,
          nextBillingOn: nextTurnKnown ? event.nextBillingOn : turn,
        },
      })
      .where(eq(subscriptions.tenantId, s.tenantId));
  } else {
    if (quote.effectiveOn > businessDay(now) || (await acceptedExcess(tx, quote, deps)))
      return false;
    await activate(tx, quote, event.nextBillingOn);
  }
  await tx.update(commands).set({ status: "applied" }).where(eq(commands.id, cmd.id));
  return true;
}

/** Apenas confirmações ativadas. Redução pendente não vigora e retirada/recusada é failed. */
async function activeContractId(tx: Transaction, s: Subscription) {
  const pending = s.scheduledChange ? scheduledSchema.parse(s.scheduledChange).commandId : null;
  const [active] = await tx
    .select({ id: commands.id })
    .from(events)
    .innerJoin(
      commands,
      and(eq(commands.id, events.commandId), eq(commands.tenantId, events.tenantId)),
    )
    .where(
      and(
        eq(events.tenantId, s.tenantId),
        eq(events.kind, "planConfirmed"),
        eq(commands.action, "changePlan"),
        eq(commands.status, "applied"),
        pending ? ne(commands.id, pending) : undefined,
      ),
    )
    .orderBy(desc(events.sequence))
    .limit(1);
  return active?.id;
}

async function applyFact(
  tx: Transaction,
  s: Subscription,
  snapshot: AccountSnapshot,
  cmd: Command,
  event: BillingEvent,
  now: Date,
  deps: BillingDeps,
): Promise<boolean | "superseded"> {
  const { tenantId } = s;
  if (cmd.expectedVersion >= s.version || snapshot.status === "closed") return false;
  if ("cancellationId" in event) {
    // A reversão já consumiu esta geração antes do ACK do cancelamento.
    // Não aceitar outra referência nem um segundo ACK com nova identidade.
    if (
      event.kind === "cancelConfirmed" &&
      cmd.action === "cancel" &&
      cmd.status === "failed" &&
      cmd.cancellationId === event.cancellationId
    ) {
      const [reversed] = await tx
        .select({ id: commands.id })
        .from(commands)
        .where(
          and(
            eq(commands.tenantId, tenantId),
            eq(commands.cancellationId, event.cancellationId),
            eq(commands.action, "reverse"),
            eq(commands.status, "applied"),
            gt(commands.expectedVersion, cmd.expectedVersion),
          ),
        )
        .limit(1);
      const [ack] = await tx
        .select({ id: events.id })
        .from(events)
        .where(and(eq(events.commandId, cmd.id), sql`${events.details}->>'kind'='cancelConfirmed'`))
        .limit(1);
      return reversed && !ack ? "superseded" : false;
    }
    if (
      !s.cancellationId ||
      event.cancellationId !== s.cancellationId ||
      cmd.cancellationId !== s.cancellationId ||
      snapshot.status !== "canceled" ||
      cmd.status !== "pending"
    )
      return false;
    if (event.kind === "reverseConfirmed") {
      // Mesmo sem o ACK do cancelamento, a geração já tem um início local.
      if (cmd.action !== "reverse" || !s.canceledAt || new Date(event.occurredAt) < s.canceledAt)
        return false;
      await tx
        .update(commands)
        .set({ status: "failed" })
        .where(
          and(
            eq(commands.action, "cancel"),
            eq(commands.cancellationId, s.cancellationId),
            eq(commands.status, "pending"),
          ),
        );
      await tx
        .update(subscriptions)
        .set({
          canceledAt: null,
          canceledBy: null,
          cancellationId: null,
          cancellationReason: null,
          cancellationText: null,
        })
        .where(eq(subscriptions.tenantId, tenantId));
      await tx.update(tenants).set({ status: "active" }).where(eq(tenants.id, tenantId));
    } else if (cmd.action !== "cancel") return false;
    await tx.update(commands).set({ status: "applied" }).where(eq(commands.id, cmd.id));
    return true;
  }
  const canceled = Boolean(s.cancellationId) || snapshot.status === "canceled";
  // A reversão preserva o contrato. A geração da dívida vem da sua emissão,
  // não da data do comando que contratou o plano.
  const [reversal] = await tx
    .select({ sequence: events.sequence, at: events.occurredAt })
    .from(events)
    .innerJoin(
      commands,
      and(eq(commands.id, events.commandId), eq(commands.tenantId, events.tenantId)),
    )
    .where(
      and(
        eq(commands.tenantId, tenantId),
        eq(commands.action, "reverse"),
        eq(events.kind, "reverseConfirmed"),
        eq(commands.status, "applied"),
        gt(commands.expectedVersion, cmd.expectedVersion),
      ),
    )
    .orderBy(desc(events.sequence))
    .limit(1);
  const superseded = canceled || Boolean(reversal);
  if (cmd.status === "failed" && !superseded && event.kind !== "invoiceIssued") return false;
  if (event.kind === "planConfirmed")
    return confirmPlan(tx, s, snapshot, cmd, event, now, deps, superseded);
  const [invoice] = await tx
    .select()
    .from(invoices)
    .where(and(eq(invoices.tenantId, tenantId), eq(invoices.invoiceRef, event.invoiceRef)));
  if (event.kind === "invoiceIssued") {
    if (
      invoice ||
      cmd.action !== "changePlan" ||
      event.dueOn < event.issuedOn ||
      event.issuedOn > businessDay(new Date(event.occurredAt))
    )
      return false;
    const quote = await acceptedQuote(tx, s, cmd);
    if (!quote || quote.totalCents !== event.amountCents || event.issuedOn < quote.effectiveOn)
      return false;
    if (cmd.status === "failed" && !superseded) {
      const [discarded] = await tx
        .select({ id: effects.id })
        .from(effects)
        .where(
          and(
            eq(effects.tenantId, tenantId),
            eq(effects.commandId, cmd.id),
            eq(effects.action, "billing_reduction_discarded"),
          ),
        );
      return discarded ? "superseded" : false;
    }
    if (
      canceled ||
      (reversal &&
        (event.issuedOn < businessDay(reversal.at) || new Date(event.occurredAt) < reversal.at))
    )
      return "superseded";
    if (snapshot.billing.kind === "contract") {
      const active = await activeContractId(tx, s);
      if (!active) return false;
      if (active !== cmd.id)
        return cmd.status === "applied" || cmd.status === "failed" ? "superseded" : false;
    } else if (snapshot.billing.kind !== "pending" || cmd.status !== "pending") return false;
    if (
      snapshot.billing.kind === "contract" &&
      (cmd.status !== "applied" ||
        snapshot.billing.plan !== quote.plan ||
        s.billingCycle !== quote.billingCycle ||
        s.contractedUnits !== quote.contractedUnits)
    )
      return false;
    // A referência e a data de emissão não identificam a obrigação. A próxima
    // emissão exige nova virada confirmada pelo adaptador.
    const [prior] = await tx
      .select({ id: events.id })
      .from(events)
      .where(and(eq(events.commandId, cmd.id), eq(events.kind, "invoiceIssued")));
    if (prior || (s.nextBillingOn && event.issuedOn >= s.nextBillingOn)) {
      if (
        !s.nextBillingOn ||
        event.issuedOn < s.nextBillingOn ||
        !event.nextBillingOn ||
        event.nextBillingOn <= event.issuedOn ||
        s.scheduledChange
      )
        return false;
      await tx
        .update(subscriptions)
        .set({ nextBillingOn: event.nextBillingOn })
        .where(eq(subscriptions.tenantId, tenantId));
    } else if (event.nextBillingOn && event.nextBillingOn !== s.nextBillingOn) return false;
    await tx.insert(invoices).values({
      id: uuidv7(),
      tenantId,
      invoiceRef: event.invoiceRef,
      amountCents: event.amountCents,
      dueOn: event.dueOn,
      issuedOn: event.issuedOn,
      plan: quote.plan,
      billingCycle: quote.billingCycle,
    });
    return true;
  }
  if (invoice?.status !== "open" || invoice.amountCents !== event.amountCents) return false;
  // A fatura aberta atravessa a reversão (RF37.Obs5), e a quitação dela também (RF37.R3). Só a
  // falha de uma cobrança anterior fica sem efeito.
  const outdated = event.kind === "paymentFailed" ? reversal : undefined;
  if (cmd.action === "regularize") {
    if (cmd.invoiceId !== invoice.id || (cmd.status !== "pending" && !superseded)) return false;
    if (outdated) return "superseded";
  } else {
    const [source] = await tx
      .select({ sequence: events.sequence })
      .from(events)
      .where(
        and(
          eq(events.commandId, cmd.id),
          eq(events.kind, "invoiceIssued"),
          sql`${events.details}->>'invoiceRef' = ${invoice.invoiceRef}`,
        ),
      );
    if (!source) return false;
    if (outdated && source.sequence < outdated.sequence) return "superseded";
  }
  // Em cancelamento vigente a quitação vale para a dívida, sem reabrir acesso.
  if (event.kind === "paymentConfirmed") {
    await tx
      .update(invoices)
      .set({ status: "paid", paidAt: new Date(event.occurredAt) })
      .where(eq(invoices.id, invoice.id));
    await tx
      .update(commands)
      .set({ status: "applied", nextAction: null })
      .where(and(eq(commands.invoiceId, invoice.id), eq(commands.status, "pending")));
  }
  return true;
}

const disputeAt = (tenantId: string, sequence: number) =>
  and(
    eq(effects.tenantId, tenantId),
    eq(effects.action, "billing_dispute"),
    eq(effects.milestone, String(sequence)),
    isNull(effects.completedAt),
  );

async function disputePositions(tx: Transaction, s: Subscription, sequences: number[], now: Date) {
  const pending = [...new Set(sequences)].filter((sequence) => sequence > s.lastSequence);
  if (!pending.length) return;
  await tx
    .insert(effects)
    .values(
      pending.map((sequence) => ({
        id: uuidv7(),
        tenantId: s.tenantId,
        generation: s.id,
        action: "billing_dispute",
        milestone: String(sequence),
        dueAt: now,
      })),
    )
    .onConflictDoNothing();
}

async function pendingEvents(tx: Transaction, s: Subscription) {
  const pending = await tx
    .select({ milestone: effects.milestone })
    .from(effects)
    .where(
      and(
        eq(effects.tenantId, s.tenantId),
        eq(effects.action, "billing_gap"),
        isNull(effects.completedAt),
      ),
    );
  return pending
    .map((row) => billingEventSchema.parse(JSON.parse(row.milestone)))
    .filter((event) => event.sequence > s.lastSequence);
}

async function applyEventIn(
  tx: Transaction,
  deps: BillingDeps,
  event: BillingEvent,
  source: "delivery" | "reconciliation",
): Promise<EventOutcome> {
  const { tenantId, sequence, providerEventId, commandId } = event;
  const snapshot = await lockAccount(tx, tenantId).catch((error: unknown) => {
    if (error instanceof AccountAccessError) return null;
    throw error;
  });
  if (!snapshot) return "conflict";
  const now = deps.clock.now();
  const s = await subscriptionIn(tx, tenantId);
  if (s.subscriptionRef !== event.subscriptionRef) return "conflict";
  const existing = await tx
    .select()
    .from(events)
    .where(
      and(
        eq(events.tenantId, tenantId),
        or(eq(events.providerEventId, providerEventId), eq(events.sequence, sequence)),
      ),
    );
  // Uma entrega pode usar a sequência de um fato e a identidade de uma lacuna
  // (ou vice-versa). Conferir ambos sob a trava antes de descartar o conflito.
  const matches = (await pendingEvents(tx, s)).filter(
    (e) => e.sequence === sequence || e.providerEventId === providerEventId,
  );
  if (existing.length === 1 && isDeepStrictEqual(existing[0]?.details, event)) return "duplicate";
  const collisions = matches.filter((e) => !isDeepStrictEqual(e, event));
  if (collisions.length) {
    await disputePositions(tx, s, [sequence, ...collisions.map((e) => e.sequence)], now);
    if (source === "delivery") return "conflict";
  }
  if (existing.length || sequence <= s.lastSequence || new Date(event.occurredAt) > now)
    return "conflict";
  if (source === "delivery") {
    const [disputed] = await tx
      .select({ id: effects.id })
      .from(effects)
      .where(disputeAt(tenantId, sequence));
    if (disputed) return "conflict";
  }
  const cmd = await commandIn(tx, tenantId, commandId);
  if (!cmd) return "conflict";
  if (sequence > s.lastSequence + 1) {
    // O índice imutável de fatos só recebe sequências aplicadas. A pendência retém apenas
    // o evento normalizado (estrito e limitado), nunca o corpo do provedor nem dados no job.
    const milestone = JSON.stringify(event);
    if (matches.length) return collisions.length ? "conflict" : "gap";
    await tx.insert(effects).values({
      id: uuidv7(),
      tenantId,
      generation: s.id,
      action: "billing_gap",
      commandId,
      milestone,
      dueAt: now,
    });
    return "gap";
  }
  // Um ACK superado consome sequência, mas não muda a referência temporal.
  const [latest] = await tx
    .select({ at: max(events.occurredAt) })
    .from(events)
    .where(and(eq(events.tenantId, tenantId), ne(events.kind, "superseded")));
  const lateAck =
    event.kind === "cancelConfirmed" && cmd.action === "cancel" && cmd.status === "failed";
  if (!lateAck && latest?.at && latest.at > new Date(event.occurredAt)) return "conflict";
  // Um webhook pode chegar antes da varredura de meia-noite. Revalidar
  // a redução vencida antes de escolher a obrigação que vigora nesta emissão.
  const checkCycle = event.kind === "invoiceIssued" && s.scheduledChange !== null;
  if (checkCycle) await settleScheduled(tx, s, snapshot, now, deps);
  const currentCommand = checkCycle ? await commandIn(tx, tenantId, commandId) : cmd;
  if (!currentCommand) return "conflict";
  const result = await applyFact(
    tx,
    checkCycle ? await subscriptionIn(tx, tenantId) : s,
    checkCycle ? await readAccount(tx, tenantId) : snapshot,
    currentCommand,
    event,
    now,
    deps,
  );
  if (!result) return "conflict";
  await tx.insert(events).values({
    id: uuidv7(),
    tenantId,
    providerEventId,
    sequence,
    // A ocorrência sem efeito continua deduplicável pelos detalhes originais,
    // mas não é fonte de obrigação, pagamento ou contrato.
    kind: result === "superseded" ? "superseded" : event.kind,
    occurredAt: new Date(event.occurredAt),
    commandId,
    details: event,
  });
  await tx
    .update(subscriptions)
    .set({ lastSequence: sequence, version: incrementVersion, reconcileAt: now })
    .where(eq(subscriptions.tenantId, tenantId));
  if (result === "superseded") return result;
  await settleScheduled(
    tx,
    await subscriptionIn(tx, tenantId),
    await readAccount(tx, tenantId),
    now,
    deps,
  );
  await projectIn(tx, tenantId, now);
  return "applied";
}

export function createApplyBillingEvent(deps: BillingDeps) {
  return async function applyBillingEvent(input: unknown): Promise<EventOutcome> {
    const parsed = billingEventSchema.safeParse(input);
    if (!parsed.success) return "invalid";
    const outcome = await withTenant(deps.appDb, parsed.data.tenantId, (tx) =>
      applyEventIn(tx, deps, parsed.data, "delivery"),
    );
    if (outcome === "conflict")
      deps.logger.warn({ code: "billing_event_conflict" }, "Evento comercial isolado");
    return outcome;
  };
}

// Todas as variantes compartilham o mesmo envelope. A leitura parcial serve
// exclusivamente para detectar disputas, mesmo se o restante do fato for inválido.
const fields = billingEventSchema.options[0].shape;
const remotePosition = z.object({
  tenantId: fields.tenantId,
  subscriptionRef: fields.subscriptionRef,
  sequence: fields.sequence,
  providerEventId: fields.providerEventId.optional().catch(undefined),
});

function groupRemoteEvents(
  deps: BillingDeps,
  tenantId: string,
  ref: string,
  remote: readonly BillingEvent[],
) {
  const positions = new Map<number, BillingEvent | null>();
  const identities = new Map<string, Set<number>>();
  for (const input of remote) {
    const envelope = remotePosition.safeParse(input);
    if (
      !envelope.success ||
      envelope.data.tenantId !== tenantId ||
      envelope.data.subscriptionRef !== ref
    ) {
      deps.logger.warn({ code: "billing_invalid_event" }, "Evento comercial inválido");
      continue;
    }
    const { sequence, providerEventId } = envelope.data;
    if (providerEventId) {
      const claims = identities.get(providerEventId) ?? new Set<number>();
      claims.add(sequence);
      identities.set(providerEventId, claims);
    }
    const parsed = billingEventSchema.safeParse(input);
    const previous = positions.get(sequence);
    if (!parsed.success || (previous !== undefined && !isDeepStrictEqual(previous, parsed.data))) {
      positions.set(sequence, null);
    } else {
      positions.set(sequence, parsed.data);
    }
  }
  for (const claims of identities.values()) {
    if (claims.size > 1) for (const sequence of claims) positions.set(sequence, null);
  }
  return { positions, identities };
}

/** A consulta externa já terminou. O lote resolve ou contesta cada posição sob
 * uma única trava, antes de outro worker poder reaplicar uma lacuna local. */
export async function reconcileBatch(
  deps: BillingDeps,
  tenantId: string,
  ref: string,
  remote: readonly BillingEvent[],
) {
  const { positions, identities } = groupRemoteEvents(deps, tenantId, ref, remote);
  if (!positions.size) return;
  const disputed = await withTenant(deps.appDb, tenantId, async (tx) => {
    await lockAccount(tx, tenantId);
    const s = await subscriptionIn(tx, tenantId);
    if (s.subscriptionRef !== ref) return true;
    // A posição pode não ter candidato único. Mesmo assim, todas as suas
    // identidades podem contestar lacunas de outras posições.
    const contested = new Set<number>();
    for (const [sequence, event] of positions) {
      if (!event) contested.add(sequence);
    }
    for (const held of await pendingEvents(tx, s)) {
      const candidate = positions.get(held.sequence);
      if (candidate !== undefined && !isDeepStrictEqual(candidate, held))
        contested.add(held.sequence);
      for (const sequence of identities.get(held.providerEventId) ?? []) {
        if (sequence !== held.sequence) {
          contested.add(sequence);
          contested.add(held.sequence);
        }
      }
    }
    await disputePositions(tx, s, [...contested], deps.clock.now());
    let conflict = contested.size > 0;
    for (const [sequence, event] of [...positions].sort(([a], [b]) => a - b)) {
      if (!event) continue;
      const outcome = await applyEventIn(tx, deps, event, "reconciliation");
      const now = deps.clock.now();
      if (outcome === "conflict") {
        conflict = true;
        await disputePositions(tx, s, [sequence], now);
      } else if (outcome !== "gap") {
        await tx.update(effects).set({ completedAt: now }).where(disputeAt(tenantId, sequence));
      }
    }
    return conflict;
  });
  if (disputed)
    deps.logger.warn({ code: "billing_event_conflict" }, "Posição comercial em disputa");
}
