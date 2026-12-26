import type {
  CancelSubscriptionCommand,
  CatalogPlanOption,
  ChangePlanCommand,
  FullExportCreateResponse,
  FullExportLinkResponse,
  FullExportPackage,
  FullExportRequest,
  FullSubscriptionView,
  InvoicePage,
  LimitedSubscriptionView,
  OwnedSubscriptionList,
  PlanLimitsExceededError,
  QuoteRequest,
  QuoteResponse,
  RegularizeSubscriptionCommand,
  ReverseCancellationCommand,
  SubscriptionError,
  SubscriptionResult,
} from "@app/core/contracts";

/**
 * Exemplos sintéticos e sanitizados da F9 (C1), sem dependência de runtime da API nem do banco.
 * Reutilizáveis nos testes da API (C2/C3) e na API falsa do painel (D4) sem importar código
 * do backend no bundle web.
 */

export const SUBSCRIPTION_EXAMPLE_IDS = {
  ownerUserId: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a10",
  membershipOrionId: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a11",
  membershipCedroId: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a12",
  quoteInitialId: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a21",
  quoteDowngradeId: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a22",
  commandChangePlanId: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a31",
  commandCancelId: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a32",
  commandReverseId: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a33",
  commandRegularizeId: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a34",
  scheduledCommandId: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a35",
  invoicePaidId: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a41",
  invoicePendingId: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a42",
  invoiceOverdueId: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a43",
  cancellationId: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a51",
  exportPackageId: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a61",
  exportPart1Id: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a62",
  exportPart2Id: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a63",
  // Chaves de tentativa do cliente: UUID v4.
  reqChangePlanV4: "550e8400-e29b-41d4-a716-446655440001",
  reqCancelV4: "550e8400-e29b-41d4-a716-446655440002",
  reqReverseV4: "550e8400-e29b-41d4-a716-446655440003",
  reqRegularizeV4: "550e8400-e29b-41d4-a716-446655440004",
  reqFullExportV4: "550e8400-e29b-41d4-a716-446655440005",
} as const;

const P03_INCOMPLETE_CATALOG: CatalogPlanOption[] = [
  {
    plan: "essential",
    maxUnits: null,
    maxUsers: null,
    queriesPerMonth: 300,
    prices: { monthly: null, annual: null },
  },
  {
    plan: "professional",
    maxUnits: null,
    maxUsers: null,
    queriesPerMonth: 1000,
    prices: { monthly: null, annual: null },
  },
];

const SIMULATED_PRICED_CATALOG: CatalogPlanOption[] = [
  {
    plan: "essential",
    maxUnits: 3,
    maxUsers: 10,
    queriesPerMonth: 300,
    prices: {
      monthly: { firstUnitCents: 10_000, additionalUnitCents: 8_000 },
      annual: { firstUnitCents: 100_000, additionalUnitCents: 75_000 },
    },
  },
  {
    plan: "professional",
    maxUnits: 10,
    maxUsers: 40,
    queriesPerMonth: 1000,
    prices: {
      monthly: { firstUnitCents: 19_900, additionalUnitCents: 14_900 },
      annual: { firstUnitCents: 199_000, additionalUnitCents: 149_000 },
    },
  },
];

// ---------------------------------------------------------------------------------------
// Visões de assinatura (quatro estados + variante limitada pós-D90)
// ---------------------------------------------------------------------------------------

