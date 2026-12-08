import {
  type AiUsageRecord,
  type CatalogSnapshot,
  type CatalogStatus,
  comparableCnpj,
  type Entry,
  type EntryChange,
  type EntryFlag,
  type EntryStore,
  money,
  type PaymentMethodType,
  type PendingQuestionRecord,
  type SalesChannelType,
} from "@app/core";
import { and, desc, eq, gt, isNull, lte, or, sql } from "drizzle-orm";
import {
  aiUsage,
  categories,
  entries,
  entryVersions,
  fiscalDocuments,
  imports,
  inboundMessages,
  outboundMessages,
  paymentMethods,
  pendingQuestions,
  salesChannels,
  suppliers,
  tenants,
  units,
  users,
} from "../schema";
import { type Database, type Transaction, withTenant } from "./client";
import { uuidv7 } from "./uuid";

type EntryRow = typeof entries.$inferSelect;

function asMoney(value: number) {
  const result = money(value);
  if (!result.ok) throw new Error("valor em centavos inválido vindo do banco");
  return result.value;
}

/** Linha de `entries` para o domínio; o leitor do painel reusa. */
export function toEntry(row: EntryRow): Entry {
  return {
    id: row.id,
    tenantId: row.tenantId,
    unitId: row.unitId,
    type: row.type as Entry["type"],
    occurredOn: row.occurredOn,
    paidOn: row.paidOn,
    description: row.description,
    quantity: row.quantity,
    quantityUnit: row.quantityUnit,
    orders: row.orders,
    amountCents: asMoney(row.amountCents),
    feePercentBp: row.feePercentBp,
    feeFixedCents: row.feeFixedCents,
    feeCents: asMoney(row.feeCents),
    netCents: asMoney(row.netCents),
    categoryId: row.categoryId,
    supplierId: row.supplierId,
    paymentMethodId: row.paymentMethodId,
    salesChannelId: row.salesChannelId,
    inboundMessageId: row.inboundMessageId,
    flags: row.flags as EntryFlag[],
    confirmationWaMessageId: row.confirmationWaMessageId,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    deletedAt: row.deletedAt,
    deletedBy: row.deletedBy,
    deleteReason: row.deleteReason,
    restorableUntil: row.restorableUntil,
    version: row.version,
  };
}

export function entryValues(entry: Entry, position: number) {
  return {
    id: entry.id,
    tenantId: entry.tenantId,
    unitId: entry.unitId,
    type: entry.type,
    occurredOn: entry.occurredOn,
    paidOn: entry.paidOn,
    description: entry.description,
    quantity: entry.quantity,
    quantityUnit: entry.quantityUnit,
    orders: entry.orders,
    amountCents: entry.amountCents,
    feePercentBp: entry.feePercentBp,
    feeFixedCents: entry.feeFixedCents,
    feeCents: entry.feeCents,
    netCents: entry.netCents,
    categoryId: entry.categoryId,
    supplierId: entry.supplierId,
    paymentMethodId: entry.paymentMethodId,
    salesChannelId: entry.salesChannelId,
    inboundMessageId: entry.inboundMessageId,
    position,
    flags: [...entry.flags],
    version: entry.version,
    createdBy: entry.createdBy,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    deletedAt: entry.deletedAt,
    deletedBy: entry.deletedBy,
    deleteReason: entry.deleteReason,
    restorableUntil: entry.restorableUntil,
  };
}

export function versionValues(change: EntryChange) {
  const { version } = change;
  return {
    id: uuidv7(),
    tenantId: version.tenantId,
    entryId: version.entryId,
    version: version.version,
    action: version.action,
    before: version.before,
    after: version.after,
    changedBy: version.changedBy,
    channel: version.channel,
    changedAt: version.changedAt,
  };
}

function usageValues(
  tenantId: string,
  inboundMessageId: string | null,
  usage: readonly AiUsageRecord[],
) {
  return usage.map((item) => ({
    id: uuidv7(),
    tenantId,
    inboundMessageId,
    provider: item.provider,
    model: item.model,
    inputTokens: item.inputTokens,
    outputTokens: item.outputTokens,
    cacheReadTokens: item.cacheReadTokens,
    cacheWriteTokens: item.cacheWriteTokens,
    audioSeconds: item.audioSeconds,
    costUsdMicros: item.costUsdMicros,
  }));
}

