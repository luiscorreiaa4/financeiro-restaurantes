import { businessMonthRange } from "@app/core";
import { and, eq, gte, lt, sql } from "drizzle-orm";
import { aiUsage, inboundMessages } from "../schema";
import { type Database, withTenant } from "./client";
import { toCents as toSafeInt } from "./entry-reader";

/**
 * Custo de IA e mensagens processadas de uma empresa no mês de negócio (RNF08). Papel `app`,
 * sob `withTenant` (regra 2).
 */
export function createMonthCostStore(db: Database) {
  return {
    async monthCost(
      tenantId: string,
      month: string,
    ): Promise<{ costUsdMicros: number; processed: number }> {
      const { from, to } = businessMonthRange(month);
      return withTenant(db, tenantId, async (tx) => {
        const [cost] = await tx
          .select({ total: sql<string>`coalesce(sum(${aiUsage.costUsdMicros}), 0)::text` })
          .from(aiUsage)
          .where(
            and(
              eq(aiUsage.tenantId, tenantId),
              gte(aiUsage.createdAt, from),
              lt(aiUsage.createdAt, to),
            ),
          );
        const [messages] = await tx
          .select({ processed: sql<number>`count(*)::int` })
          .from(inboundMessages)
          .where(
            and(
              eq(inboundMessages.tenantId, tenantId),
              eq(inboundMessages.status, "processed"),
              gte(inboundMessages.receivedAt, from),
              lt(inboundMessages.receivedAt, to),
            ),
          );
        return {
          costUsdMicros: toSafeInt(cost?.total ?? "0"),
          processed: messages?.processed ?? 0,
        };
      });
    },
  };
}
