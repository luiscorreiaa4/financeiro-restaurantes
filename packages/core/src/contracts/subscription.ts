import { z } from "zod";
import type { AccountStatus } from "../signup/signup-defaults";
import {
  type BillingCycle,
  PAID_PLANS,
  type PaidPlan,
  type SubscriptionPlan,
} from "../subscription/catalog";
import type { PaymentStatus, RestrictionReason } from "../subscription/policy";
import type { PlanDirection } from "../subscription/pricing";
import { businessDateSchema, centsSchema, idSchema, timestampSchema } from "./entries";
import { EXPORT_MAX_ROWS, EXPORT_STATUSES, exportLinkResponseSchema } from "./exports";

// Contrato da API de assinatura, cobrança e portabilidade integral (RF37, RF29, DD-55, Spec §7).
// Somente schemas Zod estritos e tipos inferidos, sem dependência de infra.

type Exhaustive<Union, Listed extends Union> = [Union] extends [Listed] ? true : never;

export const SUBSCRIPTION_PAID_PLANS = PAID_PLANS;
export const SUBSCRIPTION_PLANS = [
  "trial",
  ...PAID_PLANS,
] as const satisfies readonly SubscriptionPlan[];
export const BILLING_CYCLES = ["monthly", "annual"] as const satisfies readonly BillingCycle[];
export const OPEN_ACCOUNT_STATUSES = [
  "active",
  "read_only",
  "canceled",
] as const satisfies readonly Exclude<AccountStatus, "closed">[];
export const RESTRICTION_REASONS = [
  "trial_expired",
  "overdue",
  "unknown",
  "inconsistent",
] as const satisfies readonly RestrictionReason[];
export const PAYMENT_STATUSES = [
  "up_to_date",
  "pending",
  "overdue",
] as const satisfies readonly PaymentStatus[];
export const PLAN_DIRECTIONS = [
  "initial",
  "upgrade",
  "downgrade",
  "equivalent",
] as const satisfies readonly PlanDirection[];

const _paidPlans: Exhaustive<PaidPlan, (typeof SUBSCRIPTION_PAID_PLANS)[number]> = true;
const _plans: Exhaustive<SubscriptionPlan, (typeof SUBSCRIPTION_PLANS)[number]> = true;
const _cycles: Exhaustive<BillingCycle, (typeof BILLING_CYCLES)[number]> = true;
const _openStatuses: Exhaustive<
  Exclude<AccountStatus, "closed">,
  (typeof OPEN_ACCOUNT_STATUSES)[number]
> = true;
const _accountStatuses: Exhaustive<
  AccountStatus,
  (typeof OPEN_ACCOUNT_STATUSES)[number] | "closed"
> = true;
const _restrictions: Exhaustive<RestrictionReason, (typeof RESTRICTION_REASONS)[number]> = true;
const _payments: Exhaustive<PaymentStatus, (typeof PAYMENT_STATUSES)[number]> = true;
const _directions: Exhaustive<PlanDirection, (typeof PLAN_DIRECTIONS)[number]> = true;
void [
  _paidPlans,
  _plans,
  _cycles,
  _openStatuses,
  _accountStatuses,
  _restrictions,
  _payments,
  _directions,
];

/** Motivos de cancelamento de RF37.R5 (alinhados à validação de B2). */
export const CANCELLATION_REASONS = [
  "price",
  "unused",
  "missing_feature",
  "restaurant_closed",
  "switched",
  "other",
] as const;
export const CANCELLATION_REASON_TEXT_MAX = 1000;

/** Meio de pagamento somente por tipo, nunca dados ou número de cartão (RF37.R4). */
export const SUBSCRIPTION_PAYMENT_METHODS = ["pix", "boleto", "card"] as const;

export const SUBSCRIPTION_COMMAND_ACTIONS = [
  "changePlan",
  "cancel",
  "reverse",
  "regularize",
] as const;
export const SUBSCRIPTION_COMMAND_RESULT_STATUSES = ["applied", "pending"] as const;