async function insertUsage(
  tx: Transaction,
  tenantId: string,
  inboundMessageId: string | null,
  usage: readonly AiUsageRecord[],
) {
  if (usage.length > 0)
    await tx.insert(aiUsage).values(usageValues(tenantId, inboundMessageId, usage));
}

/** O lançamento mudou entre a leitura e a gravação: desfaz a transação inteira. */
class StaleEntryError extends Error {
  constructor() {
    super("lançamento alterado por outra operação");
    this.name = "StaleEntryError";
  }
}

/** Catálogo do tenant dentro da transação do chamador (já com `app.tenant_id`). */
export async function loadCatalogIn(tx: Transaction, tenantId: string): Promise<CatalogSnapshot> {
  const [categoryRows, supplierRows, paymentRows, channelRows, unitRows, tenantRows] =
    await Promise.all([
      tx
        .select({
          id: categories.id,
          name: categories.name,
          kind: categories.kind,
          requiresQuantity: categories.requiresQuantity,
          status: categories.status,
          isSensitive: categories.isSensitive,
          parentId: categories.parentId,
        })
        .from(categories)
        .where(or(eq(categories.tenantId, tenantId), isNull(categories.tenantId))),
      tx
        .select({
          id: suppliers.id,
          name: suppliers.name,
          aliases: suppliers.aliases,
          mergedIntoId: suppliers.mergedIntoId,
          document: suppliers.document,
        })
        .from(suppliers)
        .where(eq(suppliers.tenantId, tenantId)),
      tx
        .select({
          id: paymentMethods.id,
          name: paymentMethods.name,
          feePercentBp: paymentMethods.feePercentBp,
          feeFixedCents: paymentMethods.feeFixedCents,
          type: paymentMethods.type,
          aliases: paymentMethods.aliases,
          status: paymentMethods.status,
          isDefaultCard: paymentMethods.isDefaultCard,
        })
        .from(paymentMethods)
        .where(eq(paymentMethods.tenantId, tenantId)),
      tx
        .select({
          id: salesChannels.id,
          name: salesChannels.name,
          feePercentBp: salesChannels.feePercentBp,
          type: salesChannels.type,
          aliases: salesChannels.aliases,
          status: salesChannels.status,
        })
        .from(salesChannels)
        .where(eq(salesChannels.tenantId, tenantId)),
      tx
        .select({
          id: units.id,
          name: units.name,
          aliases: units.aliases,
          status: units.status,
          defaultSalesChannelId: units.defaultSalesChannelId,
          timezone: units.timezone,
          cnpj: units.cnpj,
        })
        .from(units)
        .where(eq(units.tenantId, tenantId))
        // Ordem fixa: a escolha da primeira unidade de acesso (DE-25) não depende do plano do banco.
        .orderBy(units.name, units.id),
      tx.select({ cnpj: tenants.cnpj }).from(tenants).where(eq(tenants.id, tenantId)),
    ]);
  return {
    categories: categoryRows.map((row) => ({
      ...row,
      kind: row.kind as "revenue" | "expense" | "investment" | "deduction",
      status: row.status as CatalogStatus,
    })),
    suppliers: supplierRows.map((row) => ({
      ...row,
      aliases: row.aliases ?? [],
      document: comparableCnpj(row.document),
    })),
    paymentMethods: paymentRows.map((row) => ({
      ...row,
      type: row.type as PaymentMethodType,
      status: row.status as CatalogStatus,
    })),
    salesChannels: channelRows.map((row) => ({
      ...row,
      type: row.type as SalesChannelType,
      status: row.status as CatalogStatus,
    })),
    units: unitRows.map((row) => ({
      ...row,
      status: row.status as CatalogStatus,
      cnpj: comparableCnpj(row.cnpj),
    })),
    tenantCnpj: comparableCnpj(tenantRows[0]?.cnpj),
  };
}