export const SUBSCRIPTION_VIEWS = {
  trialActive: {
    mode: "full",
    version: 1,
    catalogVersion: "p03-v1",
    accountStatus: "active",
    restrictionReason: null,
    plan: "trial",
    billingCycle: null,
    contractedUnits: null,
    trialEndsAt: "2027-01-06T15:00:00Z",
    paymentStatus: null,
    nextBillingOn: null,
    paymentMethodLabel: null,
    usage: { activeUnits: 1, countedUsers: 2, queriesThisMonth: 12 },
    limits: { maxUnits: null, maxUsers: null, queriesPerMonth: 300 },
    catalog: P03_INCOMPLETE_CATALOG,
    scheduledChange: null,
    cancellation: null,
    dataAvailableUntil: null,
    deliveryUntil: null,
    actions: {
      canQuote: false,
      canChangePlan: false,
      canCancel: true,
      canReverse: false,
      canRegularize: false,
      canViewInvoices: true,
      canExportFull: true,
    },
  } satisfies FullSubscriptionView,

  contractActive: {
    mode: "full",
    version: 4,
    catalogVersion: "sim-v1",
    accountStatus: "active",
    restrictionReason: null,
    plan: "essential",
    billingCycle: "monthly",
    contractedUnits: 3,
    trialEndsAt: null,
    paymentStatus: "up_to_date",
    nextBillingOn: "2027-01-23",
    paymentMethodLabel: "pix",
    usage: { activeUnits: 3, countedUsers: 6, queriesThisMonth: 95 },
    limits: { maxUnits: 3, maxUsers: 10, queriesPerMonth: 300 },
    catalog: SIMULATED_PRICED_CATALOG,
    scheduledChange: null,
    cancellation: null,
    dataAvailableUntil: null,
    deliveryUntil: null,
    actions: {
      canQuote: true,
      canChangePlan: true,
      canCancel: true,
      canReverse: false,
      canRegularize: false,
      canViewInvoices: true,
      canExportFull: true,
    },
  } satisfies FullSubscriptionView,

  contractPendingWithScheduledDowngrade: {
    mode: "full",
    version: 5,
    catalogVersion: "sim-v1",
    accountStatus: "active",
    restrictionReason: null,
    plan: "professional",
    billingCycle: "monthly",
    contractedUnits: 3,
    trialEndsAt: null,
    paymentStatus: "pending",
    nextBillingOn: "2027-01-23",
    paymentMethodLabel: "boleto",
    usage: { activeUnits: 3, countedUsers: 8, queriesThisMonth: 240 },
    limits: { maxUnits: 10, maxUsers: 40, queriesPerMonth: 1000 },
    catalog: SIMULATED_PRICED_CATALOG,
    scheduledChange: {
      commandId: SUBSCRIPTION_EXAMPLE_IDS.scheduledCommandId,
      plan: "essential",
      billingCycle: "monthly",
      contractedUnits: 2,
      effectiveOn: "2027-01-23",
    },
    cancellation: null,
    dataAvailableUntil: null,
    deliveryUntil: null,
    actions: {
      canQuote: true,
      canChangePlan: false,
      canCancel: true,
      canReverse: false,
      canRegularize: true,
      canViewInvoices: true,
      canExportFull: true,
    },
  } satisfies FullSubscriptionView,

  readOnlyTrialExpired: {
    mode: "full",
    version: 2,
    catalogVersion: "sim-v1",
    accountStatus: "read_only",
    restrictionReason: "trial_expired",
    plan: "trial",
    billingCycle: null,
    contractedUnits: null,
    trialEndsAt: "2026-12-20T15:00:00Z",
    paymentStatus: null,
    nextBillingOn: null,
    paymentMethodLabel: null,
    usage: { activeUnits: 2, countedUsers: 4, queriesThisMonth: 45 },
    limits: { maxUnits: null, maxUsers: null, queriesPerMonth: 300 },
    catalog: SIMULATED_PRICED_CATALOG,
    scheduledChange: null,
    cancellation: null,
    dataAvailableUntil: null,
    deliveryUntil: null,
    actions: {
      canQuote: true,
      canChangePlan: true,
      canCancel: true,
      canReverse: false,
      canRegularize: false,
      canViewInvoices: true,
      canExportFull: true,
    },
  } satisfies FullSubscriptionView,

  readOnlyOverdue: {
    mode: "full",
    version: 6,
    catalogVersion: "sim-v1",
    accountStatus: "read_only",
    restrictionReason: "overdue",
    plan: "essential",
    billingCycle: "monthly",
    contractedUnits: 3,
    trialEndsAt: null,
    paymentStatus: "overdue",
    nextBillingOn: "2027-01-23",
    paymentMethodLabel: "card",
    usage: { activeUnits: 3, countedUsers: 6, queriesThisMonth: 110 },
    limits: { maxUnits: 3, maxUsers: 10, queriesPerMonth: 300 },
    catalog: SIMULATED_PRICED_CATALOG,
    scheduledChange: null,
    cancellation: null,
    dataAvailableUntil: null,
    deliveryUntil: null,
    actions: {
      canQuote: false,
      canChangePlan: false,
      canCancel: true,
      canReverse: false,
      canRegularize: true,
      canViewInvoices: true,
      canExportFull: true,
    },
  } satisfies FullSubscriptionView,

  canceledWithinD90: {
    mode: "full",
    version: 7,
    catalogVersion: "sim-v1",
    accountStatus: "canceled",
    restrictionReason: null,
    plan: "essential",
    billingCycle: "monthly",
    contractedUnits: 3,
    trialEndsAt: null,
    paymentStatus: null,
    nextBillingOn: null,
    paymentMethodLabel: "pix",
    usage: { activeUnits: 3, countedUsers: 6, queriesThisMonth: 110 },
    limits: { maxUnits: 3, maxUsers: 10, queriesPerMonth: 300 },
    catalog: SIMULATED_PRICED_CATALOG,
    scheduledChange: null,
    cancellation: {
      id: SUBSCRIPTION_EXAMPLE_IDS.cancellationId,
      requestedBy: { id: SUBSCRIPTION_EXAMPLE_IDS.ownerUserId, name: "Ana Orion" },
      requestedAt: "2026-12-23T15:00:00Z",
      reason: "price",
      reasonText: "Pausa sazonal no movimento",
    },
    dataAvailableUntil: "2027-03-23",
    deliveryUntil: null,
    actions: {
      canQuote: false,
      canChangePlan: false,
      canCancel: false,
      canReverse: true,
      canRegularize: false,
      canViewInvoices: true,
      canExportFull: true,
    },
  } satisfies FullSubscriptionView,

  canceledPostD90Limited: {
    mode: "limited",
    accountStatus: "canceled",
    version: 8,
    cancellationId: SUBSCRIPTION_EXAMPLE_IDS.cancellationId,
    deliveryUntil: "2027-04-02T12:00:00Z",
    deliveryPackageId: SUBSCRIPTION_EXAMPLE_IDS.exportPackageId,
    actions: {
      canAccessDelivery: true,
      canReverse: true,
    },
  } satisfies LimitedSubscriptionView,

  canceledPostD90PendingPackage: {
    mode: "limited",
    accountStatus: "canceled",
    version: 8,
    cancellationId: SUBSCRIPTION_EXAMPLE_IDS.cancellationId,
    deliveryUntil: null,
    deliveryPackageId: null,
    actions: {
      canAccessDelivery: false,
      canReverse: true,
    },
  } satisfies LimitedSubscriptionView,
};

