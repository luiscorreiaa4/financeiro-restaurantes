import { extendTrial } from "@app/core";
import { eq, sql } from "drizzle-orm";
import { tenants } from "../schema";
import type { Database } from "./client";
import { createInternalAuditStore } from "./internal-audit-store";
import { isUuid } from "./uuid";

export type ExtendTrialResult =
  | { kind: "extended"; before: Date | null; after: Date }
  | { kind: "invalid" }
  | { kind: "not_found" };

/**
 * Estender o teste (RF38, C10, C24), papel `app_internal`: só `trial_ends_at` muda (o GRANT é
 * dessa coluna); status e início do teste ficam como estão. A trilha `tenant.trial.extend` entra
 * na mesma transação, sem texto livre.
 */
export function createTenantTrialAdmin(db: Database) {
  return {
    async extend(
      tenantId: string,
      input: { days: number; now: Date | (() => Date) },
      actorUserId: string,
    ): Promise<ExtendTrialResult> {
      if (!isUuid(tenantId)) return { kind: "not_found" };
      return db.transaction(async (tx) => {
        const {
          rows: [lock],
        } = await tx.execute<{ locked: boolean }>(
          sql`select lock_trial_subscription(${tenantId}::uuid) as locked`,
        );
        if (!lock?.locked) return { kind: "not_found" };
        const [row] = await tx
          .select({ trialEndsAt: tenants.trialEndsAt })
          .from(tenants)
          .where(eq(tenants.id, tenantId))
          .for("update");
        if (!row) return { kind: "not_found" };
        const now = typeof input.now === "function" ? input.now() : input.now;
        const next = extendTrial(row.trialEndsAt, now, input.days);
        if (!next.ok) return { kind: "invalid" };
        await tx.update(tenants).set({ trialEndsAt: next.value }).where(eq(tenants.id, tenantId));
        await createInternalAuditStore(tx).record({
          actorUserId,
          action: "tenant.trial.extend",
          tenantId,
          metadata: {
            before: row.trialEndsAt?.toISOString() ?? null,
            after: next.value.toISOString(),
            days: input.days,
          },
        });
        return { kind: "extended", before: row.trialEndsAt, after: next.value };
      });
    },
  };
}
