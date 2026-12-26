import {
  subscriptionCommands as commands,
  subscriptionEffects as effects,
  subscriptionInvoices as invoices,
  lockAccount,
  memberships,
  subscriptionQuotes as quotes,
  type Transaction,
  uuidv7,
  withTenant,
} from "@app/db";
import { and, eq, inArray, isNull, lte, sql } from "drizzle-orm";
import { commandIn, subscriptionIn } from "./apply-event";
import {
  type BillingCommand,
  type BillingDeps,
  type BillingNotice,
  billingCommandSchema,
  receiptSchema,
} from "./billing-gateway";
import { BillingEffectExhausted, SUBSCRIPTION_RETRY_LIMIT } from "./queues";

type Effect = typeof effects.$inferSelect;
type Work = { effect: Effect; command: BillingCommand } | { effect: Effect; notice: BillingNotice };
async function prepare(tx: Transaction, effect: Effect): Promise<Work | null> {
  const { id, tenantId, recipientId, commandId, milestone } = effect;
  const s = await subscriptionIn(tx, tenantId);
  if (effect.action === "billing_notice" && recipientId) {
    if (s.cancellationId) return null;
    const [owner] = await tx
      .select({ id: memberships.id })
      .from(memberships)
      .where(
        and(
          eq(memberships.tenantId, tenantId),
          eq(memberships.userId, recipientId),
          eq(memberships.role, "owner"),
          eq(memberships.status, "active"),
          isNull(memberships.deactivatedAt),
        ),
      );
    if (!owner) return null;
    if (milestone !== "capacity_exceeded") {
      const [invoice] = await tx
        .select({ id: invoices.id })
        .from(invoices)
        .where(and(eq(invoices.id, effect.generation), eq(invoices.status, "open")));
      if (!invoice) return null;
    }
    return { effect, notice: { id, tenantId, recipientId, milestone } };
  }
  if (!commandId || !s.subscriptionRef) return null;
  const cmd = await commandIn(tx, tenantId, commandId);
  if (cmd?.status !== "pending" || s.cancellationId !== cmd.cancellationId) return null;
  const identity = { tenantId, commandId, subscriptionRef: s.subscriptionRef, action: cmd.action };
  if (cmd.quoteId) {
    const [quote] = await tx.select().from(quotes).where(eq(quotes.id, cmd.quoteId));
    if (!quote) return null;
    const { plan, billingCycle, contractedUnits, effectiveOn, totalCents } = quote;
    return {
      effect,
      command: billingCommandSchema.parse({
        ...identity,
        plan,
        billingCycle,
        contractedUnits,
        effectiveOn,
        amountCents: totalCents,
        currency: "BRL",
      }),
    };
  }
  if (cmd.invoiceId) {
    const [invoice] = await tx
      .select()
      .from(invoices)
      .where(and(eq(invoices.id, cmd.invoiceId), eq(invoices.status, "open")));
    if (!invoice) return null;
    return {
      effect,
      command: billingCommandSchema.parse({
        ...identity,
        invoiceRef: invoice.invoiceRef,
        amountCents: invoice.amountCents,
        currency: "BRL",
      }),
    };
  }
  return {
    effect,
    command: billingCommandSchema.parse({ ...identity, cancellationId: cmd.cancellationId }),
  };
}

const MAX_ATTEMPTS = 1 + SUBSCRIPTION_RETRY_LIMIT;

/** Conclusão técnica do processamento não prova aceitação pelo adaptador. */
async function exhaust(tx: Transaction, effect: Effect, now: Date) {
  await tx.update(effects).set({ completedAt: now }).where(eq(effects.id, effect.id));
  await tx.insert(effects).values({
    id: uuidv7(),
    tenantId: effect.tenantId,
    generation: effect.id,
    action: "billing_exhausted",
    milestone: effect.action,
    dueAt: now,
    completedAt: now,
  });
}

/** A reserva expira se o processo cair. A garantia final é a chave do comando ou aviso no adaptador. */
export function createDispatchEffects(deps: BillingDeps) {
  function reportExhaustion(): never {
    deps.logger.error(
      { code: "billing_effect_exhausted" },
      "Tentativas de envio da assinatura esgotadas",
    );
    throw new BillingEffectExhausted();
  }
  async function reserve(tenantId: string) {
    return withTenant(deps.appDb, tenantId, async (tx) => {
      const snapshot = await lockAccount(tx, tenantId);
      const now = deps.clock.now();
      if (snapshot.status === "closed") return null;
      const pending = await tx
        .select()
        .from(effects)
        .where(
          and(
            eq(effects.tenantId, tenantId),
            inArray(effects.action, ["billing_submit", "billing_notice"]),
            isNull(effects.completedAt),
            lte(effects.dueAt, now),
          ),
        )
        .orderBy(effects.dueAt, effects.id);
      for (const effect of pending) {
        if (effect.attempts >= MAX_ATTEMPTS) {
          // Queda após a última reserva: não submeter uma sétima vez.
          await exhaust(tx, effect, now);
          return "exhausted" as const;
        }
        const work = await prepare(tx, effect);
        const target = eq(effects.id, effect.id);
        if (!work) {
          await tx.update(effects).set({ completedAt: now }).where(target);
          continue;
        }
        await tx
          .update(effects)
          .set({ attempts: sql`${effects.attempts}+1`, dueAt: new Date(now.getTime() + 120000) })
          .where(target);
        return work;
      }
      return null;
    });
  }
  async function finish(work: Work, success: boolean, nextAction: string | null) {
    const { tenantId, id, attempts } = work.effect;
    const exhausted = await withTenant(deps.appDb, tenantId, async (tx) => {
      await lockAccount(tx, tenantId);
      const now = deps.clock.now();
      const result = await tx
        .update(effects)
        .set(success ? { completedAt: now } : { dueAt: now })
        .where(
          and(eq(effects.id, id), isNull(effects.completedAt), eq(effects.attempts, attempts + 1)),
        )
        .returning({ id: effects.id });
      if (!success && result.length && attempts + 1 >= MAX_ATTEMPTS) {
        await exhaust(tx, work.effect, now);
        return true;
      }
      if (success && result.length && "command" in work && nextAction) {
        await tx
          .update(commands)
          .set({ nextAction })
          .where(and(eq(commands.id, work.command.commandId), eq(commands.status, "pending")));
      }
      return false;
    });
    // O alerta e a DLQ só vêm após o commit do estado terminal.
    if (exhausted) reportExhaustion();
  }
  return async function dispatchEffects(tenantId: string) {
    for (;;) {
      const work = await reserve(tenantId);
      if (work === "exhausted") reportExhaustion();
      if (!work) return;
      let nextAction: string | null = null;
      try {
        if ("notice" in work) await deps.notify(work.notice);
        else {
          const receipt = receiptSchema.parse(await deps.gateway.submit(work.command));
          if (
            receipt.commandId !== work.command.commandId ||
            receipt.tenantId !== tenantId ||
            receipt.subscriptionRef !== work.command.subscriptionRef
          )
            throw new Error("billing_receipt_conflict");
          nextAction = receipt.nextAction;
        }
      } catch {
        await finish(work, false, null);
        throw new Error("billing_dispatch_failed");
      }
      await finish(work, true, nextAction);
    }
  };
}