// ---------------------------------------------------------------------------------------
// Faturas (vazia e paginada em ordem decrescente)
// ---------------------------------------------------------------------------------------

export const SUBSCRIPTION_INVOICES = {
  empty: {
    items: [],
    nextCursor: null,
  } satisfies InvoicePage,

  paginated: {
    items: [
      {
        id: SUBSCRIPTION_EXAMPLE_IDS.invoicePendingId,
        issuedOn: "2026-12-15",
        dueOn: "2026-12-22",
        amountCents: 26_000,
        paymentStatus: "pending",
        plan: "essential",
        billingCycle: "monthly",
      },
      {
        id: SUBSCRIPTION_EXAMPLE_IDS.invoiceOverdueId,
        issuedOn: "2026-11-15",
        dueOn: "2026-11-22",
        amountCents: 26_000,
        paymentStatus: "overdue",
        plan: "essential",
        billingCycle: "monthly",
      },
      {
        id: SUBSCRIPTION_EXAMPLE_IDS.invoicePaidId,
        issuedOn: "2026-10-15",
        dueOn: "2026-10-22",
        amountCents: 26_000,
        paymentStatus: "up_to_date",
        plan: "essential",
        billingCycle: "monthly",
      },
    ],
    nextCursor: "2026-10-15_0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a41",
  } satisfies InvoicePage,
};

// ---------------------------------------------------------------------------------------
// Cotações (inicial e redução com excedentes CA04)
// ---------------------------------------------------------------------------------------

export const SUBSCRIPTION_QUOTES = {
  initialRequest: {
    plan: "essential",
    billingCycle: "monthly",
    contractedUnits: 3,
    expectedVersion: 2,
  } satisfies QuoteRequest,

  initialResponse: {
    quoteId: SUBSCRIPTION_EXAMPLE_IDS.quoteInitialId,
    expiresAt: "2026-12-23T16:00:00Z",
    version: 2,
    catalogVersion: "sim-v1",
    totalCents: 26_000,
    discountCents: 4_000,
    effectiveOn: "2026-12-23",
    direction: "initial",
    excessUnits: 0,
    excessUsers: 0,
  } satisfies QuoteResponse,

  downgradeWithExcessRequest: {
    plan: "essential",
    billingCycle: "monthly",
    contractedUnits: 1,
    expectedVersion: 5,
  } satisfies QuoteRequest,

  downgradeWithExcessResponse: {
    quoteId: SUBSCRIPTION_EXAMPLE_IDS.quoteDowngradeId,
    expiresAt: "2026-12-23T16:00:00Z",
    version: 5,
    catalogVersion: "sim-v1",
    totalCents: 10_000,
    discountCents: 0,
    effectiveOn: "2027-01-23",
    direction: "downgrade",
    excessUnits: 2,
    excessUsers: 0,
  } satisfies QuoteResponse,
};