/**
 * Códigos fixos de erro mínimo da F9 (Spec §7), alinhados ao padrão da API (`invalid_request`
 * no 400 e `context_invalid` em `requireTenantRoute`). `401` segue com o cliente global e
 * `plan_limits_exceeded` usa forma estruturada (CA04).
 */
export const SUBSCRIPTION_SIMPLE_ERROR_CODES = [
  "invalid_request",
  "forbidden",
  "origin_forbidden",
  "context_invalid",
  "account_read_only",
  "account_canceled",
  "account_closed",
  "not_found",
  "context_changed",
  "subscription_stale",
  "quote_expired",
  "already_submitted",
  "command_pending",
  "link_expired",
  "invalid_selection",
  "founder_ineligible",
  "catalog_incomplete",
  "rate_limited",
  "service_unavailable",
] as const;

export const FULL_EXPORT_ERROR_CODES = [
  "forbidden",
  "generation_failed",
  "delivery_unavailable",
] as const;

/** Validade técnica proposta da cotação em minutos (Spec §7). */
export const QUOTE_TTL_MINUTES = 15;
export const INVOICE_CURSOR_MAX = 512;
export const INVOICE_PAGE_DEFAULT = 20;
export const INVOICE_PAGE_MAX = 100;

const INT32_MAX = 2_147_483_647;
const positiveIntSchema = z.int().min(1).max(INT32_MAX);
const countSchema = z.int().min(0).max(INT32_MAX);

const UUID_SEGMENT = "[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const B2_SIM_NEXT_ACTION_RE = new RegExp(`^sim-${UUID_SEGMENT}$`, "i");
const CARD_LIKE_RE = /(?:\d[\s_-]?){13,}/;

/** Chave de idempotência gerada no cliente: exige UUID v4. */
export const clientRequestIdSchema = z
  .uuid()
  .refine((value) => UUID_V4_RE.test(value), { message: "uuid_v4_required" });

/**
 * Instrução opaca do adaptador de cobrança (compatível com `sim-${commandId}` emitido na B2),
 * recusando números em formato de cartão e URLs externas.
 */
export const opaqueNextActionSchema = z
  .string()
  .regex(/^[a-zA-Z0-9_-]{1,96}$/)
  .refine((value) => B2_SIM_NEXT_ACTION_RE.test(value) || !CARD_LIKE_RE.test(value), {
    message: "card_data_forbidden",
  });

// ---------------------------------------------------------------------------------------
// Visão da assinatura (GET /api/subscription e variante limitada pós-D90)
// ---------------------------------------------------------------------------------------

export const unitPricesSchema = z
  .strictObject({
    firstUnitCents: z.int().min(1),
    additionalUnitCents: centsSchema,
  })
  .refine((prices) => prices.additionalUnitCents < prices.firstUnitCents, {
    path: ["additionalUnitCents"],
    message: "additional_unit_not_discounted",
  });

export const catalogPlanOptionSchema = z.strictObject({
  plan: z.enum(SUBSCRIPTION_PAID_PLANS),
  /** Nulo enquanto P03 não fixar os limites comerciais. */
  maxUnits: positiveIntSchema.nullable(),
  maxUsers: positiveIntSchema.nullable(),
  queriesPerMonth: countSchema.nullable(),
  prices: z.strictObject({
    monthly: unitPricesSchema.nullable(),
    annual: unitPricesSchema.nullable(),
  }),
});

export const subscriptionUsageSchema = z.strictObject({
  activeUnits: countSchema,
  countedUsers: countSchema,
  queriesThisMonth: countSchema,
});

export const subscriptionLimitsSchema = z.strictObject({
  maxUnits: positiveIntSchema.nullable(),
  maxUsers: positiveIntSchema.nullable(),
  queriesPerMonth: countSchema.nullable(),
});

export const scheduledChangeSchema = z.strictObject({
  commandId: idSchema,
  plan: z.enum(SUBSCRIPTION_PAID_PLANS),
  billingCycle: z.enum(BILLING_CYCLES),
  contractedUnits: positiveIntSchema,
  effectiveOn: businessDateSchema,
});

