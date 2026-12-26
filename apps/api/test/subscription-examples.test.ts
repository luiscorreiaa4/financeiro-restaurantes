import {
  PLAN_CATALOG,
  type PlanCatalog,
  type PlanTerms,
  planExcess,
  quotePlan,
  type SubscriptionPlan,
} from "@app/core";
import {
  type CatalogPlanOption,
  fullExportCreateResponseSchema,
  fullExportLinkResponseSchema,
  fullExportPackageSchema,
  fullExportRequestSchema,
  fullSubscriptionViewSchema,
  invoicePageSchema,
  limitedSubscriptionViewSchema,
  ownedSubscriptionListSchema,
  quoteRequestSchema,
  quoteResponseSchema,
  SUBSCRIPTION_SIMPLE_ERROR_CODES,
  subscriptionCommandSchema,
  subscriptionErrorSchema,
  subscriptionResultSchema,
  subscriptionViewSchema,
} from "@app/core/contracts";
import { describe, expect, it } from "vitest";
import {
  FULL_EXPORT_ERROR_MATRIX,
  FULL_EXPORT_EXAMPLES,
  OWNED_SUBSCRIPTIONS,
  SUBSCRIPTION_COMMANDS,
  SUBSCRIPTION_ERRORS,
  SUBSCRIPTION_INVOICES,
  SUBSCRIPTION_QUOTES,
  SUBSCRIPTION_RESULTS,
  SUBSCRIPTION_VIEWS,
} from "./support/subscription-examples";

function toDomainCatalog(version: string, options: readonly CatalogPlanOption[]): PlanCatalog {
  const rankByPlan = { essential: 1, professional: 2, founder: 2 } as const;
  const plans: Record<SubscriptionPlan, PlanTerms> = { ...PLAN_CATALOG.plans };

  for (const option of options) {
    const complete =
      option.maxUnits !== null &&
      option.maxUsers !== null &&
      option.queriesPerMonth !== null &&
      (option.prices.monthly !== null || option.prices.annual !== null);

    plans[option.plan] = {
      queriesPerMonth: option.queriesPerMonth ?? PLAN_CATALOG.plans[option.plan].queriesPerMonth,
      maxUnits: option.maxUnits,
      maxUsers: option.maxUsers,
      rank: complete ? rankByPlan[option.plan] : null,
      prices: {
        ...(option.prices.monthly ? { monthly: option.prices.monthly } : {}),
        ...(option.prices.annual ? { annual: option.prices.annual } : {}),
      },
    };
  }

  return {
    version,
    trialDays: PLAN_CATALOG.trialDays,
    plans,
  };
}

