import { PAID_PLANS } from "@app/core";
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import {
  appendOnly,
  authCanInsert,
  cents,
  createdAt,
  oneOf,
  primaryId,
  tenantIsolation,
} from "./_shared";
import { memberships, tenantId, units, users } from "./tenants";

const instant = (name: string) => timestamp(name, { withTimezone: true });
const row = () => ({ id: primaryId(), tenantId: tenantId(), createdAt: createdAt() });
const cycle = ["monthly", "annual"];

/** tenants conserva plano, situação e prazo. Somente confirmação muda billing_kind para contract. */
export const subscriptions = pgTable(
  "subscriptions",
  {
    ...row(),
    billingKind: text("billing_kind").notNull().default("trial"),
    subscriptionRef: text("subscription_ref"),
    version: integer("version").notNull().default(1),
    lastSequence: integer("last_sequence").notNull().default(0),
    billingCycle: text("billing_cycle"),
    contractedUnits: integer("contracted_units"),
    founderEligible: boolean("founder_eligible").notNull().default(false),
    nextBillingOn: date("next_billing_on"),
    paymentMethodLabel: text("payment_method_label"),
    scheduledChange: jsonb("scheduled_change"),
    restrictionReason: text("restriction_reason"),
    cancellationId: uuid("cancellation_id"),
    canceledAt: instant("canceled_at"),
    canceledBy: uuid("canceled_by"),
    cancellationReason: text("cancellation_reason"),
    cancellationText: text("cancellation_text"),
    reconcileAt: instant("reconcile_at").notNull().defaultNow(),
  },
  (t) => [
    unique("subscriptions_tenant_unique").on(t.tenantId),
    unique("subscriptions_ref_unique").on(t.subscriptionRef),
    index("subscriptions_reconcile_idx").on(t.reconcileAt),
    oneOf("subscriptions_billing_kind_check", "billing_kind", [
      "trial",
      "pending",
      "contract",
      "unresolved",
    ]),
    oneOf("subscriptions_cycle_check", "billing_cycle", cycle),
    oneOf("subscriptions_restriction_check", "restriction_reason", [
      "unknown",
      "inconsistent",
      "trial_expired",
      "overdue",
    ]),
    check("subscriptions_cursor_check", sql`${t.version}>0 and ${t.lastSequence}>=0`),
    check(
      "subscriptions_contract_check",
      sql`case when billing_kind='contract' then billing_cycle is not null and contracted_units is not null and contracted_units>0 and subscription_ref is not null else billing_cycle is null and contracted_units is null end`,
    ),
    check(
      "subscriptions_cancellation_check",
      sql`(num_nonnulls(cancellation_id,canceled_at,canceled_by,cancellation_reason)=4 or num_nonnulls(cancellation_id,canceled_at,canceled_by,cancellation_reason,cancellation_text)=0)`,
    ),
    foreignKey({
      name: "subscriptions_cancel_actor_fk",
      columns: [t.tenantId, t.canceledBy],
      foreignColumns: [memberships.tenantId, memberships.userId],
    }),
    tenantIsolation("subscriptions"),
    authCanInsert("subscriptions"),
  ],
);

// tenant_id é a chave candidata de subscriptions (uma única assinatura por empresa).
const child = () => ({
  ...row(),
  tenantId: uuid("tenant_id")
    .notNull()
    .references(() => subscriptions.tenantId),
});
export const subscriptionInvoices = pgTable(
  "subscription_invoices",
  {
    ...child(),
    invoiceRef: text("invoice_ref").notNull(),
    issuedOn: date("issued_on").notNull(),
    dueOn: date("due_on").notNull(),
    amountCents: cents("amount_cents").notNull(),
    plan: text("plan").notNull(),
    billingCycle: text("billing_cycle").notNull(),
    status: text("status").notNull().default("open"),
    paidAt: instant("paid_at"),
  },
  (t) => [
    unique("subscription_invoices_ref_unique").on(t.tenantId, t.invoiceRef),
    unique("subscription_invoices_tenant_id_unique").on(t.tenantId, t.id),
    index("subscription_invoices_due_idx").on(t.tenantId, t.dueOn).where(sql`status='open'`),
    oneOf("subscription_invoices_status_check", "status", ["open", "paid", "void"]),
    oneOf("subscription_invoices_plan_check", "plan", PAID_PLANS),
    oneOf("subscription_invoices_cycle_check", "billing_cycle", cycle),
    check("subscription_invoices_amount_check", sql`amount_cents between 0 and 9007199254740991`),
    check("subscription_invoices_paid_check", sql`(status='paid')=(paid_at is not null)`),
    tenantIsolation("subscription_invoices"),
  ],
);