export const subscriptionActorRefSchema = z.strictObject({
  id: idSchema,
  name: z.string().min(1).max(200),
});

export const subscriptionCancellationSchema = z.strictObject({
  id: idSchema,
  requestedBy: subscriptionActorRefSchema,
  requestedAt: timestampSchema,
  reason: z.enum(CANCELLATION_REASONS),
  reasonText: z.string().max(CANCELLATION_REASON_TEXT_MAX).nullable(),
});

export const subscriptionActionsSchema = z.strictObject({
  canQuote: z.boolean(),
  canChangePlan: z.boolean(),
  canCancel: z.boolean(),
  canReverse: z.boolean(),
  canRegularize: z.boolean(),
  canViewInvoices: z.boolean(),
  canExportFull: z.boolean(),
});

export const limitedSubscriptionActionsSchema = z.strictObject({
  canAccessDelivery: z.boolean(),
  canReverse: z.boolean(),
});

export const fullSubscriptionViewSchema = z
  .strictObject({
    mode: z.literal("full"),
    version: positiveIntSchema,
    catalogVersion: z.string().min(1).max(64),
    accountStatus: z.enum(OPEN_ACCOUNT_STATUSES),
    restrictionReason: z.enum(RESTRICTION_REASONS).nullable(),
    plan: z.enum(SUBSCRIPTION_PLANS),
    billingCycle: z.enum(BILLING_CYCLES).nullable(),
    contractedUnits: positiveIntSchema.nullable(),
    trialEndsAt: timestampSchema.nullable(),
    paymentStatus: z.enum(PAYMENT_STATUSES).nullable(),
    nextBillingOn: businessDateSchema.nullable(),
    paymentMethodLabel: z.enum(SUBSCRIPTION_PAYMENT_METHODS).nullable(),
    usage: subscriptionUsageSchema,
    limits: subscriptionLimitsSchema,
    catalog: z
      .array(catalogPlanOptionSchema)
      .max(SUBSCRIPTION_PAID_PLANS.length)
      .refine((items) => new Set(items.map((item) => item.plan)).size === items.length, {
        message: "duplicated_plan",
      }),
    scheduledChange: scheduledChangeSchema.nullable(),
    cancellation: subscriptionCancellationSchema.nullable(),
    dataAvailableUntil: businessDateSchema.nullable(),
    deliveryUntil: timestampSchema.nullable(),
    actions: subscriptionActionsSchema,
  })
  .superRefine((view, ctx) => {
    if (view.accountStatus !== "canceled" && view.cancellation !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["cancellation"],
        message: "cancellation_only_when_canceled",
      });
    }
    if (view.accountStatus === "read_only" && view.restrictionReason === null) {
      ctx.addIssue({
        code: "custom",
        path: ["restrictionReason"],
        message: "read_only_requires_restriction_reason",
      });
    }
    if (view.accountStatus === "active" && view.restrictionReason !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["restrictionReason"],
        message: "active_with_restriction_reason",
      });
    }
    if (view.accountStatus === "active" && view.paymentStatus === "overdue") {
      ctx.addIssue({
        code: "custom",
        path: ["paymentStatus"],
        message: "active_with_overdue_payment",
      });
    }
  });

/**
 * Variante limitada pós-D90 (RF37.R6, DD-55): apenas situação, versão, cancelamento,
 * prazo, pacote do destinatário e capacidades de entrega/reversão, sem plano, preços,
 * faturas ou uso.
 */
export const limitedSubscriptionViewSchema = z
  .strictObject({
    mode: z.literal("limited"),
    accountStatus: z.literal("canceled"),
    version: positiveIntSchema,
    cancellationId: idSchema,
    deliveryUntil: timestampSchema.nullable(),
    deliveryPackageId: idSchema.nullable(),
    actions: limitedSubscriptionActionsSchema,
  })
  .refine((view) => !view.actions.canAccessDelivery || view.deliveryPackageId !== null, {
    path: ["deliveryPackageId"],
    message: "delivery_available_without_package",
  });

