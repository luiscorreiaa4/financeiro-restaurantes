import type { WhatsappQueryStore } from "@app/core";
import { and, eq, gt, sql } from "drizzle-orm";
import { whatsappQueries } from "../schema";
import { type Database, withTenant } from "./client";
import { entryReader } from "./entry-reader";
import { reportReader } from "./report-reader";

/**
 * Leituras e cota das consultas pelo WhatsApp (E12a). Papel `app`, sempre dentro de
 * `withTenant` (regra 2). Os valores só passam adiante; nada é logado.
 */
export function createWhatsappQueryStore(db: Database): WhatsappQueryStore {
  return {
    periodSums(tenantId, { unitIds, period, excludeSensitive }) {
      return withTenant(db, tenantId, (tx) =>
        reportReader.periodSums(tx, { unitIds, canSeePayroll: false }, period, {
          excludeSensitive,
        }),
      );
    },

    async myEntries(tenantId, scope, query) {
      return withTenant(db, tenantId, async (tx) => {
        const [page, totals] = await Promise.all([
          entryReader.list(tx, scope, query),
          entryReader.totals(tx, scope, query),
        ]);
        return {
          rows: page.rows.map((row) => ({
            occurredOn: row.occurredOn,
            description: row.description,
            type: row.type,
            amountCents: row.amountCents,
          })),
          totals: {
            count: totals.count,
            revenueCents: totals.revenueCents,
            expenseCents: totals.expenseCents,
          },
        };
      });
    },

    // Task 6 escreve o SQL das quatro leituras abaixo.
    async breakdown() {
      throw new Error("Task 6");
    },
    async itemTotal() {
      throw new Error("Task 6");
    },
    async monthly() {
      throw new Error("Task 6");
    },
    async itemPrices() {
      throw new Error("Task 6");
    },

    async countSince(tenantId, since) {
      const [row] = await withTenant(db, tenantId, (tx) =>
        tx
          .select({ n: sql<number>`count(*)::int` })
          .from(whatsappQueries)
          .where(and(eq(whatsappQueries.tenantId, tenantId), gt(whatsappQueries.createdAt, since))),
      );
      return row?.n ?? 0;
    },

    async record(input) {
      await withTenant(db, input.tenantId, (tx) =>
        tx
          .insert(whatsappQueries)
          .values({
            id: input.id,
            tenantId: input.tenantId,
            userId: input.userId,
            inboundMessageId: input.inboundMessageId,
            queryKind: input.queryKind,
          })
          .onConflictDoNothing({ target: whatsappQueries.inboundMessageId }),
      );
    },
  };
}