// ---------------------------------------------------------------------------------------
// Quatro ações de comando e resultados 200 (applied) / 202 (pending)
// ---------------------------------------------------------------------------------------

export const SUBSCRIPTION_COMMANDS = {
  changePlan: {
    action: "changePlan",
    expectedVersion: 2,
    clientRequestId: SUBSCRIPTION_EXAMPLE_IDS.reqChangePlanV4,
    quoteId: SUBSCRIPTION_EXAMPLE_IDS.quoteInitialId,
  } satisfies ChangePlanCommand,

  cancel: {
    action: "cancel",
    expectedVersion: 4,
    clientRequestId: SUBSCRIPTION_EXAMPLE_IDS.reqCancelV4,
    reason: "price",
    reasonText: "Pausa sazonal no movimento",
  } satisfies CancelSubscriptionCommand,

  reverse: {
    action: "reverse",
    expectedVersion: 7,
    clientRequestId: SUBSCRIPTION_EXAMPLE_IDS.reqReverseV4,
    cancellationId: SUBSCRIPTION_EXAMPLE_IDS.cancellationId,
  } satisfies ReverseCancellationCommand,

  regularize: {
    action: "regularize",
    expectedVersion: 6,
    clientRequestId: SUBSCRIPTION_EXAMPLE_IDS.reqRegularizeV4,
    invoiceId: SUBSCRIPTION_EXAMPLE_IDS.invoiceOverdueId,
  } satisfies RegularizeSubscriptionCommand,
};

export const SUBSCRIPTION_RESULTS = {
  changePlanPending202: {
    commandId: SUBSCRIPTION_EXAMPLE_IDS.commandChangePlanId,
    status: "pending",
    subscription: {
      ...SUBSCRIPTION_VIEWS.readOnlyTrialExpired,
      version: 3,
      paymentStatus: "pending",
      actions: {
        ...SUBSCRIPTION_VIEWS.readOnlyTrialExpired.actions,
        canChangePlan: false,
      },
    },
    nextAction: null,
  } satisfies SubscriptionResult,

  changePlanApplied200: {
    commandId: SUBSCRIPTION_EXAMPLE_IDS.commandChangePlanId,
    status: "applied",
    subscription: SUBSCRIPTION_VIEWS.contractActive,
    nextAction: null,
  } satisfies SubscriptionResult,

  cancelApplied200: {
    commandId: SUBSCRIPTION_EXAMPLE_IDS.commandCancelId,
    status: "applied",
    subscription: SUBSCRIPTION_VIEWS.canceledWithinD90,
    nextAction: null,
  } satisfies SubscriptionResult,

  reverseApplied200: {
    commandId: SUBSCRIPTION_EXAMPLE_IDS.commandReverseId,
    status: "applied",
    subscription: {
      ...SUBSCRIPTION_VIEWS.contractActive,
      version: 9,
    },
    nextAction: null,
  } satisfies SubscriptionResult,

  regularizePending202: {
    commandId: SUBSCRIPTION_EXAMPLE_IDS.commandRegularizeId,
    status: "pending",
    subscription: {
      ...SUBSCRIPTION_VIEWS.readOnlyOverdue,
      version: 7,
      actions: {
        ...SUBSCRIPTION_VIEWS.readOnlyOverdue.actions,
        canRegularize: false,
      },
    },
    nextAction: `sim-${SUBSCRIPTION_EXAMPLE_IDS.commandRegularizeId}`,
  } satisfies SubscriptionResult,
};

// ---------------------------------------------------------------------------------------
// Matriz de erros da F9 (inclui 409 de versão, 422 CA04 sem nomes e conta encerrada)
// ---------------------------------------------------------------------------------------