export const subscriptionViewSchema = z.discriminatedUnion("mode", [
  fullSubscriptionViewSchema,
  limitedSubscriptionViewSchema,
]);

// ---------------------------------------------------------------------------------------
// Faturas (GET /api/subscription/invoices)
// ---------------------------------------------------------------------------------------

export const invoiceQuerySchema = z.strictObject({
  cursor: z.string().min(1).max(INVOICE_CURSOR_MAX).optional(),
  limit: z.coerce
    .number<string | number>()
    .int()
    .min(1)
    .max(INVOICE_PAGE_MAX)
    .default(INVOICE_PAGE_DEFAULT),
});

export const invoiceItemSchema = z
  .strictObject({
    id: idSchema,
    issuedOn: businessDateSchema,
    dueOn: businessDateSchema,
    amountCents: centsSchema,
    paymentStatus: z.enum(PAYMENT_STATUSES),
    plan: z.enum(SUBSCRIPTION_PAID_PLANS),
    billingCycle: z.enum(BILLING_CYCLES),
  })
  .refine((invoice) => invoice.dueOn >= invoice.issuedOn, {
    path: ["dueOn"],
    message: "due_before_issued",
  });

export const invoicePageSchema = z.strictObject({
  items: z.array(invoiceItemSchema),
  nextCursor: z.string().min(1).max(INVOICE_CURSOR_MAX).nullable(),
});

// ---------------------------------------------------------------------------------------
// Cotação (POST /api/subscription/quote)
// ---------------------------------------------------------------------------------------

export const quoteRequestSchema = z.strictObject({
  plan: z.enum(SUBSCRIPTION_PAID_PLANS),
  billingCycle: z.enum(BILLING_CYCLES),
  contractedUnits: positiveIntSchema,
  expectedVersion: positiveIntSchema,
});

export const quoteResponseSchema = z.strictObject({
  quoteId: idSchema,
  expiresAt: timestampSchema,
  version: positiveIntSchema,
  catalogVersion: z.string().min(1).max(64),
  totalCents: centsSchema,
  discountCents: centsSchema,
  effectiveOn: businessDateSchema,
  direction: z.enum(PLAN_DIRECTIONS),
  excessUnits: countSchema,
  excessUsers: countSchema,
});

// ---------------------------------------------------------------------------------------
// Comandos e resultados (PATCH /api/subscription)
// ---------------------------------------------------------------------------------------

const commandEnvelope = {
  expectedVersion: positiveIntSchema,
  clientRequestId: clientRequestIdSchema,
};

export const changePlanCommandSchema = z.strictObject({
  ...commandEnvelope,
  action: z.literal("changePlan"),
  quoteId: idSchema,
});

export const cancelSubscriptionCommandSchema = z.strictObject({
  ...commandEnvelope,
  action: z.literal("cancel"),
  reason: z.enum(CANCELLATION_REASONS),
  reasonText: z.string().trim().max(CANCELLATION_REASON_TEXT_MAX).optional(),
});

export const reverseCancellationCommandSchema = z.strictObject({
  ...commandEnvelope,
  action: z.literal("reverse"),
  cancellationId: idSchema,
});

export const regularizeSubscriptionCommandSchema = z.strictObject({
  ...commandEnvelope,
  action: z.literal("regularize"),
  invoiceId: idSchema,
});

export const subscriptionCommandSchema = z.discriminatedUnion("action", [
  changePlanCommandSchema,
  cancelSubscriptionCommandSchema,
  reverseCancellationCommandSchema,
  regularizeSubscriptionCommandSchema,
]);

export const subscriptionResultSchema = z
  .strictObject({
    commandId: idSchema,
    status: z.enum(SUBSCRIPTION_COMMAND_RESULT_STATUSES),
    subscription: subscriptionViewSchema,
    nextAction: opaqueNextActionSchema.nullable(),
  })
  .refine((result) => result.status !== "applied" || result.nextAction === null, {
    path: ["nextAction"],
    message: "applied_with_next_action",
  });

