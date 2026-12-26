import { effectiveAccount } from "@app/core";
import {
  subscriptionCommands as commands,
  subscriptionEffects as effects,
  subscriptionInvoices as invoices,
  lockAccount,
  memberships,
  subscriptions,
  type Transaction,
  tenants,
  uuidv7,
  withTenant,
} from "@app/db";
import { and, eq, isNull, ne, sql } from "drizzle-orm";
import { z } from "zod";
import {
  commandIn,
  createApplyBillingEvent,
  discardScheduled,
  incrementVersion,
  offerIn,
  projectIn,
  reconcileBatch,
  scheduledSchema,
  settleScheduled,
  subscriptionIn,
} from "./apply-event";
import { type BillingDeps, billingEventSchema, businessDay } from "./billing-gateway";
import { createDispatchEffects } from "./dispatch-effects";

export type ReconcileResult = { lastSequence: number; status: string };
const reasonSchema = z.strictObject({
  reason: z.enum(["price", "unused", "missing_feature", "restaurant_closed", "switched", "other"]),
  reasonText: z.string().trim().max(1000).optional(),
});

export function createBillingService(deps: BillingDeps) {
  const applyBillingEvent = createApplyBillingEvent(deps);
  const dispatchEffects = createDispatchEffects(deps);

  /** C2 cria o comando na transação autorizada pelo dono e chama antes do commit. */
  async function registerCommandIn(
    tx: Transaction,
    tenantId: string,
    commandId: string,
    cancellation?: z.input<typeof reasonSchema>,
  ) {
    const snapshot = await lockAccount(tx, tenantId);
    const now = deps.clock.now();
    const s = await subscriptionIn(tx, tenantId);
    const cmd = await commandIn(tx, tenantId, commandId);
    if (
      cmd?.status !== "pending" ||
      cmd.expectedVersion !== s.version ||
      snapshot.status === "closed"
    )
      throw new Error("stale_command");
    const [owner] = await tx
      .select({ id: memberships.id })
      .from(memberships)
      .where(
        and(
          eq(memberships.tenantId, tenantId),
          eq(memberships.userId, cmd.userId),
          eq(memberships.role, "owner"),
          eq(memberships.status, "active"),
          isNull(memberships.deactivatedAt),
        ),
      );
    if (!owner) throw new Error("owner_required");
    const current = effectiveAccount(snapshot, now);
    if ((cmd.action === "reverse") !== (current.status === "canceled"))
      throw new Error("invalid_action");
    const target = eq(subscriptions.tenantId, tenantId);
    const [other] = await tx
      .select({ id: commands.id })
      .from(commands)
      .where(
        and(
          eq(commands.tenantId, tenantId),
          eq(commands.status, "pending"),
          eq(commands.action, cmd.action),
          ne(commands.id, cmd.id),
        ),
      )
      .limit(1);
    if (other) throw new Error("command_pending");
    switch (cmd.action) {
      case "cancel": {
        const reason = reasonSchema.parse(cancellation);
        if (s.scheduledChange) {
          const scheduled = scheduledSchema.parse(s.scheduledChange);
          await discardScheduled(tx, tenantId, scheduled.commandId, "canceled", now);
        }
        await tx
          .update(commands)
          .set({ status: "failed", nextAction: null })
          .where(
            and(
              eq(commands.tenantId, tenantId),
              eq(commands.status, "pending"),
              ne(commands.id, commandId),
            ),
          );
        await tx
          .update(subscriptions)
          .set({
            canceledBy: cmd.userId,
            canceledAt: now,
            cancellationId: cmd.cancellationId,
            cancellationReason: reason.reason,
            cancellationText: reason.reasonText ?? null,
            scheduledChange: null,
            restrictionReason: current.restrictionReason,
            billingKind: s.billingKind === "pending" ? "trial" : s.billingKind,
          })
          .where(target);
        await tx.update(tenants).set({ status: "canceled" }).where(eq(tenants.id, tenantId));
        break;
      }
      case "reverse":
        if (!s.cancellationId || s.cancellationId !== cmd.cancellationId)
          throw new Error("stale_generation");
        break;
      case "changePlan": {
        const offer = await offerIn(tx, s, cmd, snapshot, deps);
        if (
          !offer ||
          offer.excessUnits ||
          offer.excessUsers ||
          offer.quote.expiresAt <= now ||
          s.scheduledChange ||
          snapshot.billing.kind === "unresolved"
        )
          throw new Error("invalid_quote");
        if (
          offer.quote.effectiveOn !==
          (offer.direction === "downgrade" ? s.nextBillingOn : businessDay(now))
        )
          throw new Error("invalid_effective_date");
        if (s.billingKind === "trial")
          await tx.update(subscriptions).set({ billingKind: "pending" }).where(target);
        break;
      }
      case "regularize": {
        if (!cmd.invoiceId) throw new Error("invalid_invoice");
        const [invoice] = await tx
          .select({ id: invoices.id })
          .from(invoices)
          .where(
            and(
              eq(invoices.tenantId, tenantId),
              eq(invoices.id, cmd.invoiceId),
              eq(invoices.status, "open"),
            ),
          );
        if (!invoice) throw new Error("invalid_invoice");
        break;
      }
      default:
        throw new Error("invalid_action");
    }
    await tx
      .update(subscriptions)
      .set({
        subscriptionRef: s.subscriptionRef ?? `sim-${s.id}`,
        version: incrementVersion,
        reconcileAt: now,
      })
      .where(target);
    await tx.insert(effects).values({
      id: uuidv7(),
      tenantId,
      commandId,
      action: "billing_submit",
      generation: cmd.cancellationId ?? commandId,
      milestone: cmd.action,
      dueAt: now,
    });
    await projectIn(tx, tenantId, now);
  }

  async function refresh(tenantId: string) {
    return withTenant(deps.appDb, tenantId, async (tx) => {
      const snapshot = await lockAccount(tx, tenantId);
      const now = deps.clock.now();
      const s = await subscriptionIn(tx, tenantId);
      await settleScheduled(tx, s, snapshot, now, deps);
      const account = await projectIn(tx, tenantId, now);
      return { status: account.status, lastSequence: s.lastSequence, ref: s.subscriptionRef };
    });
  }

  async function reconcileAccount(tenantId: string): Promise<ReconcileResult> {
    const start = await refresh(tenantId);
    if (start.ref && start.status !== "closed") {
      // A fonte autoritativa vem primeiro, inclusive quando corrige uma lacuna conflitante.
      const remote = await deps.gateway.reconcile(start.ref, start.lastSequence);
      await reconcileBatch(deps, tenantId, start.ref, remote);
      const held = await withTenant(deps.appDb, tenantId, (tx) =>
        tx
          .select()
          .from(effects)
          .where(
            and(
              eq(effects.tenantId, tenantId),
              eq(effects.action, "billing_gap"),
              isNull(effects.completedAt),
            ),
          ),
      );
      const pending = held
        .map((row) => ({ id: row.id, event: billingEventSchema.parse(JSON.parse(row.milestone)) }))
        .sort((a, b) => a.event.sequence - b.event.sequence);
      for (const { id, event } of pending) {
        if (event.tenantId !== tenantId || event.subscriptionRef !== start.ref)
          throw new Error("invalid_gap");
        const result = await applyBillingEvent(event);
        if (result === "gap") continue;
        await withTenant(deps.appDb, tenantId, async (tx) => {
          await lockAccount(tx, tenantId);
          const s = await subscriptionIn(tx, tenantId);
          if (s.lastSequence >= event.sequence)
            await tx
              .update(effects)
              .set({ completedAt: deps.clock.now() })
              .where(eq(effects.id, id));
        });
      }
    }
    return withTenant(deps.appDb, tenantId, async (tx) => {
      await lockAccount(tx, tenantId);
      const now = deps.clock.now();
      const account = await projectIn(tx, tenantId, now);
      const s = await subscriptionIn(tx, tenantId);
      await tx
        .update(subscriptions)
        .set({
          reconcileAt: sql`(${businessDay(now)}::date + 1)::timestamp at time zone 'America/Sao_Paulo'`,
        })
        .where(eq(subscriptions.tenantId, tenantId));
      return { lastSequence: s.lastSequence, status: account.status };
    });
  }
  return { registerCommandIn, applyBillingEvent, dispatchEffects, reconcileAccount };
}
