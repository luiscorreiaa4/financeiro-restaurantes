import { describe, expect, it } from "vitest";
import { exportLinkResponseSchema } from "./exports";
import * as contracts from "./index";
import {
  BILLING_CYCLES,
  CANCELLATION_REASON_TEXT_MAX,
  CANCELLATION_REASONS,
  FULL_EXPORT_ERROR_CODES,
  fullExportCreateResponseSchema,
  fullExportLinkResponseSchema,
  fullExportPackageSchema,
  fullExportRequestSchema,
  invoicePageSchema,
  invoiceQuerySchema,
  OPEN_ACCOUNT_STATUSES,
  ownedSubscriptionListSchema,
  PAYMENT_STATUSES,
  PLAN_DIRECTIONS,
  QUOTE_TTL_MINUTES,
  quoteRequestSchema,
  quoteResponseSchema,
  RESTRICTION_REASONS,
  SUBSCRIPTION_COMMAND_ACTIONS,
  SUBSCRIPTION_COMMAND_RESULT_STATUSES,
  SUBSCRIPTION_PAID_PLANS,
  SUBSCRIPTION_PAYMENT_METHODS,
  SUBSCRIPTION_PLANS,
  SUBSCRIPTION_SIMPLE_ERROR_CODES,
  subscriptionCommandSchema,
  subscriptionErrorSchema,
  subscriptionResultSchema,
  subscriptionViewSchema,
} from "./subscription";

const ID_1 = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a51";
const ID_2 = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a52";
const ID_3 = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a53";
const ID_4 = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a54";
const ID_5 = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a55";
const REQ_V4 = "550e8400-e29b-41d4-a716-446655440000";

const fullActions = {
  canQuote: true,
  canChangePlan: true,
  canCancel: true,
  canReverse: false,
  canRegularize: false,
  canViewInvoices: true,
  canExportFull: true,
};

const catalogWithP03Nulls = [
  {
    plan: "essential" as const,
    maxUnits: null,
    maxUsers: null,
    queriesPerMonth: 300,
    prices: { monthly: null, annual: null },
  },
  {
    plan: "professional" as const,
    maxUnits: null,
    maxUsers: null,
    queriesPerMonth: 1000,
    prices: { monthly: null, annual: null },
  },
];

const catalogPriced = [
  {
    plan: "essential" as const,
    maxUnits: 3,
    maxUsers: 10,
    queriesPerMonth: 300,
    prices: {
      monthly: { firstUnitCents: 10_000, additionalUnitCents: 8_000 },
      annual: { firstUnitCents: 100_000, additionalUnitCents: 75_000 },
    },
  },
  {
    plan: "professional" as const,
    maxUnits: 10,
    maxUsers: 40,
    queriesPerMonth: 1000,
    prices: {
      monthly: { firstUnitCents: 19_900, additionalUnitCents: 14_900 },
      annual: { firstUnitCents: 199_000, additionalUnitCents: 149_000 },
    },
  },
];

const trialActiveView = {
  mode: "full" as const,
  version: 1,
  catalogVersion: "p03-v1",
  accountStatus: "active" as const,
  restrictionReason: null,
  plan: "trial" as const,
  billingCycle: null,
  contractedUnits: null,
  trialEndsAt: "2027-01-06T15:00:00Z",
  paymentStatus: null,
  nextBillingOn: null,
  paymentMethodLabel: null,
  usage: { activeUnits: 1, countedUsers: 2, queriesThisMonth: 14 },
  limits: { maxUnits: null, maxUsers: null, queriesPerMonth: 300 },
  catalog: catalogWithP03Nulls,
  scheduledChange: null,
  cancellation: null,
  dataAvailableUntil: null,
  deliveryUntil: null,
  actions: {
    ...fullActions,
    canQuote: false,
    canChangePlan: false,
  },
};

const contractActiveView = {
  mode: "full" as const,
  version: 4,
  catalogVersion: "sim-v1",
  accountStatus: "active" as const,
  restrictionReason: null,
  plan: "professional" as const,
  billingCycle: "monthly" as const,
  contractedUnits: 3,
  trialEndsAt: null,
  paymentStatus: "pending" as const,
  nextBillingOn: "2027-01-23",
  paymentMethodLabel: "pix" as const,
  usage: { activeUnits: 3, countedUsers: 8, queriesThisMonth: 240 },
  limits: { maxUnits: 10, maxUsers: 40, queriesPerMonth: 1000 },
  catalog: catalogPriced,
  scheduledChange: {
    commandId: ID_2,
    plan: "essential" as const,
    billingCycle: "monthly" as const,
    contractedUnits: 2,
    effectiveOn: "2027-01-23",
  },
  cancellation: null,
  dataAvailableUntil: null,
  deliveryUntil: null,
  actions: {
    ...fullActions,
    canRegularize: true,
  },
};