/** Cotações imutáveis. O ID referencia a seleção e o preço calculados pelo servidor. */
export const subscriptionQuotes = pgTable(
  "subscription_quotes",
  {
    ...child(),
    userId: uuid("user_id").notNull(),
    version: integer("version").notNull(),
    catalogVersion: text("catalog_version").notNull(),
    plan: text("plan").notNull(),
    billingCycle: text("billing_cycle").notNull(),
    contractedUnits: integer("contracted_units").notNull(),
    totalCents: cents("total_cents").notNull(),
    discountCents: cents("discount_cents").notNull(),
    effectiveOn: date("effective_on").notNull(),
    expiresAt: instant("expires_at").notNull(),
  },
  (t) => [
    unique("subscription_quotes_owner_unique").on(t.tenantId, t.userId, t.id),
    foreignKey({
      name: "subscription_quotes_owner_fk",
      columns: [t.tenantId, t.userId],
      foreignColumns: [memberships.tenantId, memberships.userId],
    }),
    oneOf("subscription_quotes_plan_check", "plan", PAID_PLANS),
    oneOf("subscription_quotes_cycle_check", "billing_cycle", cycle),
    check(
      "subscription_quotes_values_check",
      sql`version>0 and contracted_units>0 and total_cents between 0 and 9007199254740991 and discount_cents between 0 and 9007199254740991`,
    ),
    ...appendOnly("subscription_quotes"),
  ],
);

export const subscriptionCommands = pgTable(
  "subscription_commands",
  {
    ...child(),
    userId: uuid("user_id").notNull(),
    clientRequestId: uuid("client_request_id").notNull(),
    action: text("action").notNull(),
    expectedVersion: integer("expected_version").notNull(),
    quoteId: uuid("quote_id"),
    invoiceId: uuid("invoice_id"),
    cancellationId: uuid("cancellation_id"),
    status: text("status").notNull().default("pending"),
    nextAction: text("next_action"),
  },
  (t) => [
    unique("subscription_commands_tenant_id_unique").on(t.tenantId, t.id),
    uniqueIndex("subscription_commands_request_unique").on(t.tenantId, t.userId, t.clientRequestId),
    foreignKey({
      name: "subscription_commands_owner_fk",
      columns: [t.tenantId, t.userId],
      foreignColumns: [memberships.tenantId, memberships.userId],
    }),
    foreignKey({
      name: "subscription_commands_quote_fk",
      columns: [t.tenantId, t.userId, t.quoteId],
      foreignColumns: [
        subscriptionQuotes.tenantId,
        subscriptionQuotes.userId,
        subscriptionQuotes.id,
      ],
    }),
    foreignKey({
      name: "subscription_commands_invoice_fk",
      columns: [t.tenantId, t.invoiceId],
      foreignColumns: [subscriptionInvoices.tenantId, subscriptionInvoices.id],
    }),
    oneOf("subscription_commands_status_check", "status", ["pending", "applied", "failed"]),
    check(
      "subscription_commands_action_check",
      sql`expected_version>0 and num_nonnulls(quote_id,invoice_id,cancellation_id)=1 and
 ((action='changePlan' and quote_id is not null) or (action='regularize' and invoice_id is not null) or (action in ('cancel','reverse') and cancellation_id is not null))`,
    ),
    tenantIsolation("subscription_commands"),
  ],
);

/** Somente campos normalizados pelo adaptador, sem o corpo recebido do provedor. */
export const subscriptionEvents = pgTable(
  "subscription_events",
  {
    ...child(),
    providerEventId: text("provider_event_id").notNull(),
    sequence: integer("sequence").notNull(),
    kind: text("kind").notNull(),
    occurredAt: instant("occurred_at").notNull(),
    commandId: uuid("command_id"),
    details: jsonb("details").notNull(),
  },
  (t) => [
    unique("subscription_events_identity_unique").on(t.tenantId, t.providerEventId),
    unique("subscription_events_sequence_unique").on(t.tenantId, t.sequence),
    check("subscription_events_sequence_check", sql`sequence>0`),
    foreignKey({
      name: "subscription_events_command_fk",
      columns: [t.tenantId, t.commandId],
      foreignColumns: [subscriptionCommands.tenantId, subscriptionCommands.id],
    }),
    ...appendOnly("subscription_events"),
  ],
);

export const subscriptionEffects = pgTable(
  "subscription_effects",
  {
    ...child(),
    generation: uuid("generation").notNull(),
    action: text("action").notNull(),
    milestone: text("milestone").notNull(),
    recipientId: uuid("recipient_id"),
    commandId: uuid("command_id"),
    dueAt: instant("due_at").notNull(),
    attempts: integer("attempts").notNull().default(0),
    completedAt: instant("completed_at"),
  },
  (t) => [
    unique("subscription_effects_once")
      .on(t.tenantId, t.generation, t.action, t.milestone, t.recipientId)
      .nullsNotDistinct(),
    index("subscription_effects_pending_idx").on(t.dueAt).where(sql`completed_at is null`),
    foreignKey({
      name: "subscription_effects_recipient_fk",
      columns: [t.tenantId, t.recipientId],
      foreignColumns: [memberships.tenantId, memberships.userId],
    }),
    foreignKey({
      name: "subscription_effects_command_fk",
      columns: [t.tenantId, t.commandId],
      foreignColumns: [subscriptionCommands.tenantId, subscriptionCommands.id],
    }),
    tenantIsolation("subscription_effects"),
  ],
);

