import {
  type AccountAuthority,
  type AccountIntent,
  type Actor,
  type BillingCycle,
  type Clock,
  DEFAULT_TIMEZONE,
  daysBefore,
  decideAccountAction,
  effectiveAccount,
  PAID_PLANS,
  type PaidPlan,
  PLAN_CATALOG,
  type PlanCatalog,
  quotePlan,
  type WhatsappQueryStore,
} from "@app/core";
import {
  type CatalogPlanOption,
  type FullSubscriptionView,
  type InvoicePage,
  type InvoiceQuery,
  invoicePageSchema,
  type QuoteRequest,
  type QuoteResponse,
  quoteResponseSchema,
  SUBSCRIPTION_PAYMENT_METHODS,
  SUBSCRIPTION_PLANS,
  type SubscriptionCommand,
  type SubscriptionSimpleErrorCode,
  type SubscriptionView,
  subscriptionResultSchema,
  subscriptionViewSchema,
} from "@app/core/contracts";
import {
  AccountAccessError,
  assertPanelSessionIn,
  assertWritableIn,
  type Database,
  findCommandSelection,
  findDeliveryPackage,
  findSubscriptionCommand,
  findSubscriptionInvoice,
  findSubscriptionQuote,
  hasOpenInvoice,
  insertSubscriptionCommand,
  insertSubscriptionQuote,
  listSubscriptionInvoices,
  lockAccount,
  PanelSessionExpired,
  pendingSubscriptionActions,
  readAccount,
  readSubscriptionMemberName,
  readSubscriptionRecord,
  type Transaction,
  usageIn,
  withTenant,
} from "@app/db";
import { DrizzleQueryError } from "drizzle-orm";
import { z } from "zod";
import { currentQuotaMonth } from "../queries/quota-month";
import { QUOTE_TTL_MS } from "./billing-gateway";
import type { createBillingService } from "./reconcile";

/** Validade da cotação (Spec §7). */
const REQUEST_KEY_INDEX = "subscription_commands_request_unique";

/** Recusa com o corpo exato do contrato da C1. */
export class Refusal extends Error {
  constructor(
    readonly status: number,
    readonly body:
      | { code: SubscriptionSimpleErrorCode }
      | { code: "plan_limits_exceeded"; excessUnits: number; excessUsers: number },
  ) {
    super(body.code);
  }
}

export const refuse = (status: number, code: SubscriptionSimpleErrorCode) =>
  new Refusal(status, { code });

/**
 * O dono que chama, com a empresa e o vínculo resolvidos pelo servidor a partir da sessão. `panel`
 * é o contexto conferido da sessão completa; nulo é o dono sem unidade ativa, que não tem contexto
 * nem ganha um (RNF02.R8).
 */
export interface SubscriptionCaller {
  readonly tenantId: string;
  readonly membershipId: string;
  readonly userId: string;
  readonly sessionId: string;
  readonly panel: { readonly unitId: string; readonly actor: Actor } | null;
}

export interface OwnerAccessDeps {
  readonly appDb: Database;
  readonly clock: Clock;
}

export type SubscriptionServiceDeps = OwnerAccessDeps & {
  readonly planCatalog?: PlanCatalog;
  /** Efeito comercial local e fila de cobrança, na transação do comando (B2). */
  readonly registerCommandIn: ReturnType<typeof createBillingService>["registerCommandIn"];
  /** Depois do commit, entrega o comando ao worker sem esperar a varredura. Nunca lança. */
  readonly wakeBilling: (tenantId: string, commandId: string) => Promise<void>;
  readonly queries: Pick<WhatsappQueryStore, "countCharged">;
  readonly quotaFor: (tenantId: string) => Promise<number>;
  readonly newId: () => string;
};