// ---------------------------------------------------------------------------------------
// Erros estruturados da F9 (Spec §7, CA04)
// ---------------------------------------------------------------------------------------

/** Exceção CA04 ao erro mínimo: informa apenas contagens excedentes, sem nomes. */
export const planLimitsExceededErrorSchema = z
  .strictObject({
    code: z.literal("plan_limits_exceeded"),
    excessUnits: countSchema,
    excessUsers: countSchema,
  })
  .refine((error) => error.excessUnits > 0 || error.excessUsers > 0, {
    message: "expected_positive_excess",
  });

export const subscriptionSimpleErrorSchema = z.strictObject({
  code: z.enum(SUBSCRIPTION_SIMPLE_ERROR_CODES),
});

export const subscriptionErrorSchema = z.union([
  planLimitsExceededErrorSchema,
  subscriptionSimpleErrorSchema,
]);

// ---------------------------------------------------------------------------------------
// Dono sem unidade ativa (GET /api/restricted/owned)
// ---------------------------------------------------------------------------------------

export const ownedSubscriptionItemSchema = z.strictObject({
  membershipId: idSchema,
  tenantName: z.string().min(1).max(200),
  accountStatus: z.enum(OPEN_ACCOUNT_STATUSES),
});

export const ownedSubscriptionListSchema = z.strictObject({
  items: z.array(ownedSubscriptionItemSchema),
});

// ---------------------------------------------------------------------------------------
// Portabilidade integral (/api/subscription/exports e /api/restricted/owned/:id/exports)
// ---------------------------------------------------------------------------------------

export const fullExportRequestSchema = z.strictObject({
  clientRequestId: clientRequestIdSchema,
});

export const fullExportCreateResponseSchema = z.strictObject({
  id: idSchema,
  status: z.enum(EXPORT_STATUSES),
});

export const fullExportPartSchema = z
  .strictObject({
    id: idSchema,
    position: countSchema,
    rowCount: z.int().min(0).max(EXPORT_MAX_ROWS),
    available: z.boolean(),
    expiresAt: timestampSchema.nullable(),
  })
  .refine((part) => !part.available || part.expiresAt !== null, {
    path: ["expiresAt"],
    message: "available_part_without_expiry",
  });

export const fullExportPackageSchema = z
  .strictObject({
    id: idSchema,
    status: z.enum(EXPORT_STATUSES),
    parts: z.array(fullExportPartSchema),
    errorCode: z.enum(FULL_EXPORT_ERROR_CODES).nullable(),
  })
  .superRefine((pkg, ctx) => {
    for (let index = 1; index < pkg.parts.length; index += 1) {
      const previous = pkg.parts[index - 1];
      const current = pkg.parts[index];
      if (previous && current && current.position <= previous.position) {
        ctx.addIssue({
          code: "custom",
          path: ["parts", index, "position"],
          message: "parts_not_ordered",
        });
      }
    }
    if (pkg.status === "failed" && pkg.errorCode === null) {
      ctx.addIssue({
        code: "custom",
        path: ["errorCode"],
        message: "failed_without_error_code",
      });
    }
    if (pkg.status !== "failed" && pkg.errorCode !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["errorCode"],
        message: "unexpected_error_code",
      });
    }
  });

const FULL_EXPORT_DOWNLOAD_URL_RE = new RegExp(
  `^/api/(?:subscription/exports/${UUID_SEGMENT}|restricted/owned/${UUID_SEGMENT}/exports/${UUID_SEGMENT})/parts/${UUID_SEGMENT}/download\\?(?:t|token)=[A-Za-z0-9_-]{1,256}$`,
  "i",
);

export const fullExportDownloadUrlSchema = z
  .string()
  .regex(FULL_EXPORT_DOWNLOAD_URL_RE, "invalid_full_export_download_url");

