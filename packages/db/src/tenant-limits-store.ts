import { type LimitOverrides, NO_OVERRIDES } from "@app/core";
import { eq, sql } from "drizzle-orm";
import { tenantLimitOverrides, tenants } from "../schema";
import { type Database, withTenant } from "./client";
import { createInternalAuditStore } from "./internal-audit-store";
import { isUuid, uuidv7 } from "./uuid";

/** As três chaves sempre presentes; nulo usa o padrão do sistema (C11). */
export type LimitOverridesValue = { readonly [K in keyof LimitOverrides]-?: number | null };

type Row = typeof tenantLimitOverrides.$inferSelect;

const toValue = (row: Row): LimitOverridesValue => ({
  monthlyLimitUsdMicros: row.aiCostLimitUsdMicros,
  perMessageRefUsdMicros: row.costPerMessageRefUsdMicros,
  queriesPerMonth: row.whatsappQueriesPerMonth,
});

/**
 * Limites próprios da empresa para o canal (RF21), pelo papel `app` sob RLS: o worker lê só a
 * linha da empresa em atendimento. Quem usa decide o padrão (`effectiveLimits`).
 */
export function createTenantLimitsStore(db: Database) {
  return {
    /** `null` quando a empresa não tem linha: tudo no padrão. */
    async get(tenantId: string): Promise<LimitOverridesValue | null> {
      const [row] = await withTenant(db, tenantId, (tx) =>
        tx.select().from(tenantLimitOverrides).where(eq(tenantLimitOverrides.tenantId, tenantId)),
      );
      return row ? toValue(row) : null;
    },
  };
}

/**
 * Ajuste de limites pela equipe (RF38, C3, C11), papel `app_internal`. O valor novo substitui os
 * três; a trilha `tenant.limits.set` entra na mesma transação, então sem trilha não há escrita.
 */
export function createTenantLimitsAdmin(db: Database) {
  return {
    /** `null` quando a empresa não existe. */
    async set(
      tenantId: string,
      next: LimitOverridesValue,
      actorUserId: string,
    ): Promise<{ before: LimitOverridesValue; after: LimitOverridesValue } | null> {
      if (!isUuid(tenantId)) return null;
      return db.transaction(async (tx) => {
        const [tenant] = await tx
          .select({ id: tenants.id })
          .from(tenants)
          .where(eq(tenants.id, tenantId));
        if (!tenant) return null;
        // Serializa por empresa: o "antes" da trilha é o que de fato foi substituído.
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`limits:${tenantId}`}))`);
        const [current] = await tx
          .select()
          .from(tenantLimitOverrides)
          .where(eq(tenantLimitOverrides.tenantId, tenantId));
        const before = current ? toValue(current) : { ...NO_OVERRIDES };
        const after: LimitOverridesValue = {
          monthlyLimitUsdMicros: next.monthlyLimitUsdMicros,
          perMessageRefUsdMicros: next.perMessageRefUsdMicros,
          queriesPerMonth: next.queriesPerMonth,
        };
        const columns = {
          aiCostLimitUsdMicros: after.monthlyLimitUsdMicros,
          costPerMessageRefUsdMicros: after.perMessageRefUsdMicros,
          whatsappQueriesPerMonth: after.queriesPerMonth,
          updatedBy: actorUserId,
        };
        await tx
          .insert(tenantLimitOverrides)
          .values({ id: uuidv7(), tenantId, ...columns })
          .onConflictDoUpdate({
            target: tenantLimitOverrides.tenantId,
            set: { ...columns, updatedAt: sql`now()` },
          });
        await createInternalAuditStore(tx).record({
          actorUserId,
          action: "tenant.limits.set",
          tenantId,
          metadata: { before, after },
        });
        return { before, after };
      });
    },
  };
}