const calendar = new Intl.DateTimeFormat("en-CA", {
  timeZone: DEFAULT_TIMEZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
const addDays = (day: string, days: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/** Só o que a P03 já permite ofertar: tetos, nível e preço do ciclo completos. */
function offeredPlans(catalog: PlanCatalog, founderEligible: boolean): CatalogPlanOption[] {
  return PAID_PLANS.flatMap((plan) => {
    const { maxUnits, maxUsers, rank, queriesPerMonth, prices } = catalog.plans[plan];
    if ((plan === "founder" && !founderEligible) || !maxUnits || !maxUsers || rank === null)
      return [];
    const price = (cycle: BillingCycle) => {
      const found = prices[cycle];
      return found && found.additionalUnitCents < found.firstUnitCents ? { ...found } : null;
    };
    const offered = { monthly: price("monthly"), annual: price("annual") };
    if (!offered.monthly && !offered.annual) return [];
    return [{ plan, maxUnits, maxUsers, queriesPerMonth, prices: offered }];
  });
}

/** Mesma régua da conta (RF37.R3): em dia até o vencimento, pendente até D+7, atrasada de D+8. */
function invoiceSituation(status: string, dueOn: string, today: string) {
  const late = status === "paid" ? 0 : daysBefore(dueOn, today);
  if (late > 7) return "overdue";
  return late > 0 ? "pending" : "up_to_date";
}

const cursorSchema = z.tuple([z.iso.date(), z.uuid()]);
export type InvoiceCursor = { issuedOn: string; id: string };
export function readCursor(cursor: string | undefined): InvoiceCursor | null {
  if (cursor === undefined) return null;
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    throw refuse(400, "invalid_request");
  }
  const parsed = cursorSchema.safeParse(value);
  if (!parsed.success) throw refuse(400, "invalid_request");
  return { issuedOn: parsed.data[0], id: parsed.data[1] };
}

/** Consumo lido fora da transação (conexão própria); só sai numa visão completa autorizada. */
interface Consumption {
  readonly queriesThisMonth: number;
  readonly queriesQuota: number;
}

export const authorityOf = (caller: SubscriptionCaller): AccountAuthority =>
  caller.panel?.actor ?? { kind: "owner_no_unit" };

/**
 * Autorização do dono numa transação: trava a conta, relê sessão, vínculo, papel e situação e, sem
 * contexto, também a ausência de unidade ativa. Serve às duas famílias de rotas da F9.
 */
export function createOwnerAccess(deps: OwnerAccessDeps) {
  /** `subscription` enquanto a leitura comercial vale; depois dela, só `reverse` (limitada). */
  async function viewIntent(tx: Transaction, caller: SubscriptionCaller): Promise<AccountIntent> {
    const account = effectiveAccount(await readAccount(tx, caller.tenantId), deps.clock.now());
    return decideAccountAction(account, authorityOf(caller), "subscription").allowed
      ? "subscription"
      : "reverse";
  }

  /** Trava a assinatura, relê vínculo e conta e exige a mesma autoridade de quem chamou. */
  async function authorize(tx: Transaction, caller: SubscriptionCaller, intent: AccountIntent) {
    const { panel, tenantId, userId, membershipId, sessionId } = caller;
    const identity = { userId, membershipId };
    await assertWritableIn(
      tx,
      tenantId,
      panel
        ? { kind: "panel", ...identity, unitId: panel.unitId }
        : { kind: "owner_no_unit", ...identity },
      intent,
      deps.clock,
      panel?.actor,
    );
    return assertPanelSessionIn(tx, tenantId, identity, sessionId, deps.clock);
  }

  /** Sem contexto, o alvo que deixou de servir é igual ao que nunca serviu: 404 sem motivo. */
  async function admit(tx: Transaction, caller: SubscriptionCaller) {
    try {
      return await authorize(tx, caller, await viewIntent(tx, caller));
    } catch (error) {
      const lost =
        error instanceof AccountAccessError &&
        (error.reason === "forbidden" || error.reason === "closed");
      throw caller.panel === null && lost ? refuse(404, "not_found") : error;
    }
  }

  /** Autoriza antes de qualquer dado e reavalia sessão e acesso antes de devolvê-lo. */
  function asOwner<T>(caller: SubscriptionCaller, run: (tx: Transaction) => Promise<T>) {
    const attempt = () =>
      withTenant(deps.appDb, caller.tenantId, async (tx) => {
        await lockAccount(tx, caller.tenantId);
        const expiry = await admit(tx, caller);
        const output = await run(tx);
        const account = effectiveAccount(await readAccount(tx, caller.tenantId), deps.clock.now());
        const decision = decideAccountAction(
          account,
          authorityOf(caller),
          await viewIntent(tx, caller),
        );
        if (!(expiry > deps.clock.now())) throw new PanelSessionExpired();
        if (!decision.allowed) throw new AccountAccessError(decision.reason);
        return output;
      });
    return attempt().catch((error: unknown) => {
      const pg = pgError(error);
      if (pg?.code !== "40P01") throw error;
      return attempt();
    });
  }

  return { asOwner, authorize };
}

/**
 * Assinatura do dono (RF37, Spec §7), igual para a sessão completa e para o dono sem unidade. Não
 * exige conta gravável: contratar e regularizar valem em somente leitura. Depois de D90 só a
 * situação limitada e a reversão continuam (RF37.R6). Toda resposta é validada pela C1.
 */
export function createSubscriptionService(deps: SubscriptionServiceDeps) {
  const catalog = deps.planCatalog ?? PLAN_CATALOG;
  const { asOwner, authorize } = createOwnerAccess(deps);

  async function buildView(
    tx: Transaction,
    caller: SubscriptionCaller,
    consumption: Consumption,
  ): Promise<SubscriptionView> {
    const { tenantId, userId } = caller;
    const authority = authorityOf(caller);
    const now = deps.clock.now();
    const snapshot = await readAccount(tx, tenantId);
    const account = effectiveAccount(snapshot, now);
    if (account.status === "closed") throw new AccountAccessError("closed");
    const record = await readSubscriptionRecord(tx, tenantId);
    const s = record.subscription;
    const pending = await pendingSubscriptionActions(tx, tenantId);
    const delivery = s.cancellationId
      ? await findDeliveryPackage(tx, tenantId, userId, s.cancellationId)
      : null;
    const deliveryUntil = delivery?.deliveryUntil?.toISOString() ?? null;

    if (!decideAccountAction(account, authority, "subscription").allowed) {
      const reversal = decideAccountAction(account, authority, "reverse");
      if (!reversal.allowed) throw new AccountAccessError(reversal.reason);
      if (!s.cancellationId) throw new AccountAccessError("inconsistent");
      return subscriptionViewSchema.parse({
        mode: "limited",
        accountStatus: "canceled",
        version: s.version,
        cancellationId: s.cancellationId,
        deliveryUntil,
        deliveryPackageId: delivery?.id ?? null,
        actions: {
          canAccessDelivery:
            !!delivery &&
            delivery.status === "ready" &&
            (!delivery.deliveryUntil || delivery.deliveryUntil > now),
          canReverse: !pending.has("reverse"),
        },
      });
    }

    const { billing } = snapshot;
    const contract = billing.kind === "contract" ? billing : null;
    const terms = catalog.plans[contract?.plan ?? "trial"];
    const usage = await usageIn(tx, tenantId);
    const open = account.status !== "canceled";
    const offered = offeredPlans(catalog, s.founderEligible);
    const canQuote = open && offered.length > 0 && billing.kind !== "unresolved";
    let scheduledChange: FullSubscriptionView["scheduledChange"] = null;
    if (s.scheduledChange) {
      const change = z
        .object({ commandId: z.uuid(), effectiveOn: z.iso.date() })
        .parse(s.scheduledChange);
      const selection = await findCommandSelection(tx, tenantId, change.commandId);
      if (!selection) throw new AccountAccessError("inconsistent");
      scheduledChange = {
        ...change,
        plan: selection.plan as PaidPlan,
        billingCycle: selection.billingCycle as BillingCycle,
        contractedUnits: selection.contractedUnits,
      };
    }
    let cancellation: FullSubscriptionView["cancellation"] = null;
    if (s.cancellationId && s.canceledBy && s.canceledAt && s.cancellationReason) {
      const name = await readSubscriptionMemberName(tx, tenantId, s.canceledBy);
      cancellation = {
        id: s.cancellationId,
        requestedBy: { id: s.canceledBy, name: (name?.trim() || "Responsável").slice(0, 200) },
        requestedAt: s.canceledAt.toISOString(),
        reason: s.cancellationReason as NonNullable<typeof cancellation>["reason"],
        reasonText: s.cancellationText,
      };
    }
    return subscriptionViewSchema.parse({
      mode: "full",
      version: s.version,
      catalogVersion: catalog.version,
      accountStatus: account.status,
      restrictionReason: account.restrictionReason,
      // Plano legado desconhecido já chega como conta inconsistente; o contrato não o nomeia.
      plan: SUBSCRIPTION_PLANS.find((plan) => plan === record.plan) ?? "trial",
      billingCycle: contract?.billingCycle ?? null,
      contractedUnits: contract?.contractedUnits ?? null,
      trialEndsAt:
        (billing.kind === "trial" || billing.kind === "pending") && billing.trialEndsAt
          ? billing.trialEndsAt.toISOString()
          : null,
      paymentStatus: account.paymentStatus,
      nextBillingOn: open && contract ? s.nextBillingOn : null,
      paymentMethodLabel:
        SUBSCRIPTION_PAYMENT_METHODS.find((label) => label === s.paymentMethodLabel) ?? null,
      usage: { ...usage, queriesThisMonth: consumption.queriesThisMonth },
      limits: {
        maxUnits: contract
          ? Math.min(contract.contractedUnits, terms.maxUnits ?? contract.contractedUnits)
          : terms.maxUnits,
        maxUsers: terms.maxUsers,
        queriesPerMonth: consumption.queriesQuota,
      },
      catalog: offered,
      scheduledChange,
      cancellation,
      dataAvailableUntil: !open && s.canceledAt ? addDays(calendar.format(s.canceledAt), 90) : null,
      deliveryUntil,
      actions: {
        canQuote,
        canChangePlan: canQuote && !s.scheduledChange && !pending.has("changePlan"),
        canCancel: open && !pending.has("cancel"),
        canReverse: !open && !pending.has("reverse"),
        canRegularize: open && !pending.has("regularize") && (await hasOpenInvoice(tx, tenantId)),
        canViewInvoices: true,
        canExportFull: true,
      },
    });
  }

  async function consumptionOf(tenantId: string): Promise<Consumption> {
    const [queriesThisMonth, queriesQuota] = await Promise.all([
      deps.queries.countCharged(tenantId, currentQuotaMonth(deps.clock)),
      deps.quotaFor(tenantId),
    ]);
    return { queriesThisMonth, queriesQuota };
  }

  /** Cotação vigente, recalculada com o uso atual; nada do cliente além da seleção validada. */
  async function offerFor(
    tx: Transaction,
    tenantId: string,
    selection: { plan: PaidPlan; billingCycle: BillingCycle; contractedUnits: number },
  ) {
    const snapshot = await readAccount(tx, tenantId);
    const { subscription: s } = await readSubscriptionRecord(tx, tenantId);
    if (snapshot.billing.kind === "unresolved") throw refuse(422, "invalid_selection");
    const result = quotePlan(
      {
        ...selection,
        founderEligible: s.founderEligible,
        current: snapshot.billing.kind === "contract" ? snapshot.billing : null,
        usage: await usageIn(tx, tenantId),
      },
      catalog,
    );
    if (!result.ok) {
      const { code } = result.error;
      if (code === "catalog_incomplete") throw refuse(503, code);
      throw refuse(422, code === "founder_ineligible" ? code : "invalid_selection");
    }
    const effectiveOn =
      result.value.direction === "downgrade" ? s.nextBillingOn : calendar.format(deps.clock.now());
    if (!effectiveOn) throw refuse(422, "invalid_selection");
    return { ...result.value, effectiveOn };
  }

  /** Valida a ação contra o estado travado e devolve a referência única do comando. */
  async function commandTarget(
    tx: Transaction,
    caller: SubscriptionCaller,
    body: SubscriptionCommand,
    version: number,
  ) {
    const { tenantId, userId } = caller;
    const pending = await pendingSubscriptionActions(tx, tenantId);
    if (pending.has(body.action)) throw refuse(409, "command_pending");
    switch (body.action) {
      case "cancel":
        return { cancellationId: deps.newId() };
      case "reverse": {
        const { subscription } = await readSubscriptionRecord(tx, tenantId);
        if (subscription.cancellationId !== body.cancellationId)
          throw refuse(409, "subscription_stale");
        return { cancellationId: body.cancellationId };
      }
      case "regularize": {
        const invoice = await findSubscriptionInvoice(tx, tenantId, body.invoiceId);
        if (!invoice) throw refuse(404, "not_found");
        if (invoice.status !== "open") throw refuse(409, "subscription_stale");
        return { invoiceId: body.invoiceId };
      }
      case "changePlan": {
        const quote = await findSubscriptionQuote(tx, tenantId, userId, body.quoteId);
        if (!quote) throw refuse(404, "not_found");
        const { subscription } = await readSubscriptionRecord(tx, tenantId);
        if (subscription.scheduledChange) throw refuse(409, "command_pending");
        if (
          quote.version !== version ||
          quote.catalogVersion !== catalog.version ||
          !(quote.expiresAt > deps.clock.now())
        )
          throw refuse(409, "quote_expired");
        const offer = await offerFor(tx, tenantId, {
          plan: quote.plan as PaidPlan,
          billingCycle: quote.billingCycle as BillingCycle,
          contractedUnits: quote.contractedUnits,
        });
        const { excessUnits, excessUsers } = offer;
        if (excessUnits || excessUsers)
          throw new Refusal(422, { code: "plan_limits_exceeded", excessUnits, excessUsers });
        if (
          offer.totalCents !== quote.totalCents ||
          offer.discountCents !== quote.discountCents ||
          offer.effectiveOn !== quote.effectiveOn
        )
          throw refuse(409, "quote_expired");
        return { quoteId: quote.id };
      }
    }
  }

  const intentOf = {
    changePlan: "change_plan",
    cancel: "cancel",
    reverse: "reverse",
    regularize: "regularize",
  } as const;

  /** Reautoriza, relê a tentativa pela chave e só então valida versão, ação e efeito. */
  async function runCommand(
    tx: Transaction,
    caller: SubscriptionCaller,
    body: SubscriptionCommand,
    consumption: Consumption,
  ) {
    const { tenantId, userId } = caller;
    let command = await findSubscriptionCommand(tx, tenantId, userId, body.clientRequestId);
    const replay = command !== null;
    if (!command) {
      await authorize(tx, caller, intentOf[body.action]);
      const { subscription } = await readSubscriptionRecord(tx, tenantId);
      if (body.expectedVersion !== subscription.version) throw refuse(409, "subscription_stale");
      const id = deps.newId();
      await insertSubscriptionCommand(tx, {
        id,
        tenantId,
        userId,
        clientRequestId: body.clientRequestId,
        action: body.action,
        expectedVersion: body.expectedVersion,
        ...(await commandTarget(tx, caller, body, subscription.version)),
      });
      await deps.registerCommandIn(
        tx,
        tenantId,
        id,
        body.action === "cancel"
          ? { reason: body.reason, ...(body.reasonText ? { reasonText: body.reasonText } : {}) }
          : undefined,
      );
      command = await findSubscriptionCommand(tx, tenantId, userId, body.clientRequestId);
      if (!command) throw new Error("comando ausente");
    }
    // Falha definitiva: a tentativa não se repete, o cliente recarrega e usa chave nova.
    if (command.status === "failed") throw refuse(409, "subscription_stale");
    const subscription = await buildView(tx, caller, consumption);
    return {
      replay,
      result: subscriptionResultSchema.parse({
        commandId: command.id,
        status: command.status,
        subscription,
        // Instrução de cobrança antiga não acompanha o acesso limitado (RF37.R6).
        nextAction:
          command.status === "pending" && subscription.mode === "full" ? command.nextAction : null,
      }),
    };
  }

  return {
    async view(caller: SubscriptionCaller): Promise<SubscriptionView> {
      const consumption = await consumptionOf(caller.tenantId);
      return asOwner(caller, (tx) => buildView(tx, caller, consumption));
    },

    async command(caller: SubscriptionCaller, body: SubscriptionCommand) {
      const consumption = await consumptionOf(caller.tenantId);
      const attempt = () => asOwner(caller, (tx) => runCommand(tx, caller, body, consumption));
      // Quem perde a corrida pela chave relê o comando vencedor, fora da transação desfeita.
      const outcome = await attempt().catch((error: unknown) => {
        const pg = pgError(error);
        if (pg?.code !== "23505" || pg.constraint !== REQUEST_KEY_INDEX) throw error;
        return attempt();
      });
      // O reenvio da mesma tentativa também acorda a fila: o primeiro aviso pode ter falhado.
      if (outcome.result.status === "pending")
        await deps.wakeBilling(caller.tenantId, outcome.result.commandId);
      return outcome;
    },

    quote(caller: SubscriptionCaller, body: QuoteRequest): Promise<QuoteResponse> {
      const { tenantId, userId } = caller;
      const { expectedVersion, ...selection } = body;
      return asOwner(caller, async (tx) => {
        await authorize(tx, caller, "change_plan");
        const { subscription } = await readSubscriptionRecord(tx, tenantId);
        if (expectedVersion !== subscription.version) throw refuse(409, "subscription_stale");
        const offer = await offerFor(tx, tenantId, selection);
        const quote = {
          quoteId: deps.newId(),
          expiresAt: new Date(deps.clock.now().getTime() + QUOTE_TTL_MS),
          version: subscription.version,
          catalogVersion: offer.catalogVersion,
          totalCents: offer.totalCents,
          discountCents: offer.discountCents,
          effectiveOn: offer.effectiveOn,
        };
        const { quoteId, ...stored } = quote;
        await insertSubscriptionQuote(tx, {
          id: quoteId,
          tenantId,
          userId,
          ...selection,
          ...stored,
        });
        return quoteResponseSchema.parse({
          ...quote,
          expiresAt: quote.expiresAt.toISOString(),
          direction: offer.direction,
          excessUnits: offer.excessUnits,
          excessUsers: offer.excessUsers,
        });
      });
    },

    /** `after` já decodificado por `readCursor`. */
    invoices(
      caller: SubscriptionCaller,
      { after, limit }: { after: InvoiceCursor | null; limit: InvoiceQuery["limit"] },
    ): Promise<InvoicePage> {
      return asOwner(caller, async (tx) => {
        await authorize(tx, caller, "subscription");
        const rows = await listSubscriptionInvoices(tx, caller.tenantId, {
          after,
          limit: limit + 1,
        });
        const page = rows.slice(0, limit);
        const last = page.at(-1);
        const today = calendar.format(deps.clock.now());
        return invoicePageSchema.parse({
          items: page.map(({ status, ...item }) => ({
            ...item,
            paymentStatus: invoiceSituation(status, item.dueOn, today),
          })),
          nextCursor:
            rows.length > limit && last
              ? Buffer.from(JSON.stringify([last.issuedOn, last.id])).toString("base64url")
              : null,
        });
      });
    },
  };
}

function pgError(error: unknown): { code?: unknown; constraint?: unknown } | null {
  const cause = error instanceof DrizzleQueryError ? error.cause : error;
  return cause instanceof Error && "code" in cause ? cause : null;
}