/** Cada retrato vale em [valid_from, próximo valid_from). A projeção inclui o relógio do teste e da dívida. */
export const subscriptionIntervals = pgTable(
  "subscription_intervals",
  {
    ...row(),
    validFrom: instant("valid_from").notNull(),
    ordinal: bigint("ordinal", { mode: "bigint" }).generatedAlwaysAsIdentity(),
    recordedXid: text("recorded_xid").notNull().default(sql`pg_current_xact_id()::text`),
    snapshot: jsonb("snapshot").notNull(),
  },
  (t) => [
    index("subscription_intervals_at_idx").on(t.tenantId, t.validFrom, t.ordinal),
    ...appendOnly("subscription_intervals"),
  ],
);

/** Um fato por linha de origem. Sem IDs: empresa. Um ID: vínculo ou unidade.
 * Ambos os IDs: inclusão ou remoção do acesso à unidade. */
export const subscriptionRouting = pgTable(
  "subscription_routing",
  {
    ...row(),
    membershipId: uuid("membership_id"),
    unitId: uuid("unit_id"),
    userId: uuid("user_id").references(() => users.id),
    validFrom: instant("valid_from").notNull(),
    ordinal: bigint("ordinal", { mode: "bigint" }).generatedAlwaysAsIdentity(),
    recordedXid: text("recorded_xid").notNull().default(sql`pg_current_xact_id()::text`),
    snapshot: jsonb("snapshot").notNull(),
  },
  (t) => [
    foreignKey({
      name: "subscription_routing_membership_fk",
      columns: [t.tenantId, t.membershipId],
      foreignColumns: [memberships.tenantId, memberships.id],
    }),
    foreignKey({
      name: "subscription_routing_unit_fk",
      columns: [t.tenantId, t.unitId],
      foreignColumns: [units.tenantId, units.id],
    }),
    check(
      "subscription_routing_person_check",
      sql`(user_id is not null)=(membership_id is not null and unit_id is null)`,
    ),
    index("subscription_routing_at_idx").on(t.tenantId, t.membershipId, t.unitId, t.ordinal.desc()),
    index("subscription_routing_user_idx").on(t.userId, t.tenantId).where(sql`user_id is not null`),
    ...appendOnly("subscription_routing"),
  ],
);

export const subscriptionPackages = pgTable(
  "subscription_packages",
  {
    ...child(),
    userId: uuid("user_id").notNull(),
    clientRequestId: uuid("client_request_id"),
    generation: uuid("generation"),
    status: text("status").notNull().default("queued"),
    errorCode: text("error_code"),
    selection: jsonb("selection").notNull(),
    notifiedAt: instant("notified_at"),
    deliveryUntil: instant("delivery_until"),
  },
  (t) => [
    unique("subscription_packages_tenant_id_unique").on(t.tenantId, t.id),
    uniqueIndex("subscription_packages_request_unique")
      .on(t.tenantId, t.userId, t.clientRequestId)
      .where(sql`client_request_id is not null`),
    uniqueIndex("subscription_packages_delivery_unique")
      .on(t.tenantId, t.userId, t.generation)
      .where(sql`client_request_id is null`),
    check(
      "subscription_packages_source_check",
      sql`client_request_id is not null or generation is not null`,
    ),
    oneOf("subscription_packages_status_check", "status", [
      "queued",
      "generating",
      "ready",
      "failed",
    ]),
    foreignKey({
      name: "subscription_packages_owner_fk",
      columns: [t.tenantId, t.userId],
      foreignColumns: [memberships.tenantId, memberships.userId],
    }),
    tenantIsolation("subscription_packages"),
  ],
);

export const subscriptionParts = pgTable(
  "subscription_parts",
  {
    ...row(),
    packageId: uuid("package_id").notNull(),
    position: integer("position").notNull(),
    rowCount: integer("row_count").notNull(),
    fileKey: text("file_key"),
    expiresAt: instant("expires_at"),
    linkHash: text("link_hash"),
    linkExpiresAt: instant("link_expires_at"),
  },
  (t) => [
    unique("subscription_parts_position_unique").on(t.tenantId, t.packageId, t.position),
    foreignKey({
      name: "subscription_parts_package_fk",
      columns: [t.tenantId, t.packageId],
      foreignColumns: [subscriptionPackages.tenantId, subscriptionPackages.id],
    }),
    check("subscription_parts_size_check", sql`position>=0 and row_count between 0 and 100000`),
    check(
      "subscription_parts_link_check",
      sql`(link_hash is null and link_expires_at is null) or (link_hash is not null and link_expires_at is not null and expires_at is not null and link_expires_at<=expires_at)`,
    ),
    tenantIsolation("subscription_parts"),
  ],
);

/** Prova residual sem conteúdo pessoal, escrita pela transação administrativa da eliminação. */
export const subscriptionPurges = pgTable(
  "subscription_purges",
  {
    ...row(),
    generation: uuid("generation").notNull(),
    counts: jsonb("counts").notNull(),
    verifiedAt: instant("verified_at"),
  },
  (t) => [
    unique("subscription_purges_generation_unique").on(t.tenantId, t.generation),
    tenantIsolation("subscription_purges"),
  ],
);