describe("exemplos sintéticos da assinatura e portabilidade (C1)", () => {
  it("valida todos os exemplos pelos schemas públicos de @app/core/contracts", () => {
    for (const [name, view] of Object.entries(SUBSCRIPTION_VIEWS)) {
      expect(subscriptionViewSchema.safeParse(view).success, name).toBe(true);
      if (view.mode === "full") {
        expect(fullSubscriptionViewSchema.safeParse(view).success, name).toBe(true);
      } else {
        expect(limitedSubscriptionViewSchema.safeParse(view).success, name).toBe(true);
      }
    }

    for (const [name, page] of Object.entries(SUBSCRIPTION_INVOICES)) {
      expect(invoicePageSchema.safeParse(page).success, name).toBe(true);
    }

    expect(quoteRequestSchema.safeParse(SUBSCRIPTION_QUOTES.initialRequest).success).toBe(true);
    expect(quoteResponseSchema.safeParse(SUBSCRIPTION_QUOTES.initialResponse).success).toBe(true);
    expect(
      quoteRequestSchema.safeParse(SUBSCRIPTION_QUOTES.downgradeWithExcessRequest).success,
    ).toBe(true);
    expect(
      quoteResponseSchema.safeParse(SUBSCRIPTION_QUOTES.downgradeWithExcessResponse).success,
    ).toBe(true);

    for (const [name, command] of Object.entries(SUBSCRIPTION_COMMANDS)) {
      expect(subscriptionCommandSchema.safeParse(command).success, name).toBe(true);
    }

    for (const [name, result] of Object.entries(SUBSCRIPTION_RESULTS)) {
      expect(subscriptionResultSchema.safeParse(result).success, name).toBe(true);
    }

    for (const [name, error] of Object.entries(SUBSCRIPTION_ERRORS)) {
      expect(subscriptionErrorSchema.safeParse(error).success, name).toBe(true);
    }

    const coveredErrorCodes = new Set(
      Object.values(SUBSCRIPTION_ERRORS).map((error) => error.code),
    );
    for (const code of SUBSCRIPTION_SIMPLE_ERROR_CODES) {
      expect(coveredErrorCodes.has(code), code).toBe(true);
    }
    expect(coveredErrorCodes.has("plan_limits_exceeded")).toBe(true);

    for (const [name, list] of Object.entries(OWNED_SUBSCRIPTIONS)) {
      expect(ownedSubscriptionListSchema.safeParse(list).success, name).toBe(true);
    }

    expect(fullExportRequestSchema.safeParse(FULL_EXPORT_EXAMPLES.request).success).toBe(true);
    expect(fullExportCreateResponseSchema.safeParse(FULL_EXPORT_EXAMPLES.created).success).toBe(
      true,
    );
    for (const pkg of [
      FULL_EXPORT_EXAMPLES.queued,
      FULL_EXPORT_EXAMPLES.generating,
      FULL_EXPORT_EXAMPLES.ready,
      FULL_EXPORT_EXAMPLES.withExpiredPart,
      FULL_EXPORT_EXAMPLES.failed,
    ]) {
      expect(fullExportPackageSchema.safeParse(pkg).success).toBe(true);
      // Como a API responde: posições a partir de zero e parte disponível só no pacote pronto.
      expect(pkg.parts.map((part) => part.position)).toEqual(pkg.parts.map((_, index) => index));
      if (pkg.status !== "ready") expect(pkg.parts.some((part) => part.available)).toBe(false);
    }
    for (const { situation, error } of FULL_EXPORT_ERROR_MATRIX)
      expect(subscriptionErrorSchema.safeParse(error).success, situation).toBe(true);
    expect(
      fullExportLinkResponseSchema.safeParse(FULL_EXPORT_EXAMPLES.sessionDownloadLink).success,
    ).toBe(true);
    expect(
      fullExportLinkResponseSchema.safeParse(FULL_EXPORT_EXAMPLES.restrictedDownloadLink).success,
    ).toBe(true);
  });

  it("alinha catálogo P03, preços anuais como total do ciclo e ações de cotação com a A2", () => {
    const trialView = SUBSCRIPTION_VIEWS.trialActive;
    const incompleteCatalog = toDomainCatalog(trialView.catalogVersion, trialView.catalog);

    // Sem preços/limites no catálogo P03, quotePlan devolve catalog_incomplete
    // e a visão não oferece cotar nem trocar.
    for (const option of trialView.catalog) {
      expect(
        quotePlan(
          {
            plan: option.plan,
            billingCycle: "monthly",
            contractedUnits: 1,
            founderEligible: false,
            current: null,
            usage: {
              activeUnits: trialView.usage.activeUnits,
              countedUsers: trialView.usage.countedUsers,
            },
          },
          incompleteCatalog,
        ),
      ).toEqual({ ok: false, error: { code: "catalog_incomplete" } });
    }
    expect(trialView.actions.canQuote).toBe(false);
    expect(trialView.actions.canChangePlan).toBe(false);

    // No catálogo precificado, o valor anual é o total do ciclo (maior que o mensal).
    const pricedView = SUBSCRIPTION_VIEWS.contractActive;
    const pricedCatalog = toDomainCatalog(pricedView.catalogVersion, pricedView.catalog);
    for (const option of pricedView.catalog) {
      expect(option.prices.monthly).not.toBeNull();
      expect(option.prices.annual).not.toBeNull();
      if (option.prices.monthly && option.prices.annual) {
        expect(option.prices.annual.firstUnitCents).toBeGreaterThan(
          option.prices.monthly.firstUnitCents,
        );
        expect(option.prices.annual.additionalUnitCents).toBeGreaterThan(
          option.prices.monthly.additionalUnitCents,
        );
      }
    }

    const annualQuote = quotePlan(
      {
        plan: "essential",
        billingCycle: "annual",
        contractedUnits: 3,
        founderEligible: false,
        current: null,
        usage: { activeUnits: 2, countedUsers: 4 },
      },
      pricedCatalog,
    );
    expect(annualQuote).toEqual({
      ok: true,
      value: {
        catalogVersion: "sim-v1",
        direction: "initial",
        totalCents: 250_000,
        discountCents: 50_000,
        excessUnits: 0,
        excessUsers: 0,
      },
    });
  });

  it("comprova as cotações inicial e de redução com quotePlan e planExcess do domínio", () => {
    const expiredView = SUBSCRIPTION_VIEWS.readOnlyTrialExpired;
    const expiredCatalog = toDomainCatalog(expiredView.catalogVersion, expiredView.catalog);
    const initialReq = SUBSCRIPTION_QUOTES.initialRequest;
    const initialRes = SUBSCRIPTION_QUOTES.initialResponse;

    expect(expiredView.actions.canQuote).toBe(true);
    expect(expiredView.actions.canChangePlan).toBe(true);
    expect(initialReq.expectedVersion).toBe(expiredView.version);
    expect(initialRes.version).toBe(expiredView.version);

    const initialQuoted = quotePlan(
      {
        plan: initialReq.plan,
        billingCycle: initialReq.billingCycle,
        contractedUnits: initialReq.contractedUnits,
        founderEligible: false,
        current: null,
        usage: {
          activeUnits: expiredView.usage.activeUnits,
          countedUsers: expiredView.usage.countedUsers,
        },
      },
      expiredCatalog,
    );
    expect(initialQuoted).toEqual({
      ok: true,
      value: {
        catalogVersion: initialRes.catalogVersion,
        direction: initialRes.direction,
        totalCents: initialRes.totalCents,
        discountCents: initialRes.discountCents,
        excessUnits: initialRes.excessUnits,
        excessUsers: initialRes.excessUsers,
      },
    });

    const pendingView = SUBSCRIPTION_VIEWS.contractPendingWithScheduledDowngrade;
    const pendingCatalog = toDomainCatalog(pendingView.catalogVersion, pendingView.catalog);
    const downgradeReq = SUBSCRIPTION_QUOTES.downgradeWithExcessRequest;
    const downgradeRes = SUBSCRIPTION_QUOTES.downgradeWithExcessResponse;
    const essentialOption = pendingView.catalog.find((item) => item.plan === downgradeReq.plan);

    expect(pendingView.actions.canQuote).toBe(true);
    expect(downgradeReq.expectedVersion).toBe(pendingView.version);
    expect(downgradeRes.version).toBe(pendingView.version);
    expect(downgradeRes.effectiveOn).toBe(pendingView.nextBillingOn);
    if (
      !essentialOption ||
      essentialOption.maxUnits === null ||
      essentialOption.maxUsers === null
    ) {
      throw new Error("expected priced essential option in example catalog");
    }

    const downgradeQuoted = quotePlan(
      {
        plan: downgradeReq.plan,
        billingCycle: downgradeReq.billingCycle,
        contractedUnits: downgradeReq.contractedUnits,
        founderEligible: false,
        current: {
          plan: pendingView.plan,
          contractedUnits: pendingView.contractedUnits,
        },
        usage: {
          activeUnits: pendingView.usage.activeUnits,
          countedUsers: pendingView.usage.countedUsers,
        },
      },
      pendingCatalog,
    );
    expect(downgradeQuoted).toEqual({
      ok: true,
      value: {
        catalogVersion: downgradeRes.catalogVersion,
        direction: downgradeRes.direction,
        totalCents: downgradeRes.totalCents,
        discountCents: downgradeRes.discountCents,
        excessUnits: downgradeRes.excessUnits,
        excessUsers: downgradeRes.excessUsers,
      },
    });

    const excess = planExcess(
      {
        activeUnits: pendingView.usage.activeUnits,
        countedUsers: pendingView.usage.countedUsers,
      },
      {
        maxUnits: essentialOption.maxUnits,
        maxUsers: essentialOption.maxUsers,
        contractedUnits: downgradeReq.contractedUnits,
      },
    );
    expect(excess).toEqual({
      excessUnits: downgradeRes.excessUnits,
      excessUsers: downgradeRes.excessUsers,
    });
    expect(downgradeRes.excessUnits).toBe(2);
    expect(downgradeRes.excessUsers).toBe(0);
  });

  it("mantém versões crescentes, nextAction da B2 e faturas decrescentes", () => {
    expect(SUBSCRIPTION_COMMANDS.changePlan.quoteId).toBe(
      SUBSCRIPTION_QUOTES.initialResponse.quoteId,
    );
    expect(SUBSCRIPTION_COMMANDS.changePlan.expectedVersion).toBe(
      SUBSCRIPTION_QUOTES.initialResponse.version,
    );
    expect(SUBSCRIPTION_RESULTS.changePlanPending202.subscription.version).toBeGreaterThan(
      SUBSCRIPTION_COMMANDS.changePlan.expectedVersion,
    );
    expect(SUBSCRIPTION_RESULTS.changePlanApplied200.subscription.version).toBeGreaterThan(
      SUBSCRIPTION_RESULTS.changePlanPending202.subscription.version,
    );
    expect(SUBSCRIPTION_RESULTS.changePlanPending202.nextAction).toBeNull();

    expect(SUBSCRIPTION_RESULTS.cancelApplied200.subscription.version).toBeGreaterThan(
      SUBSCRIPTION_COMMANDS.cancel.expectedVersion,
    );

    expect(SUBSCRIPTION_COMMANDS.reverse.cancellationId).toBe(
      SUBSCRIPTION_VIEWS.canceledWithinD90.cancellation.id,
    );
    expect(SUBSCRIPTION_COMMANDS.reverse.expectedVersion).toBe(
      SUBSCRIPTION_VIEWS.canceledWithinD90.version,
    );
    expect(SUBSCRIPTION_RESULTS.reverseApplied200.subscription.version).toBeGreaterThan(
      SUBSCRIPTION_COMMANDS.reverse.expectedVersion,
    );

    expect(SUBSCRIPTION_COMMANDS.regularize.expectedVersion).toBe(
      SUBSCRIPTION_VIEWS.readOnlyOverdue.version,
    );
    expect(SUBSCRIPTION_RESULTS.regularizePending202.subscription.version).toBeGreaterThan(
      SUBSCRIPTION_COMMANDS.regularize.expectedVersion,
    );
    expect(SUBSCRIPTION_RESULTS.regularizePending202.nextAction).toBe(
      `sim-${SUBSCRIPTION_RESULTS.regularizePending202.commandId}`,
    );

    const { items } = SUBSCRIPTION_INVOICES.paginated;
    for (let index = 1; index < items.length; index += 1) {
      const previous = items[index - 1];
      const current = items[index];
      expect(previous).toBeDefined();
      expect(current).toBeDefined();
      if (previous && current) {
        expect(previous.issuedOn > current.issuedOn).toBe(true);
        expect(previous.dueOn > current.dueOn).toBe(true);
      }
    }
  });
});