/** Reusa a forma de `exportLinkResponseSchema` sem ampliar o guard da exportação comum. */
export const fullExportLinkResponseSchema = z.strictObject({
  ...exportLinkResponseSchema.shape,
  url: fullExportDownloadUrlSchema,
});

// ---------------------------------------------------------------------------------------
// Tipos inferidos
// ---------------------------------------------------------------------------------------

export type OpenAccountStatus = (typeof OPEN_ACCOUNT_STATUSES)[number];
export type CancellationReason = (typeof CANCELLATION_REASONS)[number];
export type SubscriptionPaymentMethod = (typeof SUBSCRIPTION_PAYMENT_METHODS)[number];
export type SubscriptionCommandAction = (typeof SUBSCRIPTION_COMMAND_ACTIONS)[number];
export type SubscriptionCommandResultStatus = (typeof SUBSCRIPTION_COMMAND_RESULT_STATUSES)[number];
export type SubscriptionSimpleErrorCode = (typeof SUBSCRIPTION_SIMPLE_ERROR_CODES)[number];
export type FullExportErrorCode = (typeof FULL_EXPORT_ERROR_CODES)[number];

export type UnitPricesDto = z.infer<typeof unitPricesSchema>;
export type CatalogPlanOption = z.infer<typeof catalogPlanOptionSchema>;
export type SubscriptionUsage = z.infer<typeof subscriptionUsageSchema>;
export type SubscriptionLimits = z.infer<typeof subscriptionLimitsSchema>;
export type ScheduledChange = z.infer<typeof scheduledChangeSchema>;
export type SubscriptionActorRef = z.infer<typeof subscriptionActorRefSchema>;
export type SubscriptionCancellation = z.infer<typeof subscriptionCancellationSchema>;
export type SubscriptionActions = z.infer<typeof subscriptionActionsSchema>;
export type LimitedSubscriptionActions = z.infer<typeof limitedSubscriptionActionsSchema>;
export type FullSubscriptionView = z.infer<typeof fullSubscriptionViewSchema>;
export type LimitedSubscriptionView = z.infer<typeof limitedSubscriptionViewSchema>;
export type SubscriptionView = z.infer<typeof subscriptionViewSchema>;
export type InvoiceQuery = z.infer<typeof invoiceQuerySchema>;
export type InvoiceItem = z.infer<typeof invoiceItemSchema>;
export type InvoicePage = z.infer<typeof invoicePageSchema>;
export type QuoteRequest = z.infer<typeof quoteRequestSchema>;
export type QuoteResponse = z.infer<typeof quoteResponseSchema>;
export type ChangePlanCommand = z.infer<typeof changePlanCommandSchema>;
export type CancelSubscriptionCommand = z.infer<typeof cancelSubscriptionCommandSchema>;
export type ReverseCancellationCommand = z.infer<typeof reverseCancellationCommandSchema>;
export type RegularizeSubscriptionCommand = z.infer<typeof regularizeSubscriptionCommandSchema>;
export type SubscriptionCommand = z.infer<typeof subscriptionCommandSchema>;
export type SubscriptionResult = z.infer<typeof subscriptionResultSchema>;
export type PlanLimitsExceededError = z.infer<typeof planLimitsExceededErrorSchema>;
export type SubscriptionSimpleError = z.infer<typeof subscriptionSimpleErrorSchema>;
export type SubscriptionError = z.infer<typeof subscriptionErrorSchema>;
export type OwnedSubscriptionItem = z.infer<typeof ownedSubscriptionItemSchema>;
export type OwnedSubscriptionList = z.infer<typeof ownedSubscriptionListSchema>;
export type FullExportRequest = z.infer<typeof fullExportRequestSchema>;
export type FullExportCreateResponse = z.infer<typeof fullExportCreateResponseSchema>;
export type FullExportPart = z.infer<typeof fullExportPartSchema>;
export type FullExportPackage = z.infer<typeof fullExportPackageSchema>;
export type FullExportLinkResponse = z.infer<typeof fullExportLinkResponseSchema>;
