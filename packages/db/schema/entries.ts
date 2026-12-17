import { sql } from "drizzle-orm";
import {
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  date as pgDate,
  pgPolicy,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import {
  appendOnly,
  cents,
  createdAt,
  internalRole,
  oneOf,
  primaryId,
  tenantIsolation,
} from "./_shared";
import { categories, paymentMethods, salesChannels, suppliers } from "./catalog";
import { imports } from "./imports";
import { inboundMessages } from "./messages";
import { supportGrantActive } from "./support";
import { tenantId, units, users } from "./tenants";

export const ENTRY_TYPES = ["expense", "revenue"] as const;
export const CHANNELS = ["whatsapp", "web", "import", "email", "system"] as const;
export const VERSION_ACTIONS = ["create", "update", "delete", "restore"] as const;
/** Sinais que não impedem a gravação (RF12.R13). */
export const ENTRY_FLAGS = [
  "category_to_review",
  "channel_to_review",
  "possible_duplicate",
  "old_date",
  "amount_to_review",
] as const;

/**
 * Lançamento. Nunca é apagado: `deleted_at` marca o soft delete e cada mudança gera uma
 * linha em `entry_versions`. Taxa e líquido são calculados no domínio (`@app/core`); o
 * banco só garante a consistência (`net = amount - fee`).
 */
export const entries = pgTable(
  "entries",
  {
    id: primaryId(),
    tenantId: tenantId(),
    unitId: uuid("unit_id").notNull(),
    type: text("type").notNull(),
    occurredOn: pgDate("occurred_on", { mode: "string" }).notNull(),
    /** Data de pagamento ou recebimento; igual a `occurred_on` quando não informada (RF12.R21). */
    paidOn: pgDate("paid_on", { mode: "string" }).notNull(),
    description: text("description").notNull(),
    quantity: numeric("quantity", { precision: 14, scale: 3, mode: "number" }),
    quantityUnit: text("quantity_unit"),
    /** Pedidos da receita, opcional (RF12.R22, DD-13). */
    orders: integer("orders"),
    amountCents: cents("amount_cents").notNull(),
    feePercentBp: integer("fee_percent_bp").notNull().default(0),
    feeFixedCents: cents("fee_fixed_cents").notNull().default(0),
    feeCents: cents("fee_cents").notNull().default(0),
    netCents: cents("net_cents").notNull(),
    categoryId: uuid("category_id").references(() => categories.id),
    supplierId: uuid("supplier_id"),
    paymentMethodId: uuid("payment_method_id"),
    salesChannelId: uuid("sales_channel_id"),
    inboundMessageId: uuid("inbound_message_id"),
    /** Importação de origem (RF35); `position` é então a linha do arquivo. */
    importId: uuid("import_id"),
    /** Posição dentro da mensagem ou da importação de origem (cada uma pode gerar vários). */
    position: integer("position").notNull().default(0),
    /**
     * Chave de tentativa do lançamento criado pelo painel (RF26.R3): repetir o envio com a
     * mesma chave não grava duas vezes. Nula nos lançamentos do canal e nos antigos. Fica fora
     * do `Entry` de domínio e do retrato da versão.
     */
    clientRequestId: uuid("client_request_id"),
    /** Id da mensagem de confirmação enviada, usado para corrigir por reply. */
    confirmationWaMessageId: text("confirmation_wa_message_id"),
    aiConfidence: numeric("ai_confidence", { precision: 4, scale: 3, mode: "number" }),
    /** Sinais de revisão (RF12.R13): `ENTRY_FLAGS`. */
    flags: text("flags").array().notNull().default(sql`'{}'::text[]`),
    version: integer("version").notNull().default(1),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => users.id),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    /** Quem excluiu, o motivo e até quando é restaurável (RF24). */
    deletedBy: uuid("deleted_by").references(() => users.id),
    deleteReason: text("delete_reason"),
    restorableUntil: pgDate("restorable_until", { mode: "string" }),
  },
  (t) => [
    unique("entries_tenant_id_id_unique").on(t.tenantId, t.id),
    // Reprocessar uma mensagem nunca duplica lançamentos.
    unique("entries_inbound_position_unique").on(t.inboundMessageId, t.position),
    // Chaves compostas: uma referência nunca aponta para dado de outro tenant.
    foreignKey({
      name: "entries_unit_fk",
      columns: [t.tenantId, t.unitId],
      foreignColumns: [units.tenantId, units.id],
    }),
    foreignKey({
      name: "entries_supplier_fk",
      columns: [t.tenantId, t.supplierId],
      foreignColumns: [suppliers.tenantId, suppliers.id],
    }),
    foreignKey({
      name: "entries_payment_method_fk",
      columns: [t.tenantId, t.paymentMethodId],
      foreignColumns: [paymentMethods.tenantId, paymentMethods.id],
    }),
    foreignKey({
      name: "entries_sales_channel_fk",
      columns: [t.tenantId, t.salesChannelId],
      foreignColumns: [salesChannels.tenantId, salesChannels.id],
    }),
    foreignKey({
      name: "entries_inbound_message_fk",
      columns: [t.tenantId, t.inboundMessageId],
      foreignColumns: [inboundMessages.tenantId, inboundMessages.id],
    }),
    foreignKey({
      name: "entries_import_fk",
      columns: [t.tenantId, t.importId],
      foreignColumns: [imports.tenantId, imports.id],
    }),
    // Repetir a gravação de uma importação nunca duplica lançamentos.
    uniqueIndex("entries_import_position_unique")
      .on(t.importId, t.position)
      .where(sql`${t.importId} is not null`),
    // Uma chave por usuário e empresa: a de outro usuário ou de outra empresa não colide (RF26.R3).
    uniqueIndex("entries_client_request_unique")
      .on(t.tenantId, t.createdBy, t.clientRequestId)
      .where(sql`${t.clientRequestId} is not null`),
    // Origem exclusiva: painel (chave), canal (mensagem) ou importação, nunca duas.
    check(
      "entries_origin_exclusive_check",
      sql`num_nonnulls(${t.inboundMessageId}, ${t.clientRequestId}, ${t.importId}) <= 1`,
    ),
    index("entries_unit_date_idx").on(t.tenantId, t.unitId, t.occurredOn),
    index("entries_category_date_idx").on(t.tenantId, t.categoryId, t.occurredOn),
    // Não é único: uma confirmação cobre todos os lançamentos da mensagem (RF16.Obs2).
    index("entries_confirmation_idx")
      .on(t.tenantId, t.confirmationWaMessageId)
      .where(sql`${t.confirmationWaMessageId} is not null`),
    // Lista do painel na ordem padrão (criação, desempate pelo id) e lixeira (RF22.Obs3, RF24).
    index("entries_created_idx").on(t.tenantId, t.createdAt, t.id),
    index("entries_trash_idx").on(t.tenantId, t.deletedAt).where(sql`${t.deletedAt} is not null`),
    oneOf("entries_type_check", "type", ENTRY_TYPES),
    check("entries_amount_check", sql`${t.amountCents} > 0`),
    check(
      "entries_orders_check",
      sql`${t.orders} is null or (${t.orders} > 0 and ${t.type} = 'revenue')`,
    ),
    // Toda receita tem canal (DD-08).
    check(
      "entries_revenue_channel_check",
      sql`${t.type} <> 'revenue' or ${t.salesChannelId} is not null`,
    ),
    check(
      "entries_delete_reason_check",
      sql`${t.deleteReason} is null or char_length(${t.deleteReason}) <= 200`,
    ),
    check("entries_fee_check", sql`${t.feeCents} >= 0 and ${t.feeCents} <= ${t.amountCents}`),
    check("entries_net_check", sql`${t.netCents} = ${t.amountCents} - ${t.feeCents}`),
    check("entries_fee_percent_check", sql`${t.feePercentBp} between 0 and 10000`),
    check("entries_fee_fixed_check", sql`${t.feeFixedCents} >= 0`),
    check("entries_quantity_check", sql`${t.quantity} is null or ${t.quantity} > 0`),
    check(
      "entries_confidence_check",
      sql`${t.aiConfidence} is null or ${t.aiConfidence} between 0 and 1`,
    ),
    tenantIsolation("entries"),
    // Acesso do suporte (C14, C25): a ÚNICA política de `app_internal` aqui (políticas do mesmo
    // papel se somam com OU). Exige autorização vigente do dono para a MESMA empresa e falha
    // fechado na categoria: sem categoria não é sensível; com categoria, ela precisa ser lida
    // (a política de `categories` já esconde sensível e categoria de outra empresa) e ser não
    // sensível e do sistema ou da mesma empresa; o pai da categoria (se houver) também precisa ser
    // legível. Categoria ilegível ou sensível some o lançamento. Lixeira não aparece.
    pgPolicy("entries_internal_support_select", {
      as: "permissive",
      for: "select",
      to: internalRole,
      using: sql`${supportGrantActive("entries.tenant_id")}
        and entries.deleted_at is null
        and (entries.category_id is null or exists (
          select 1 from categories c
           where c.id = entries.category_id
             and c.is_sensitive = false
             and (c.tenant_id is null or c.tenant_id = entries.tenant_id)
             and (c.parent_id is null or exists (select 1 from categories p where p.id = c.parent_id))
        ))`,
    }),
  ],
);

/** Histórico imutável: quem, quando, canal, antes e depois. O papel `app` só lê e acrescenta. */
export const entryVersions = pgTable(
  "entry_versions",
  {
    id: primaryId(),
    tenantId: tenantId(),
    entryId: uuid("entry_id").notNull(),
    version: integer("version").notNull(),
    action: text("action").notNull(),
    before: jsonb("before"),
    after: jsonb("after").notNull(),
    changedBy: uuid("changed_by")
      .notNull()
      .references(() => users.id),
    channel: text("channel").notNull(),
    changedAt: timestamp("changed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("entry_versions_entry_version_unique").on(t.entryId, t.version),
    foreignKey({
      name: "entry_versions_entry_fk",
      columns: [t.tenantId, t.entryId],
      foreignColumns: [entries.tenantId, entries.id],
    }),
    index("entry_versions_tenant_entry_idx").on(t.tenantId, t.entryId),
    oneOf("entry_versions_action_check", "action", VERSION_ACTIONS),
    oneOf("entry_versions_channel_check", "channel", CHANNELS),
    ...appendOnly("entry_versions"),
  ],
);
