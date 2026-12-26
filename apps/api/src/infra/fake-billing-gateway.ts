import { createHash } from "node:crypto";
import { type Database, subscriptionEffects as effects, uuidv7, withTenant } from "@app/db";
import { and, eq, sql } from "drizzle-orm";
import {
  type BillingEvent,
  type BillingGateway,
  type BillingNotice,
  billingCommandSchema,
  billingEventSchema,
} from "../modules/subscription/billing-gateway";

/** Transporte simulado. A aceitação tem transação própria, independente da reserva
 * e da confirmação do worker. O registro técnico já nasce concluído. */
export function createFakeBillingGateway(options: {
  appDb: Database;
  nodeEnv: string;
  clock: { now(): Date };
  events?: () => readonly BillingEvent[];
}): BillingGateway & { notify(notice: BillingNotice): Promise<void> } {
  if (!["development", "test"].includes(options.nodeEnv) || process.env.NODE_ENV === "production")
    throw new Error("billing_simulation_disabled");
  async function accept(
    tenantId: string,
    action: "sim_billing_submit" | "sim_billing_notice",
    key: string,
    normalized: object,
  ) {
    const fingerprint = createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
    await withTenant(options.appDb, tenantId, async (tx) => {
      // Serialização apenas da chave do adaptador, sem reter a trava da assinatura.
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`${tenantId}:${action}:${key}`},0))`,
      );
      const [previous] = await tx
        .select({ fingerprint: effects.milestone })
        .from(effects)
        .where(
          and(
            eq(effects.tenantId, tenantId),
            eq(effects.action, action),
            eq(effects.generation, key),
          ),
        );
      if (previous) {
        if (previous.fingerprint !== fingerprint) throw new Error("billing_identity_conflict");
        return;
      }
      const now = options.clock.now();
      await tx.insert(effects).values({
        id: uuidv7(),
        tenantId,
        action,
        generation: key,
        milestone: fingerprint,
        dueAt: now,
        completedAt: now,
      });
    });
  }
  return {
    async notify({ id, tenantId, recipientId, milestone }) {
      await accept(tenantId, "sim_billing_notice", id, { recipientId, milestone });
    },
    async submit(input) {
      const command = billingCommandSchema.parse(input);
      const { commandId, tenantId, subscriptionRef } = command;
      await accept(tenantId, "sim_billing_submit", commandId, command);
      return {
        commandId,
        tenantId,
        subscriptionRef,
        nextAction: command.action === "regularize" ? `sim-${commandId}` : null,
      };
    },
    async reconcile(ref, after) {
      const now = options.clock.now();
      return (options.events?.() ?? [])
        .map((event) => billingEventSchema.parse(event))
        .filter(
          (e) => e.subscriptionRef === ref && e.sequence > after && new Date(e.occurredAt) <= now,
        )
        .sort((a, b) => a.sequence - b.sequence);
    },
  };
}
