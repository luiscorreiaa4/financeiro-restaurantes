import {
  can,
  diffVersion,
  parseVersionSnapshot,
  type SenderMembership,
  senderToActor,
} from "@app/core";
import { eq } from "drizzle-orm";
import { entries } from "../schema";
import type { Transaction } from "./client";
import { entryReader } from "./entry-reader";

/** Os lançamentos que a mensagem gravou. */
export function readBatch(tx: Transaction, messageId: string) {
  return tx
    .select({
      id: entries.id,
      unitId: entries.unitId,
      createdBy: entries.createdBy,
      categoryId: entries.categoryId,
    })
    .from(entries)
    .where(eq(entries.inboundMessageId, messageId));
}

/** A confirmação representa o lote inteiro, inclusive a origem de itens reclassificados. */
export async function canReadBatch(
  tx: Transaction,
  sender: SenderMembership,
  batch: readonly Pick<typeof entries.$inferSelect, "id" | "unitId" | "createdBy" | "categoryId">[],
  { includeInactive = false } = {},
) {
  const actor = senderToActor(sender);
  const readable = new Set(
    sender.tenantUnits.filter((u) => includeInactive || u.status === "active").map((u) => u.id),
  );
  if (
    !batch.every(
      (row) =>
        readable.has(row.unitId) &&
        can(actor, "entry:view", {
          unitId: row.unitId,
          isOwnEntry: row.createdBy === sender.userId,
        }),
    )
  )
    return false;
  if (can(actor, "entry:view", { categoryIsSensitive: true, isOwnEntry: true })) return true;
  const names = await entryReader.names(tx);
  if (
    batch.some(
      (row) =>
        row.categoryId !== null && names.categories.get(row.categoryId)?.isSensitive !== false,
    )
  )
    return false;
  const versions = await entryReader.exportVersions(
    tx,
    batch.map((row) => row.id),
  );
  const seen = new Set(versions.map((row) => row.entryId));
  return (
    seen.size === batch.length &&
    versions.every(
      (row) =>
        !diffVersion(parseVersionSnapshot(row.before), parseVersionSnapshot(row.after) ?? {}, names)
          .sensitive,
    )
  );
}