const readOnlyOverdueView = {
  ...contractActiveView,
  version: 5,
  accountStatus: "read_only" as const,
  restrictionReason: "overdue" as const,
  paymentStatus: "overdue" as const,
  scheduledChange: null,
  actions: {
    canQuote: false,
    canChangePlan: false,
    canCancel: true,
    canReverse: false,
    canRegularize: true,
    canViewInvoices: true,
    canExportFull: true,
  },
};

const canceledWithinD90View = {
  ...contractActiveView,
  version: 6,
  accountStatus: "canceled" as const,
  restrictionReason: null,
  paymentStatus: null,
  nextBillingOn: null,
  scheduledChange: null,
  cancellation: {
    id: ID_3,
    requestedBy: { id: ID_1, name: "Ana Orion" },
    requestedAt: "2026-12-23T15:00:00Z",
    reason: "price" as const,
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
};

const canceledPostD90LimitedView = {
  mode: "limited" as const,
  accountStatus: "canceled" as const,
  version: 7,
  cancellationId: ID_3,
  deliveryUntil: "2027-04-02T12:00:00Z",
  deliveryPackageId: ID_4,
  actions: {
    canAccessDelivery: true,
    canReverse: true,
  },
};

describe("contrato de assinatura e portabilidade (C1)", () => {
  it("expõe os schemas públicos da C1 e preserva exportLinkResponseSchema em contracts/index.ts", () => {
    expect(contracts.subscriptionViewSchema).toBe(subscriptionViewSchema);
    expect(contracts.invoicePageSchema).toBe(invoicePageSchema);
    expect(contracts.quoteRequestSchema).toBe(quoteRequestSchema);
    expect(contracts.quoteResponseSchema).toBe(quoteResponseSchema);
    expect(contracts.subscriptionCommandSchema).toBe(subscriptionCommandSchema);
    expect(contracts.subscriptionResultSchema).toBe(subscriptionResultSchema);
    expect(contracts.subscriptionErrorSchema).toBe(subscriptionErrorSchema);
    expect(contracts.ownedSubscriptionListSchema).toBe(ownedSubscriptionListSchema);
    expect(contracts.fullExportRequestSchema).toBe(fullExportRequestSchema);
    expect(contracts.fullExportPackageSchema).toBe(fullExportPackageSchema);
    expect(contracts.fullExportLinkResponseSchema).toBe(fullExportLinkResponseSchema);
    expect(contracts.exportLinkResponseSchema).toBe(exportLinkResponseSchema);
  });

  it("fixa os literais de domínio, motivos RF37.R5 e constantes da §7", () => {
    expect(SUBSCRIPTION_PAID_PLANS).toEqual(["essential", "professional", "founder"]);
    expect(SUBSCRIPTION_PLANS).toEqual(["trial", "essential", "professional", "founder"]);
    expect(BILLING_CYCLES).toEqual(["monthly", "annual"]);
    expect(OPEN_ACCOUNT_STATUSES).toEqual(["active", "read_only", "canceled"]);
    expect(RESTRICTION_REASONS).toEqual(["trial_expired", "overdue", "unknown", "inconsistent"]);
    expect(PAYMENT_STATUSES).toEqual(["up_to_date", "pending", "overdue"]);
    expect(PLAN_DIRECTIONS).toEqual(["initial", "upgrade", "downgrade", "equivalent"]);
    expect(CANCELLATION_REASONS).toEqual([
      "price",
      "unused",
      "missing_feature",
      "restaurant_closed",
      "switched",
      "other",
    ]);
    expect(CANCELLATION_REASON_TEXT_MAX).toBe(1000);
    expect(SUBSCRIPTION_PAYMENT_METHODS).toEqual(["pix", "boleto", "card"]);
    expect(SUBSCRIPTION_COMMAND_ACTIONS).toEqual(["changePlan", "cancel", "reverse", "regularize"]);
    expect(SUBSCRIPTION_COMMAND_RESULT_STATUSES).toEqual(["applied", "pending"]);
    expect(FULL_EXPORT_ERROR_CODES).toEqual([
      "forbidden",
      "generation_failed",
      "delivery_unavailable",
    ]);
    expect(QUOTE_TTL_MINUTES).toBe(15);
  });

  describe("subscriptionViewSchema", () => {
    it("aceita estados de teste com nulos P03, ativo contratado, somente leitura, cancelado <= D90 e variante limitada pós-D90", () => {
      expect(subscriptionViewSchema.safeParse(trialActiveView).success).toBe(true);
      expect(subscriptionViewSchema.safeParse(contractActiveView).success).toBe(true);
      expect(subscriptionViewSchema.safeParse(readOnlyOverdueView).success).toBe(true);
      expect(subscriptionViewSchema.safeParse(canceledWithinD90View).success).toBe(true);
      expect(subscriptionViewSchema.safeParse(canceledPostD90LimitedView).success).toBe(true);
      expect(
        subscriptionViewSchema.safeParse({
          ...canceledPostD90LimitedView,
          deliveryUntil: null,
          deliveryPackageId: null,
          actions: { canAccessDelivery: false, canReverse: true },
        }).success,
      ).toBe(true);
      expect(
        subscriptionViewSchema.safeParse({
          ...canceledPostD90LimitedView,
          deliveryUntil: null,
          actions: { canAccessDelivery: false, canReverse: true },
        }).success,
      ).toBe(true);
      // Preserva teste vencido com cobrança pendente (RF37.Obs2) e ativo em D+1..D+7.
      expect(
        subscriptionViewSchema.safeParse({
          ...trialActiveView,
          accountStatus: "read_only",
          restrictionReason: "trial_expired",
          paymentStatus: "pending",
        }).success,
      ).toBe(true);
      expect(
        subscriptionViewSchema.safeParse({
          ...trialActiveView,
          paymentStatus: "pending",
        }).success,
      ).toBe(true);
    });

    it("aceita cota mensal zerada (override zero) e cancelamento sem texto opcional", () => {
      expect(
        subscriptionViewSchema.safeParse({
          ...trialActiveView,
          limits: { maxUnits: null, maxUsers: null, queriesPerMonth: 0 },
        }).success,
      ).toBe(true);
      expect(
        subscriptionViewSchema.safeParse({
          ...canceledWithinD90View,
          cancellation: { ...canceledWithinD90View.cancellation, reasonText: null },
        }).success,
      ).toBe(true);
    });

    it("recusa conta encerrada, plano desconhecido, campo estranho e dados de cartão", () => {
      expect(
        subscriptionViewSchema.safeParse({ ...trialActiveView, accountStatus: "closed" }).success,
      ).toBe(false);
      expect(
        subscriptionViewSchema.safeParse({ ...trialActiveView, plan: "enterprise" }).success,
      ).toBe(false);
      expect(subscriptionViewSchema.safeParse({ ...trialActiveView, tenantId: ID_1 }).success).toBe(
        false,
      );
      expect(
        subscriptionViewSchema.safeParse({
          ...contractActiveView,
          paymentMethodLabel: "Visa **** 4242",
        }).success,
      ).toBe(false);
      expect(
        subscriptionViewSchema.safeParse({
          ...contractActiveView,
          cardLast4: "4242",
        }).success,
      ).toBe(false);
    });

    it("recusa variante limitada pós-D90 com plano, preços, faturas, uso ou situação não cancelada", () => {
      expect(
        subscriptionViewSchema.safeParse({ ...canceledPostD90LimitedView, plan: "essential" })
          .success,
      ).toBe(false);
      expect(
        subscriptionViewSchema.safeParse({ ...canceledPostD90LimitedView, catalog: catalogPriced })
          .success,
      ).toBe(false);
      expect(
        subscriptionViewSchema.safeParse({
          ...canceledPostD90LimitedView,
          usage: trialActiveView.usage,
        }).success,
      ).toBe(false);
      expect(
        subscriptionViewSchema.safeParse({
          ...canceledPostD90LimitedView,
          actions: { ...canceledPostD90LimitedView.actions, canViewInvoices: true },
        }).success,
      ).toBe(false);
      expect(
        subscriptionViewSchema.safeParse({
          ...canceledPostD90LimitedView,
          accountStatus: "read_only",
        }).success,
      ).toBe(false);
    });

    it("recusa valor fracionário, inseguro, preço sem desconto adicional, catálogo duplicado e mistura de data civil com instante", () => {
      expect(
        subscriptionViewSchema.safeParse({
          ...contractActiveView,
          catalog: [
            {
              ...catalogPriced[0],
              prices: {
                monthly: { firstUnitCents: 10_000.5, additionalUnitCents: 8_000 },
                annual: null,
              },
            },
          ],
        }).success,
      ).toBe(false);
      expect(
        subscriptionViewSchema.safeParse({
          ...contractActiveView,
          catalog: [
            {
              ...catalogPriced[0],
              prices: {
                monthly: {
                  firstUnitCents: Number.MAX_SAFE_INTEGER + 1,
                  additionalUnitCents: 8_000,
                },
                annual: null,
              },
            },
          ],
        }).success,
      ).toBe(false);
      expect(
        subscriptionViewSchema.safeParse({
          ...contractActiveView,
          catalog: [
            {
              ...catalogPriced[0],
              prices: {
                monthly: { firstUnitCents: 10_000, additionalUnitCents: 10_000 },
                annual: null,
              },
            },
          ],
        }).success,
      ).toBe(false);
      expect(
        subscriptionViewSchema.safeParse({
          ...contractActiveView,
          catalog: [catalogPriced[0], catalogPriced[0]],
        }).success,
      ).toBe(false);
      expect(
        subscriptionViewSchema.safeParse({
          ...trialActiveView,
          trialEndsAt: "2027-01-06",
        }).success,
      ).toBe(false);
      expect(
        subscriptionViewSchema.safeParse({
          ...contractActiveView,
          nextBillingOn: "2027-01-23T00:00:00Z",
        }).success,
      ).toBe(false);
      expect(
        subscriptionViewSchema.safeParse({
          ...trialActiveView,
          cancellation: canceledWithinD90View.cancellation,
        }).success,
      ).toBe(false);
    });

    it("recusa invariantes proibidas pela A2 na visão completa e na variante limitada", () => {
      // Somente leitura exige motivo explícito (EffectiveAccount).
      expect(
        subscriptionViewSchema.safeParse({
          ...readOnlyOverdueView,
          restrictionReason: null,
        }).success,
      ).toBe(false);

      // Conta ativa não admite motivo de restrição nem atraso (overdue).
      for (const restrictionReason of RESTRICTION_REASONS) {
        expect(
          subscriptionViewSchema.safeParse({
            ...contractActiveView,
            restrictionReason,
          }).success,
        ).toBe(false);
      }
      expect(
        subscriptionViewSchema.safeParse({
          ...contractActiveView,
          restrictionReason: null,
          paymentStatus: "overdue",
        }).success,
      ).toBe(false);

      // Variante limitada não anuncia entrega disponível sem pacote associado.
      expect(
        subscriptionViewSchema.safeParse({
          ...canceledPostD90LimitedView,
          deliveryPackageId: null,
          actions: { canAccessDelivery: true, canReverse: true },
        }).success,
      ).toBe(false);
    });
  });

  describe("invoicePageSchema e invoiceQuerySchema", () => {
    const invoice = {
      id: ID_1,
      issuedOn: "2026-12-01",
      dueOn: "2026-12-08",
      amountCents: 26_000,
      paymentStatus: "up_to_date" as const,
      plan: "essential" as const,
      billingCycle: "monthly" as const,
    };

    it("aceita histórico vazio, paginado e consulta com cursor opcional", () => {
      expect(invoicePageSchema.safeParse({ items: [], nextCursor: null }).success).toBe(true);
      expect(
        invoicePageSchema.safeParse({
          items: [
            {
              ...invoice,
              id: ID_2,
              issuedOn: "2026-12-15",
              dueOn: "2026-12-22",
              paymentStatus: "pending",
            },
            invoice,
          ],
          nextCursor: "2026-12-01_0190a1b2",
        }).success,
      ).toBe(true);
      expect(invoiceQuerySchema.safeParse({}).success).toBe(true);
      expect(invoiceQuerySchema.safeParse({ cursor: "abc", limit: "25" }).success).toBe(true);
    });

    it("recusa URL permanente na fatura, plano trial, vencimento anterior à emissão e valor inválido", () => {
      expect(
        invoicePageSchema.safeParse({
          items: [{ ...invoice, url: "https://provedor.example/fatura.pdf" }],
          nextCursor: null,
        }).success,
      ).toBe(false);
      expect(
        invoicePageSchema.safeParse({
          items: [{ ...invoice, plan: "trial" }],
          nextCursor: null,
        }).success,
      ).toBe(false);
      expect(
        invoicePageSchema.safeParse({
          items: [{ ...invoice, issuedOn: "2026-12-10", dueOn: "2026-12-09" }],
          nextCursor: null,
        }).success,
      ).toBe(false);
      expect(
        invoicePageSchema.safeParse({
          items: [{ ...invoice, amountCents: -100 }],
          nextCursor: null,
        }).success,
      ).toBe(false);
      expect(invoicePageSchema.safeParse({ items: [], nextCursor: "" }).success).toBe(false);
    });
  });

  describe("quoteRequestSchema e quoteResponseSchema", () => {
    const req = {
      plan: "essential" as const,
      billingCycle: "monthly" as const,
      contractedUnits: 3,
      expectedVersion: 1,
    };
    const res = {
      quoteId: ID_1,
      expiresAt: "2026-12-23T16:00:00Z",
      version: 1,
      catalogVersion: "sim-v1",
      totalCents: 26_000,
      discountCents: 4_000,
      effectiveOn: "2026-12-23",
      direction: "initial" as const,
      excessUnits: 0,
      excessUsers: 0,
    };

    it("aceita cotação comum e cotação com excedentes (CA04)", () => {
      expect(quoteRequestSchema.safeParse(req).success).toBe(true);
      expect(quoteResponseSchema.safeParse(res).success).toBe(true);
      expect(
        quoteResponseSchema.safeParse({
          ...res,
          direction: "downgrade",
          effectiveOn: "2027-01-23",
          excessUnits: 2,
          excessUsers: 1,
        }).success,
      ).toBe(true);
    });

    it("recusa plano trial/desconhecido, empresa no corpo, preço escolhido pelo cliente e valores inseguros", () => {
      expect(quoteRequestSchema.safeParse({ ...req, plan: "trial" }).success).toBe(false);
      expect(quoteRequestSchema.safeParse({ ...req, plan: "vip" }).success).toBe(false);
      expect(quoteRequestSchema.safeParse({ ...req, tenantId: ID_1 }).success).toBe(false);
      expect(quoteRequestSchema.safeParse({ ...req, unitId: ID_1 }).success).toBe(false);
      expect(quoteRequestSchema.safeParse({ ...req, totalCents: 100 }).success).toBe(false);
      expect(quoteRequestSchema.safeParse({ ...req, contractedUnits: 0 }).success).toBe(false);
      expect(quoteRequestSchema.safeParse({ ...req, expectedVersion: 0 }).success).toBe(false);
      expect(quoteResponseSchema.safeParse({ ...res, totalCents: 26_000.1 }).success).toBe(false);
      expect(
        quoteResponseSchema.safeParse({ ...res, totalCents: Number.MAX_SAFE_INTEGER + 1 }).success,
      ).toBe(false);
      expect(quoteResponseSchema.safeParse({ ...res, excessUnits: -1 }).success).toBe(false);
    });
  });

  describe("subscriptionCommandSchema e subscriptionResultSchema", () => {
    const changePlanCmd = {
      action: "changePlan" as const,
      expectedVersion: 1,
      clientRequestId: REQ_V4,
      quoteId: ID_1,
    };
    const cancelCmd = {
      action: "cancel" as const,
      expectedVersion: 4,
      clientRequestId: REQ_V4,
      reason: "price" as const,
      reasonText: "Custo acima do orçamento",
    };
    const reverseCmd = {
      action: "reverse" as const,
      expectedVersion: 6,
      clientRequestId: REQ_V4,
      cancellationId: ID_3,
    };
    const regularizeCmd = {
      action: "regularize" as const,
      expectedVersion: 5,
      clientRequestId: REQ_V4,
      invoiceId: ID_2,
    };

    it("aceita as quatro ações com UUID v4 na tentativa e resultados 200 (applied) e 202 (pending)", () => {
      expect(subscriptionCommandSchema.safeParse(changePlanCmd).success).toBe(true);
      expect(subscriptionCommandSchema.safeParse(cancelCmd).success).toBe(true);
      expect(
        subscriptionCommandSchema.safeParse({
          action: "cancel",
          expectedVersion: 4,
          clientRequestId: REQ_V4,
          reason: "other",
        }).success,
      ).toBe(true);
      expect(subscriptionCommandSchema.safeParse(reverseCmd).success).toBe(true);
      expect(subscriptionCommandSchema.safeParse(regularizeCmd).success).toBe(true);

      expect(
        subscriptionResultSchema.safeParse({
          commandId: ID_4,
          status: "applied",
          subscription: contractActiveView,
          nextAction: null,
        }).success,
      ).toBe(true);
      expect(
        subscriptionResultSchema.safeParse({
          commandId: ID_4,
          status: "pending",
          subscription: readOnlyOverdueView,
          nextAction: `sim-${ID_4}`,
        }).success,
      ).toBe(true);
      expect(
        subscriptionResultSchema.safeParse({
          commandId: ID_4,
          status: "pending",
          subscription: readOnlyOverdueView,
          nextAction: null,
        }).success,
      ).toBe(true);
    });

    it("aceita nextAction da B2 com longa sequência de dígitos em UUID v7 e recusa cartão", () => {
      for (const validNextAction of [
        "sim-019b4c2e-1234-7567-8901-234567890123",
        "sim-01987654-1234-7567-8901-234567890123",
        `sim-${ID_4}`,
      ]) {
        expect(
          subscriptionResultSchema.safeParse({
            commandId: ID_4,
            status: "pending",
            subscription: readOnlyOverdueView,
            nextAction: validNextAction,
          }).success,
        ).toBe(true);
      }

      for (const rejectedNextAction of [
        "4111111111111111",
        "4111-1111-1111-1111",
        "4111_1111_1111_1111",
        "sim-4111-1111-1111-1111",
      ]) {
        expect(
          subscriptionResultSchema.safeParse({
            commandId: ID_4,
            status: "pending",
            subscription: readOnlyOverdueView,
            nextAction: rejectedNextAction,
          }).success,
        ).toBe(false);
      }
    });

    it("recusa UUID v7 em clientRequestId, campos misturados entre ações, motivo inválido, cartão, preço e empresa no corpo", () => {
      expect(
        subscriptionCommandSchema.safeParse({ ...changePlanCmd, clientRequestId: ID_1 }).success,
      ).toBe(false);
      expect(
        subscriptionCommandSchema.safeParse({ ...changePlanCmd, invoiceId: ID_2 }).success,
      ).toBe(false);
      expect(
        subscriptionCommandSchema.safeParse({ ...changePlanCmd, reason: "price" }).success,
      ).toBe(false);
      expect(
        subscriptionCommandSchema.safeParse({ ...changePlanCmd, amountCents: 100 }).success,
      ).toBe(false);
      expect(
        subscriptionCommandSchema.safeParse({ ...changePlanCmd, tenantId: ID_5 }).success,
      ).toBe(false);
      expect(
        subscriptionCommandSchema.safeParse({ ...cancelCmd, reason: "too_expensive" }).success,
      ).toBe(false);
      expect(
        subscriptionCommandSchema.safeParse({ ...cancelCmd, reasonText: "a".repeat(1001) }).success,
      ).toBe(false);
      expect(subscriptionCommandSchema.safeParse({ ...reverseCmd, quoteId: ID_1 }).success).toBe(
        false,
      );
      expect(
        subscriptionCommandSchema.safeParse({
          ...regularizeCmd,
          cardNumber: "4111111111111111",
        }).success,
      ).toBe(false);
      expect(subscriptionCommandSchema.safeParse({ ...regularizeCmd, paid: true }).success).toBe(
        false,
      );
    });

    it("recusa nextAction de cartão, URL externa ou aplicada com instrução", () => {
      expect(
        subscriptionResultSchema.safeParse({
          commandId: ID_4,
          status: "pending",
          subscription: readOnlyOverdueView,
          nextAction: "4111111111111111",
        }).success,
      ).toBe(false);
      expect(
        subscriptionResultSchema.safeParse({
          commandId: ID_4,
          status: "pending",
          subscription: readOnlyOverdueView,
          nextAction: "4111-1111-1111-1111",
        }).success,
      ).toBe(false);
      expect(
        subscriptionResultSchema.safeParse({
          commandId: ID_4,
          status: "pending",
          subscription: readOnlyOverdueView,
          nextAction: "https://evil.example/pay",
        }).success,
      ).toBe(false);
      expect(
        subscriptionResultSchema.safeParse({
          commandId: ID_4,
          status: "applied",
          subscription: contractActiveView,
          nextAction: `sim-${ID_4}`,
        }).success,
      ).toBe(false);
    });
  });

  describe("subscriptionErrorSchema", () => {
    it("aceita códigos fixos (incluindo context_invalid e invalid_request) e 422 CA04", () => {
      expect(SUBSCRIPTION_SIMPLE_ERROR_CODES).toContain("context_invalid");
      expect(SUBSCRIPTION_SIMPLE_ERROR_CODES).toContain("invalid_request");

      for (const code of [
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
      ]) {
        expect(subscriptionErrorSchema.safeParse({ code }).success).toBe(true);
      }

      expect(
        subscriptionErrorSchema.safeParse({
          code: "plan_limits_exceeded",
          excessUnits: 2,
          excessUsers: 0,
        }).success,
      ).toBe(true);
    });

    it("recusa nomes no 422, excedente zero, código desconhecido e campo extra em erro mínimo", () => {
      expect(
        subscriptionErrorSchema.safeParse({
          code: "plan_limits_exceeded",
          excessUnits: 2,
          excessUsers: 1,
          unitNames: ["Orion Centro"],
        }).success,
      ).toBe(false);
      expect(
        subscriptionErrorSchema.safeParse({
          code: "plan_limits_exceeded",
          excessUnits: 0,
          excessUsers: 0,
        }).success,
      ).toBe(false);
      expect(subscriptionErrorSchema.safeParse({ code: "plan_limits_exceeded" }).success).toBe(
        false,
      );
      expect(
        subscriptionErrorSchema.safeParse({ code: "subscription_stale", currentVersion: 5 })
          .success,
      ).toBe(false);
      expect(subscriptionErrorSchema.safeParse({ code: "unknown_error" }).success).toBe(false);
    });
  });

  describe("ownedSubscriptionListSchema", () => {
    it("aceita lista vazia e empresas não encerradas sem unidade ativa", () => {
      expect(ownedSubscriptionListSchema.safeParse({ items: [] }).success).toBe(true);
      expect(
        ownedSubscriptionListSchema.safeParse({
          items: [
            { membershipId: ID_1, tenantName: "Orion Alimentos", accountStatus: "read_only" },
            { membershipId: ID_2, tenantName: "Cedro Cozinha", accountStatus: "canceled" },
          ],
        }).success,
      ).toBe(true);
    });

    it("recusa conta encerrada e campo de empresa ou comercial extra", () => {
      expect(
        ownedSubscriptionListSchema.safeParse({
          items: [{ membershipId: ID_1, tenantName: "Orion", accountStatus: "closed" }],
        }).success,
      ).toBe(false);
      expect(
        ownedSubscriptionListSchema.safeParse({
          items: [
            {
              membershipId: ID_1,
              tenantId: ID_2,
              tenantName: "Orion",
              accountStatus: "active",
            },
          ],
        }).success,
      ).toBe(false);
    });
  });

  describe("portabilidade integral (fullExport* e links)", () => {
    it("aceita pedido mínimo UUID v4 e recusa filtro, unidade ou UUID v7", () => {
      expect(fullExportRequestSchema.safeParse({ clientRequestId: REQ_V4 }).success).toBe(true);
      expect(fullExportRequestSchema.safeParse({ clientRequestId: ID_1 }).success).toBe(false);
      expect(
        fullExportRequestSchema.safeParse({
          clientRequestId: REQ_V4,
          filters: { from: "2026-01-01", to: "2026-12-31" },
        }).success,
      ).toBe(false);
      expect(
        fullExportRequestSchema.safeParse({ clientRequestId: REQ_V4, unitId: ID_1 }).success,
      ).toBe(false);
      expect(fullExportCreateResponseSchema.safeParse({ id: ID_1, status: "queued" }).success).toBe(
        true,
      );
    });

    it("aceita pacote em andamento, pronto ordenado, parte vencida e falha com código", () => {
      expect(
        fullExportPackageSchema.safeParse({
          id: ID_1,
          status: "queued",
          parts: [],
          errorCode: null,
        }).success,
      ).toBe(true);
      expect(
        fullExportPackageSchema.safeParse({
          id: ID_1,
          status: "generating",
          parts: [
            {
              id: ID_2,
              position: 1,
              rowCount: 100_000,
              available: true,
              expiresAt: "2026-12-30T12:00:00Z",
            },
          ],
          errorCode: null,
        }).success,
      ).toBe(true);
      expect(
        fullExportPackageSchema.safeParse({
          id: ID_1,
          status: "ready",
          parts: [
            {
              id: ID_2,
              position: 1,
              rowCount: 100_000,
              available: false,
              expiresAt: "2026-12-01T12:00:00Z",
            },
            {
              id: ID_3,
              position: 2,
              rowCount: 420,
              available: true,
              expiresAt: "2026-12-30T12:00:00Z",
            },
          ],
          errorCode: null,
        }).success,
      ).toBe(true);
      expect(
        fullExportPackageSchema.safeParse({
          id: ID_1,
          status: "failed",
          parts: [],
          errorCode: "generation_failed",
        }).success,
      ).toBe(true);
    });

    it("recusa partes fora de ordem, duplicadas, disponíveis sem expiração, erro inconsistente ou URL embutida", () => {
      expect(
        fullExportPackageSchema.safeParse({
          id: ID_1,
          status: "ready",
          parts: [
            {
              id: ID_3,
              position: 2,
              rowCount: 10,
              available: true,
              expiresAt: "2026-12-30T12:00:00Z",
            },
            {
              id: ID_2,
              position: 1,
              rowCount: 10,
              available: true,
              expiresAt: "2026-12-30T12:00:00Z",
            },
          ],
          errorCode: null,
        }).success,
      ).toBe(false);
      expect(
        fullExportPackageSchema.safeParse({
          id: ID_1,
          status: "ready",
          parts: [{ id: ID_2, position: 1, rowCount: 10, available: true, expiresAt: null }],
          errorCode: null,
        }).success,
      ).toBe(false);
      expect(
        fullExportPackageSchema.safeParse({
          id: ID_1,
          status: "failed",
          parts: [],
          errorCode: null,
        }).success,
      ).toBe(false);
      expect(
        fullExportPackageSchema.safeParse({
          id: ID_1,
          status: "ready",
          parts: [],
          errorCode: "generation_failed",
        }).success,
      ).toBe(false);
      expect(
        fullExportPackageSchema.safeParse({
          id: ID_1,
          status: "ready",
          parts: [
            {
              id: ID_2,
              position: 1,
              rowCount: 10,
              available: true,
              expiresAt: "2026-12-30T12:00:00Z",
            },
            {
              id: ID_3,
              position: 1,
              rowCount: 10,
              available: true,
              expiresAt: "2026-12-30T12:00:00Z",
            },
          ],
          errorCode: null,
        }).success,
      ).toBe(false);
      expect(
        fullExportPackageSchema.safeParse({
          id: ID_1,
          status: "ready",
          parts: [
            {
              id: ID_2,
              position: 1,
              rowCount: 10,
              available: true,
              expiresAt: "2026-12-30T12:00:00Z",
              url: `/api/subscription/exports/${ID_1}/parts/${ID_2}/download?t=tok`,
            },
          ],
          errorCode: null,
        }).success,
      ).toBe(false);
      expect(
        fullExportPackageSchema.safeParse({
          id: ID_1,
          status: "ready",
          parts: [
            {
              id: ID_2,
              position: 1,
              rowCount: 100_001,
              available: true,
              expiresAt: "2026-12-30T12:00:00Z",
            },
          ],
          errorCode: null,
        }).success,
      ).toBe(false);
    });

    it("estreita os dois caminhos de download da F9 e preserva o guard da exportação comum", () => {
      const sessionLink = {
        url: `/api/subscription/exports/${ID_1}/parts/${ID_2}/download?t=tok_session_01`,
        expiresAt: "2026-12-23T16:45:00Z",
      };
      const restrictedLink = {
        url: `/api/restricted/owned/${ID_3}/exports/${ID_1}/parts/${ID_2}/download?t=tok_restricted_01`,
        expiresAt: "2026-12-23T16:45:00Z",
      };
      const commonLink = {
        url: `/api/exports/${ID_1}/download?t=tok_common_01`,
        expiresAt: "2026-12-23T16:45:00Z",
      };

      expect(fullExportLinkResponseSchema.safeParse(sessionLink).success).toBe(true);
      expect(fullExportLinkResponseSchema.safeParse(restrictedLink).success).toBe(true);
      expect(fullExportLinkResponseSchema.safeParse(commonLink).success).toBe(false);

      // Guard da exportação comum continua recusando caminhos da F9.
      expect(exportLinkResponseSchema.safeParse(commonLink).success).toBe(true);
      expect(exportLinkResponseSchema.safeParse(sessionLink).success).toBe(false);
      expect(exportLinkResponseSchema.safeParse(restrictedLink).success).toBe(false);

      // Recusa URL externa, sem token, parâmetro extra, travessia ou ID inválido.
      for (const badUrl of [
        `https://evil.example/api/subscription/exports/${ID_1}/parts/${ID_2}/download?t=tok`,
        `//evil.example/api/subscription/exports/${ID_1}/parts/${ID_2}/download?t=tok`,
        `/api/subscription/exports/${ID_1}/parts/${ID_2}/download`,
        `/api/subscription/exports/${ID_1}/parts/${ID_2}/download?t=`,
        `/api/subscription/exports/${ID_1}/parts/${ID_2}/download?t=tok&ctx=other`,
        `/api/subscription/exports/../exports/${ID_1}/parts/${ID_2}/download?t=tok`,
        `/api/subscription/exports/not-uuid/parts/${ID_2}/download?t=tok`,
        `/api/restricted/owned/not-uuid/exports/${ID_1}/parts/${ID_2}/download?t=tok`,
      ]) {
        expect(
          fullExportLinkResponseSchema.safeParse({
            url: badUrl,
            expiresAt: "2026-12-23T16:45:00Z",
          }).success,
        ).toBe(false);
      }
    });
  });
});