export const SUBSCRIPTION_ERRORS = {
  invalidRequest: { code: "invalid_request" } satisfies SubscriptionError,
  forbidden: { code: "forbidden" } satisfies SubscriptionError,
  originForbidden: { code: "origin_forbidden" } satisfies SubscriptionError,
  contextInvalid: { code: "context_invalid" } satisfies SubscriptionError,
  accountReadOnly: { code: "account_read_only" } satisfies SubscriptionError,
  accountCanceled: { code: "account_canceled" } satisfies SubscriptionError,
  accountClosed: { code: "account_closed" } satisfies SubscriptionError,
  notFound: { code: "not_found" } satisfies SubscriptionError,
  contextChanged: { code: "context_changed" } satisfies SubscriptionError,
  subscriptionStale: { code: "subscription_stale" } satisfies SubscriptionError,
  quoteExpired: { code: "quote_expired" } satisfies SubscriptionError,
  alreadySubmitted: { code: "already_submitted" } satisfies SubscriptionError,
  commandPending: { code: "command_pending" } satisfies SubscriptionError,
  linkExpired: { code: "link_expired" } satisfies SubscriptionError,
  planLimitsExceeded: {
    code: "plan_limits_exceeded",
    excessUnits: 2,
    excessUsers: 1,
  } satisfies PlanLimitsExceededError,
  invalidSelection: { code: "invalid_selection" } satisfies SubscriptionError,
  founderIneligible: { code: "founder_ineligible" } satisfies SubscriptionError,
  catalogIncomplete: { code: "catalog_incomplete" } satisfies SubscriptionError,
  rateLimited: { code: "rate_limited" } satisfies SubscriptionError,
  serviceUnavailable: { code: "service_unavailable" } satisfies SubscriptionError,
};

// ---------------------------------------------------------------------------------------
// Dono sem unidade ativa (GET /api/restricted/owned)
// ---------------------------------------------------------------------------------------

export const OWNED_SUBSCRIPTIONS = {
  empty: { items: [] } satisfies OwnedSubscriptionList,

  populated: {
    items: [
      {
        membershipId: SUBSCRIPTION_EXAMPLE_IDS.membershipOrionId,
        tenantName: "Orion Alimentos",
        accountStatus: "read_only",
      },
      {
        membershipId: SUBSCRIPTION_EXAMPLE_IDS.membershipCedroId,
        tenantName: "Cedro Cozinha",
        accountStatus: "canceled",
      },
    ],
  } satisfies OwnedSubscriptionList,
};

// ---------------------------------------------------------------------------------------
// Portabilidade integral (pacote em andamento, parte vencida e links dos dois caminhos)
// ---------------------------------------------------------------------------------------

/** Formato do token real: 32 bytes em base64url. */
const EXAMPLE_TOKEN = "exemplo-sintetico-de-token-sem-valor-000000";

export const FULL_EXPORT_EXAMPLES = {
  request: {
    clientRequestId: SUBSCRIPTION_EXAMPLE_IDS.reqFullExportV4,
  } satisfies FullExportRequest,

  created: {
    id: SUBSCRIPTION_EXAMPLE_IDS.exportPackageId,
    status: "queued",
  } satisfies FullExportCreateResponse,

  queued: {
    id: SUBSCRIPTION_EXAMPLE_IDS.exportPackageId,
    status: "queued",
    parts: [
      {
        id: SUBSCRIPTION_EXAMPLE_IDS.exportPart1Id,
        position: 0,
        rowCount: 100_000,
        available: false,
        expiresAt: null,
      },
    ],
    errorCode: null,
  } satisfies FullExportPackage,

  generating: {
    id: SUBSCRIPTION_EXAMPLE_IDS.exportPackageId,
    status: "generating",
    parts: [
      {
        id: SUBSCRIPTION_EXAMPLE_IDS.exportPart1Id,
        position: 0,
        rowCount: 100_000,
        available: false,
        expiresAt: "2026-12-30T12:00:00Z",
      },
    ],
    errorCode: null,
  } satisfies FullExportPackage,

  ready: {
    id: SUBSCRIPTION_EXAMPLE_IDS.exportPackageId,
    status: "ready",
    parts: [
      {
        id: SUBSCRIPTION_EXAMPLE_IDS.exportPart1Id,
        position: 0,
        rowCount: 100_000,
        available: true,
        expiresAt: "2026-12-30T12:00:00Z",
      },
      {
        id: SUBSCRIPTION_EXAMPLE_IDS.exportPart2Id,
        position: 1,
        rowCount: 420,
        available: true,
        expiresAt: "2026-12-30T12:00:00Z",
      },
    ],
    errorCode: null,
  } satisfies FullExportPackage,

  withExpiredPart: {
    id: SUBSCRIPTION_EXAMPLE_IDS.exportPackageId,
    status: "ready",
    parts: [
      {
        id: SUBSCRIPTION_EXAMPLE_IDS.exportPart1Id,
        position: 0,
        rowCount: 100_000,
        available: false,
        expiresAt: "2026-12-01T12:00:00Z",
      },
      {
        id: SUBSCRIPTION_EXAMPLE_IDS.exportPart2Id,
        position: 1,
        rowCount: 420,
        available: true,
        expiresAt: "2026-12-30T12:00:00Z",
      },
    ],
    errorCode: null,
  } satisfies FullExportPackage,

  failed: {
    id: SUBSCRIPTION_EXAMPLE_IDS.exportPackageId,
    status: "failed",
    parts: [
      {
        id: SUBSCRIPTION_EXAMPLE_IDS.exportPart1Id,
        position: 0,
        rowCount: 100_000,
        available: false,
        expiresAt: null,
      },
    ],
    errorCode: "generation_failed",
  } satisfies FullExportPackage,

  sessionDownloadLink: {
    url: `/api/subscription/exports/${SUBSCRIPTION_EXAMPLE_IDS.exportPackageId}/parts/${SUBSCRIPTION_EXAMPLE_IDS.exportPart1Id}/download?t=${EXAMPLE_TOKEN}`,
    expiresAt: "2026-12-23T16:45:00Z",
  } satisfies FullExportLinkResponse,

  restrictedDownloadLink: {
    url: `/api/restricted/owned/${SUBSCRIPTION_EXAMPLE_IDS.membershipOrionId}/exports/${SUBSCRIPTION_EXAMPLE_IDS.exportPackageId}/parts/${SUBSCRIPTION_EXAMPLE_IDS.exportPart1Id}/download?t=${EXAMPLE_TOKEN}`,
    expiresAt: "2026-12-23T16:45:00Z",
  } satisfies FullExportLinkResponse,
};