/** Adaptador de `EntryStore`: papel `app`, sempre dentro de `withTenant` (regra 2). */
export function createEntryStore(db: Database): EntryStore {
  return {
    async loadCatalog(tenantId) {
      return withTenant(db, tenantId, (tx) => loadCatalogIn(tx, tenantId));
    },

    async findRecentEntries(tenantId, since) {
      return withTenant(db, tenantId, (tx) =>
        tx
          .select({
            inboundMessageId: entries.inboundMessageId,
            amountCents: entries.amountCents,
            supplierId: entries.supplierId,
            description: entries.description,
            occurredOn: entries.occurredOn,
          })
          .from(entries)
          .where(
            and(
              eq(entries.tenantId, tenantId),
              isNull(entries.deletedAt),
              gt(entries.createdAt, since),
            ),
          ),
      );
    },

    async findEntriesByInbound(tenantId, inboundMessageId) {
      const rows = await withTenant(db, tenantId, (tx) =>
        tx
          .select()
          .from(entries)
          .where(
            and(eq(entries.tenantId, tenantId), eq(entries.inboundMessageId, inboundMessageId)),
          )
          .orderBy(entries.position),
      );
      return rows.map(toEntry);
    },

    async findLatestActiveBatch({ tenantId, userId, since }) {
      return withTenant(db, tenantId, async (tx) => {
        const [latest] = await tx
          .select({ inboundMessageId: entries.inboundMessageId })
          .from(entries)
          .where(
            and(
              eq(entries.tenantId, tenantId),
              eq(entries.createdBy, userId),
              isNull(entries.deletedAt),
              gt(entries.createdAt, since),
            ),
          )
          .orderBy(desc(entries.createdAt), desc(entries.id))
          .limit(1);
        if (!latest?.inboundMessageId) return [];
        const rows = await tx
          .select()
          .from(entries)
          .where(
            and(
              eq(entries.tenantId, tenantId),
              eq(entries.inboundMessageId, latest.inboundMessageId),
              isNull(entries.deletedAt),
            ),
          )
          .orderBy(entries.position);
        return rows.map(toEntry);
      });
    },

    async register(registration) {
      const { tenantId, inboundMessageId, importId } = registration;
      if ((inboundMessageId === null) === (importId === undefined)) {
        throw new Error("register: a origem é a mensagem ou a importação, exatamente uma");
      }
      if (inboundMessageId === null && registration.openPendingQuestion) {
        throw new Error("register: pergunta pendente só existe com mensagem");
      }
      await withTenant(db, tenantId, async (tx) => {
        if (importId !== undefined) {
          // A trava serializa com `markFailed` e com outra tentativa do mesmo lote.
          const [batch] = await tx
            .select({ status: imports.status })
            .from(imports)
            .where(eq(imports.id, importId))
            .for("update");
          if (batch?.status !== "importing") {
            throw new Error("register: o lote não está em gravação");
          }
          const [saved] = await tx
            .select({ id: entries.id })
            .from(entries)
            .where(eq(entries.importId, importId))
            .limit(1);
          if (saved) throw new Error("register: o lote já tem lançamentos");
          const unitId = registration.entries[0]?.change.entry.unitId;
          if (unitId !== undefined) {
            await tx.update(imports).set({ unitId }).where(eq(imports.id, importId));
          }
        }
        if (registration.closePendingQuestion) {
          await tx
            .update(pendingQuestions)
            .set({ status: registration.closePendingQuestion.status })
            .where(
              and(
                eq(pendingQuestions.tenantId, tenantId),
                eq(pendingQuestions.id, registration.closePendingQuestion.id),
              ),
            );
        }
        if (registration.newSuppliers.length > 0) {
          await tx.insert(suppliers).values(
            registration.newSuppliers.map((supplier) => {
              // Origem e documento saem do mesmo valor normalizado: CNPJ ilegível = fornecedor da mensagem.
              const document = supplier.document ? comparableCnpj(supplier.document) : null;
              return {
                id: supplier.id,
                tenantId,
                name: supplier.name,
                document,
                origin: document ? ("invoice" as const) : ("message" as const),
              };
            }),
          );
        }
        // Documento só entra onde ainda não há (nunca sobrescreve); id de outra empresa não casa;
        // CNPJ ilegível é ignorado. Colisão com o CNPJ de outro fornecedor (corrida de duas notas do
        // mesmo emitente) sobe como 23505 e o job retenta com o catálogo novo. O erro do pg traz o
        // valor na mensagem: quem captura loga só `code` e `constraint`, nunca `message`.
        for (const { supplierId, document } of registration.supplierDocuments ?? []) {
          const normalized = comparableCnpj(document);
          if (normalized === null) continue;
          await tx
            .update(suppliers)
            .set({ document: normalized })
            .where(
              and(
                eq(suppliers.tenantId, tenantId),
                eq(suppliers.id, supplierId),
                isNull(suppliers.document),
              ),
            );
        }
        for (const { position, change } of registration.entries) {
          await tx
            .insert(entries)
            .values({ ...entryValues(change.entry, position), importId: importId ?? null });
          await tx.insert(entryVersions).values(versionValues(change));
        }
        if (registration.fiscalDocument) {
          await tx.insert(fiscalDocuments).values({
            id: registration.fiscalDocument.id,
            tenantId,
            accessKey: registration.fiscalDocument.accessKey,
            inboundMessageId,
            importId: importId ?? null,
            source: registration.fiscalDocument.source,
            needsRecheck: registration.fiscalDocument.needsRecheck,
            issuerCnpj: registration.fiscalDocument.details?.issuerCnpj ?? null,
            issuedOn: registration.fiscalDocument.details?.issuedOn ?? null,
            totalCents: registration.fiscalDocument.details?.totalCents ?? null,
            items: registration.fiscalDocument.details?.items ?? null,
            installments: registration.fiscalDocument.details?.installments ?? null,
            fileKey: registration.fiscalDocument.details?.fileKey ?? null,
            createdBy: registration.userId,
          });
        }
        await insertUsage(tx, tenantId, inboundMessageId, registration.usage);
        if (registration.openPendingQuestion && inboundMessageId !== null) {
          // Pergunta velha que ninguém respondeu: sai de cena para a nova poder abrir.
          await tx
            .update(pendingQuestions)
            .set({ status: "expired" })
            .where(
              and(
                eq(pendingQuestions.tenantId, tenantId),
                eq(pendingQuestions.userId, registration.userId),
                eq(pendingQuestions.status, "open"),
                lte(pendingQuestions.expiresAt, sql`now()`),
              ),
            );
          await tx.insert(pendingQuestions).values({
            id: registration.openPendingQuestion.id,
            tenantId,
            userId: registration.userId,
            inboundMessageId,
            draft: registration.openPendingQuestion.draft,
            question: registration.openPendingQuestion.question,
            expiresAt: registration.openPendingQuestion.expiresAt,
          });
        }
      });
    },

    async applyChanges(tenantId, changes, extra) {
      return withTenant(db, tenantId, async (tx) => {
        // Fornecedor novo antes dos lançamentos que o citam; a transação desfeita o leva junto.
        // Só o painel passa `newSuppliers` aqui (edição, RF26): a origem é `panel`.
        if (extra?.newSuppliers && extra.newSuppliers.length > 0) {
          await tx.insert(suppliers).values(
            extra.newSuppliers.map((supplier) => ({
              id: supplier.id,
              tenantId,
              name: supplier.name,
              origin: "panel" as const,
            })),
          );
        }
        for (const { entry, version } of changes) {
          // Guarda de versão: só aplica se ninguém mexeu no lançamento desde que o lemos.
          const updated = await tx
            .update(entries)
            .set({
              unitId: entry.unitId,
              type: entry.type,
              occurredOn: entry.occurredOn,
              paidOn: entry.paidOn,
              description: entry.description,
              quantity: entry.quantity,
              quantityUnit: entry.quantityUnit,
              orders: entry.orders,
              amountCents: entry.amountCents,
              feePercentBp: entry.feePercentBp,
              feeFixedCents: entry.feeFixedCents,
              feeCents: entry.feeCents,
              netCents: entry.netCents,
              categoryId: entry.categoryId,
              supplierId: entry.supplierId,
              paymentMethodId: entry.paymentMethodId,
              salesChannelId: entry.salesChannelId,
              flags: [...entry.flags],
              version: entry.version,
              updatedAt: entry.updatedAt,
              deletedAt: entry.deletedAt,
              deletedBy: entry.deletedBy,
              deleteReason: entry.deleteReason,
              restorableUntil: entry.restorableUntil,
            })
            .where(
              and(
                eq(entries.tenantId, tenantId),
                eq(entries.id, entry.id),
                eq(entries.version, entry.version - 1),
                // Quem não vê folha: a categoria atual e a nova têm de ser comprovadamente não
                // sensíveis agora; categoria sem cadastro conta como sensível (F3b-3).
                extra?.forbidSensitive
                  ? and(
                      sql`(${entries.categoryId} is null or exists (select 1 from ${categories} where ${categories.id} = ${entries.categoryId} and ${categories.isSensitive} = false))`,
                      entry.categoryId === null
                        ? sql`true`
                        : sql`exists (select 1 from ${categories} where ${categories.id} = ${entry.categoryId}::uuid and ${categories.isSensitive} = false)`,
                    )
                  : undefined,
                // Prazo da lixeira conferido na gravação (RF24.R2).
                extra?.restorableOn === undefined
                  ? undefined
                  : sql`${entries.restorableUntil} >= ${extra.restorableOn}::date`,
              ),
            )
            .returning({ id: entries.id });
          if (updated.length === 0) throw new StaleEntryError();
          await tx.insert(entryVersions).values(versionValues({ entry, version }));
        }
        return true;
      }).catch((error: unknown) => {
        if (error instanceof StaleEntryError) return false;
        throw error;
      });
    },

    async setConfirmation(tenantId, inboundMessageId, waMessageId) {
      await withTenant(db, tenantId, (tx) =>
        tx
          .update(entries)
          .set({ confirmationWaMessageId: waMessageId })
          .where(
            and(
              eq(entries.tenantId, tenantId),
              eq(entries.inboundMessageId, inboundMessageId),
              isNull(entries.confirmationWaMessageId),
            ),
          ),
      );
    },

    async findFiscalDocument(tenantId, accessKey) {
      const [row] = await withTenant(db, tenantId, (tx) =>
        tx
          .select({ registeredAt: fiscalDocuments.createdAt, userName: users.name })
          .from(fiscalDocuments)
          .innerJoin(users, eq(users.id, fiscalDocuments.createdBy))
          .where(
            and(eq(fiscalDocuments.tenantId, tenantId), eq(fiscalDocuments.accessKey, accessKey)),
          )
          .limit(1),
      );
      return row ?? null;
    },

    async hasOutbound(tenantId, inboundMessageId, purpose) {
      const rows = await withTenant(db, tenantId, (tx) =>
        tx
          .select({ id: outboundMessages.id })
          .from(outboundMessages)
          .where(
            and(
              eq(outboundMessages.tenantId, tenantId),
              eq(outboundMessages.inboundMessageId, inboundMessageId),
              eq(outboundMessages.purpose, purpose),
            ),
          )
          .limit(1),
      );
      return rows.length > 0;
    },

    async loadInboundText(tenantId, inboundMessageId) {
      const [row] = await withTenant(db, tenantId, (tx) =>
        tx
          .select({ text: inboundMessages.text, transcription: inboundMessages.transcription })
          .from(inboundMessages)
          .where(
            and(eq(inboundMessages.tenantId, tenantId), eq(inboundMessages.id, inboundMessageId)),
          )
          .limit(1),
      );
      return row ? (row.transcription ?? row.text) : null;
    },

    async findOpenPendingQuestion({ tenantId, userId, now }) {
      const [row] = await withTenant(db, tenantId, (tx) =>
        tx
          .select()
          .from(pendingQuestions)
          .where(
            and(
              eq(pendingQuestions.tenantId, tenantId),
              eq(pendingQuestions.userId, userId),
              eq(pendingQuestions.status, "open"),
              gt(pendingQuestions.expiresAt, now),
            ),
          )
          .limit(1),
      );
      const record: PendingQuestionRecord | null = row
        ? {
            id: row.id,
            kind: row.kind as PendingQuestionRecord["kind"],
            inboundMessageId: row.inboundMessageId,
            draft: row.draft,
            question: row.question,
            expiresAt: row.expiresAt,
          }
        : null;
      return record;
    },

    async closePendingQuestion(tenantId, id, status) {
      await withTenant(db, tenantId, (tx) =>
        tx
          .update(pendingQuestions)
          .set({ status })
          .where(
            and(
              eq(pendingQuestions.tenantId, tenantId),
              eq(pendingQuestions.id, id),
              eq(pendingQuestions.status, "open"),
            ),
          ),
      );
    },

    async recordAiUsage({ tenantId, inboundMessageId, usage }) {
      await withTenant(db, tenantId, (tx) => insertUsage(tx, tenantId, inboundMessageId, usage));
    },

    async sumAiUsageForUser({ tenantId, userId }) {
      const [row] = await withTenant(db, tenantId, (tx) =>
        tx
          .select({
            calls: sql<number>`count(*)::int`,
            cost: sql<number>`coalesce(sum(${aiUsage.costUsdMicros}), 0)::bigint`,
          })
          .from(aiUsage)
          .innerJoin(
            inboundMessages,
            and(
              eq(inboundMessages.tenantId, aiUsage.tenantId),
              eq(inboundMessages.id, aiUsage.inboundMessageId),
            ),
          )
          .where(and(eq(aiUsage.tenantId, tenantId), eq(inboundMessages.userId, userId))),
      );
      return { calls: Number(row?.calls ?? 0), costUsdMicros: Number(row?.cost ?? 0) };
    },
  };
}