/**
 * Matriz da portabilidade e do dono sem unidade, como a C3 responde. Vale nas duas famílias de
 * rotas, salvo onde `family` restringe. `401` segue com o cliente global.
 */
export const FULL_EXPORT_ERROR_MATRIX = [
  {
    operation: "any",
    situation: "alvo, pacote ou parte que não é da pessoa, ou geração antiga",
    status: 404,
    error: SUBSCRIPTION_ERRORS.notFound,
  },
  {
    operation: "any",
    situation: "pacote pedido pelo dono, depois de D90",
    status: 403,
    error: SUBSCRIPTION_ERRORS.accountCanceled,
  },
  {
    operation: "any",
    family: "session",
    situation: "papel perdido",
    status: 403,
    error: SUBSCRIPTION_ERRORS.forbidden,
  },
  {
    operation: "any",
    family: "session",
    situation: "contexto de empresa que não serve mais",
    status: 403,
    error: SUBSCRIPTION_ERRORS.contextInvalid,
  },
  {
    operation: "any",
    family: "session",
    situation: "X-Context de outra aba, exceto no download",
    status: 409,
    error: SUBSCRIPTION_ERRORS.contextChanged,
  },
  {
    operation: "list",
    family: "restricted",
    situation: "sessão sem nenhum vínculo ativo",
    status: 403,
    error: SUBSCRIPTION_ERRORS.forbidden,
  },
  {
    operation: "create",
    situation: "chave ausente ou que não é UUID v4",
    status: 400,
    error: SUBSCRIPTION_ERRORS.invalidRequest,
  },
  {
    operation: "create",
    situation: "três pedidos ainda sem desfecho",
    status: 429,
    error: SUBSCRIPTION_ERRORS.rateLimited,
  },
  {
    operation: "create",
    situation: "sem geração disponível ou fila fora do ar; repita a mesma chave",
    status: 503,
    error: SUBSCRIPTION_ERRORS.serviceUnavailable,
  },
  {
    operation: "link",
    situation: "parte com available falso",
    status: 410,
    error: SUBSCRIPTION_ERRORS.linkExpired,
  },
  {
    operation: "download",
    situation: "link vencido, substituído ou inválido, cópia vencida ou conta encerrada no meio",
    status: 410,
    error: SUBSCRIPTION_ERRORS.linkExpired,
  },
] as const satisfies ReadonlyArray<{
  operation: "any" | "list" | "create" | "link" | "download";
  family?: "session" | "restricted";
  situation: string;
  status: number;
  error: SubscriptionError;
}>;
