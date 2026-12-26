// Assinatura da API falsa (F9, RF37, RF29.Obs3): espelha à mão /api/subscription* e
// /api/restricted/owned/:membershipId/*. A verdade é o servidor (subscription-service, reconcile,
// full-export e as rotas da F9 em apps/api); os exemplos da C1 valem só para a forma. Quem prova a
// paridade é features/subscription/fake-subscription-contract.test.ts. Na dúvida, aqui se recusa.
//
// Estado em memória por sessão (valor completo do cookie) e por vínculo; `resetSubscription()` volta
// tudo ao inicial. Sem Date.now nem Math.random: cada conta tem o próprio relógio, que só anda pelas
// rotas de teste, e os ids vêm de um contador.
//
// Fora da tela (cobrança, relógio, equipe) quem age é `/__subscription/<ação>`, só no servidor falso:
// não fica em /api, então o proxy do Next não a alcança.
import { createHash } from "node:crypto";
import { crc32 } from "node:zlib";
import { z } from "zod";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** 21/12/2026, meio-dia em São Paulo. */
const NOW = Date.parse("2026-12-21T15:00:00.000Z");
const QUOTE_TTL = 15 * MINUTE;
const LINK_TTL = HOUR;
const FILE_TTL = 7 * DAY;
const MAX_PENDING_PACKAGES = 3;
const LAST_ORDINARY_DAY = 90;
const OWNER = { id: "0190a000-0000-7000-8000-0000000000b1", name: "Dono Demo" };

const iso = (ms) => new Date(ms).toISOString();
/** Dia civil em São Paulo (sem horário de verão desde 2019). */
const businessDay = (ms) => iso(ms - 3 * HOUR).slice(0, 10);
const startOfDay = (day) => Date.parse(`${day}T03:00:00.000Z`);
const addDays = (day, days) => iso(Date.parse(`${day}T00:00:00Z`) + days * DAY).slice(0, 10);
const daysFrom = (from, to) => (Date.parse(to) - Date.parse(from)) / DAY;
function addMonths(day, months) {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCMonth(date.getUTCMonth() + months);
  return date.toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------------------
// Catálogo e cotação (espelho de catalog.ts e pricing.ts do core)
// ---------------------------------------------------------------------------------------

const PAID_PLANS = ["essential", "professional", "founder"];
const undefinedPlan = {
  queriesPerMonth: 300,
  maxUnits: null,
  maxUsers: null,
  rank: null,
  prices: {},
};
const price = (firstUnitCents, additionalUnitCents) => ({ firstUnitCents, additionalUnitCents });

export const EMPTY_CATALOG = {
  version: "p03-v1",
  trialDays: 14,
  plans: {
    trial: undefinedPlan,
    essential: undefinedPlan,
    professional: { ...undefinedPlan, queriesPerMonth: 1000 },
    founder: undefinedPlan,
  },
};
export const FAKE_CATALOG = {
  version: "sim-v1",
  trialDays: 14,
  plans: {
    trial: undefinedPlan,
    essential: {
      queriesPerMonth: 300,
      maxUnits: 3,
      maxUsers: 10,
      rank: 1,
      prices: { monthly: price(10_000, 8_000), annual: price(100_000, 75_000) },
    },
    professional: {
      queriesPerMonth: 1000,
      maxUnits: 10,
      maxUsers: 40,
      rank: 2,
      prices: { monthly: price(19_900, 14_900), annual: price(199_000, 149_000) },
    },
    // Só no mensal: o ciclo sem preço também existe.
    founder: {
      queriesPerMonth: 300,
      maxUnits: 3,
      maxUsers: 10,
      rank: 1,
      prices: { monthly: price(5_000, 4_000) },
    },
  },
};

const isRanked = (plan) => plan.maxUnits !== null && plan.maxUsers !== null && plan.rank !== null;

function directionOf({ current, contractedUnits }, target, catalog) {
  if (!current) return "initial";
  const existing = catalog.plans[current.plan];
  if (!isRanked(existing)) return null;
  const rights = [
    [target.rank, existing.rank],
    [target.maxUsers, existing.maxUsers],
    [target.queriesPerMonth, existing.queriesPerMonth],
    [contractedUnits, current.contractedUnits],
  ];
  if (rights.some(([next, previous]) => next < previous)) return "downgrade";
  if (rights.some(([next, previous]) => next > previous)) return "upgrade";
  return "equivalent";
}

/** Mesma forma e mesma ordem de recusas de `quotePlan`; o teste de contrato compara os dois. */
export function fakeQuote(input, catalog) {
  const { plan, billingCycle, contractedUnits, usage } = input;
  const no = (code) => ({ ok: false, error: { code } });
  if (contractedUnits < 1) return no("invalid_selection");
  if (plan === "founder" && input.founderEligible !== true) return no("founder_ineligible");
  const target = catalog.plans[plan];
  if (!isRanked(target)) return no("catalog_incomplete");
  if (contractedUnits > target.maxUnits) return no("invalid_selection");
  const prices = target.prices[billingCycle];
  const direction = directionOf(input, target, catalog);
  if (!prices || !direction) return no("catalog_incomplete");
  const extra = contractedUnits - 1;
  return {
    ok: true,
    value: {
      catalogVersion: catalog.version,
      direction,
      totalCents: prices.firstUnitCents + extra * prices.additionalUnitCents,
      discountCents: extra * (prices.firstUnitCents - prices.additionalUnitCents),
      excessUnits: Math.max(0, usage.activeUnits - contractedUnits),
      excessUsers: Math.max(0, usage.countedUsers - target.maxUsers),
    },
  };
}

function offeredPlans(account) {
  return PAID_PLANS.flatMap((plan) => {
    const terms = account.catalog.plans[plan];
    if ((plan === "founder" && !account.founderEligible) || !isRanked(terms)) return [];
    const { maxUnits, maxUsers, queriesPerMonth, prices } = terms;
    const { monthly = null, annual = null } = prices;
    return [{ plan, maxUnits, maxUsers, queriesPerMonth, prices: { monthly, annual } }];
  });
}

// ---------------------------------------------------------------------------------------
// Contas de partida
// ---------------------------------------------------------------------------------------

/** Vínculos das personas novas em empresas sem unidade ativa. */
export const OWNED_IDS = {
  orion: "0190a310-0000-7000-8000-000000000011",
  cedro: "0190a310-0000-7000-8000-000000000012",
  orionOfSession: "0190a310-0000-7000-8000-000000000021",
};
/** Vínculo da persona com uma empresa em que há unidade ativa. */
export const membershipIdFor = (tenantId) => `0190a300-0000-7000-8000-${tenantId.slice(-12)}`;

/** Id fixo de um dado de partida, próprio do vínculo: o de uma empresa nunca serve em outra. */
const seedId = (membershipId, kind, n) =>
  `0190a32${kind}-0000-7000-8000-${membershipId.slice(-4)}${String(n).padStart(8, "0")}`;
const INVOICE = 0;
const PACKAGE = 1;
const PART = 2;
const COMMAND = 3;
const CANCELLATION = 4;

/** Uma fatura por mês, da mais nova (`lastIssued`) para trás, com 7 dias para pagar. */
function invoicesOf(membershipId, account, lastIssued, count, openFirst = false) {
  return Array.from({ length: count }, (_, index) => {
    const issuedOn = addMonths(lastIssued, -index);
    return {
      id: seedId(membershipId, INVOICE, count - index),
      issuedOn,
      dueOn: addDays(issuedOn, 7),
      amountCents: fakeQuote(
        { ...account, current: null, founderEligible: false, usage: { activeUnits: 0 } },
        FAKE_CATALOG,
      ).value.totalCents,
      status: openFirst && index === 0 ? "open" : "paid",
      plan: account.plan,
      billingCycle: account.billingCycle,
    };
  });
}

const contract = (plan, billingCycle, contractedUnits, nextBillingOn) => ({
  kind: "contract",
  plan,
  billingCycle,
  contractedUnits,
  nextBillingOn,
});
const trial = (endsAt) => ({ kind: "trial", trialEndsAt: Date.parse(endsAt) });
const EXPIRED_TRIAL = () => trial("2026-12-20T15:00:00.000Z");

/** Cancelada `days` dias antes de agora, com contrato anual quitado: reverter a deixa em dia. */
function canceled(membershipId, days) {
  const billing = contract("professional", "annual", 1, "2027-06-10");
  return {
    version: 7,
    billing,
    invoices: invoicesOf(membershipId, billing, "2026-06-10", 1),
    stored: { status: "canceled", restrictionReason: null },
    cancellation: {
      id: seedId(membershipId, CANCELLATION, 1),
      at: NOW - days * DAY,
      reason: "price",
      reasonText: "Pausa no movimento",
    },
  };
}

/** Partes de um pacote; sem `until`, ainda não há cópia. */
const partsOf = (newId, until) =>
  [1200, 420].map((rowCount, position) => ({
    id: newId(position + 1),
    position,
    rowCount,
    expiresAt: until,
    link: null,
  }));

/** Entrega automática da geração vigente: pronta e avisada agora, ou ainda em geração. */
function deliveryOf(membershipId, cancellationId, status, now) {
  const until = status === "ready" ? now + FILE_TTL : null;
  return {
    id: seedId(membershipId, PACKAGE, 1),
    clientRequestId: null,
    generation: cancellationId,
    status,
    errorCode: null,
    deliveryUntil: until,
    parts: partsOf((n) => seedId(membershipId, PART, n), until),
  };
}

function afterD90(membershipId, delivery) {
  const account = canceled(membershipId, 91);
  return {
    ...account,
    packages: delivery ? [deliveryOf(membershipId, account.cancellation.id, delivery, NOW)] : [],
  };
}

const SEEDS = {
  /** A de quem já era `active` antes da F9. */
  regular: (id, units) => {
    const billing = contract("professional", "monthly", Math.max(1, units), "2027-01-05");
    return { version: 4, billing, invoices: invoicesOf(id, billing, "2026-12-05", 3) };
  },
  /** Mais de uma página de faturas (20 por página). */
  longHistory: (id, units) => ({
    ...SEEDS.regular(id, units),
    invoices: invoicesOf(
      id,
      contract("professional", "monthly", units, "2027-01-05"),
      "2026-12-05",
      23,
    ),
  }),
  trial: () => ({
    version: 1,
    billing: trial("2027-01-04T15:00:00.000Z"),
    catalog: EMPTY_CATALOG,
    paymentMethodLabel: null,
  }),
  trialExpired: () => ({
    version: 2,
    billing: EXPIRED_TRIAL(),
    stored: { status: "read_only", restrictionReason: "trial_expired" },
    paymentMethodLabel: null,
  }),
  /** Venceu há 3 dias. */
  pending: (id, units) => {
    const billing = contract("professional", "monthly", units, "2027-01-11");
    return {
      version: 5,
      billing,
      invoices: invoicesOf(id, billing, "2026-12-11", 3, true),
      paymentMethodLabel: "boleto",
    };
  },
  /** Venceu há 13 dias. */
  overdue: (id, units) => {
    const billing = contract("essential", "monthly", Math.max(1, units), "2027-01-01");
    return {
      version: 6,
      billing,
      invoices: invoicesOf(id, billing, "2026-12-01", 3, true),
      stored: { status: "read_only", restrictionReason: "overdue" },
      paymentMethodLabel: "card",
    };
  },
  scheduled: (id, units) => {
    const commandId = seedId(id, COMMAND, 1);
    return {
      ...SEEDS.regular(id, units),
      version: 6,
      commands: [{ id: commandId, action: "changePlan", status: "applied", clientRequestId: null }],
      scheduledChange: {
        commandId,
        plan: "essential",
        billingCycle: "monthly",
        contractedUnits: units,
        effectiveOn: "2027-01-05",
      },
    };
  },
  canceled: (id) => canceled(id, 30),
  limitedReady: (id) => afterD90(id, "ready"),
  limitedPreparing: (id) => afterD90(id, "generating"),
  limitedBare: (id) => afterD90(id, null),
};

let accounts = new Map();
let lost = new Map();
let counter = 0;

export function resetSubscription() {
  accounts = new Map();
  lost = new Map();
  counter = 0;
}

const nextId = () => {
  counter += 1;
  return `0190a330-0000-7000-8000-${String(counter).padStart(12, "0")}`;
};

/** A conta deste vínculo nesta sessão. Nada é dividido entre sessões, nem entre vínculos. */
function accountOf(session, company) {
  const key = `${session}|${company.membershipId}`;
  let account = accounts.get(key);
  if (!account) {
    const units = company.unitIds.length;
    account = {
      key,
      now: NOW,
      stored: { status: "active", restrictionReason: null },
      catalog: FAKE_CATALOG,
      founderEligible: false,
      paymentMethodLabel: "pix",
      usage: { activeUnits: units, countedUsers: 8, queriesThisMonth: 95 },
      scheduledChange: null,
      cancellation: null,
      invoices: [],
      commands: [],
      quotes: [],
      packages: [],
      failing: new Set(),
      ...SEEDS[company.seed](company.membershipId, units),
    };
    accounts.set(key, account);
  }
  return account;
}

// ---------------------------------------------------------------------------------------
// Situação da conta (espelho de effectiveAccount e projectIn)
// ---------------------------------------------------------------------------------------

function effective(account) {
  const { billing, cancellation, now } = account;
  if (cancellation) {
    const day = daysFrom(businessDay(cancellation.at), businessDay(now));
    return {
      status: "canceled",
      restrictionReason: null,
      paymentStatus: null,
      limited: day > LAST_ORDINARY_DAY,
    };
  }
  const active = (paymentStatus) => ({ status: "active", restrictionReason: null, paymentStatus });
  const blocked = (restrictionReason, paymentStatus) => ({
    status: "read_only",
    restrictionReason,
    paymentStatus,
  });
  if (billing.kind !== "contract") {
    const paymentStatus = billing.kind === "pending" ? "pending" : null;
    return now >= billing.trialEndsAt
      ? blocked("trial_expired", paymentStatus)
      : active(paymentStatus);
  }
  const open = account.invoices.filter((invoice) => invoice.status === "open");
  const oldest = open.map((invoice) => invoice.dueOn).sort()[0];
  const days = oldest === undefined ? 0 : daysFrom(oldest, businessDay(now));
  if (days > 7) return blocked("overdue", "overdue");
  return active(days > 0 ? "pending" : "up_to_date");
}

/** Mudou a situação guardada, sobe a versão. Conta cancelada não é reprojetada. */
function project(account) {
  if (account.cancellation) return;
  const { status, restrictionReason } = effective(account);
  const { stored } = account;
  if (stored.status === status && stored.restrictionReason === restrictionReason) return;
  account.stored = { status, restrictionReason };
  account.version += 1;
}

/** O que `/api/me`, a casca e as outras rotas sabem da conta: a mesma situação da assinatura. */
export function accessOf(session, company) {
  const { status, limited = false } = effective(accountOf(session, company));
  return { accountStatus: status, limitedAccess: limited };
}

/** Vínculos que a pessoa ainda tem (`/__subscription/drop` tira um). */
export const keptMemberships = (session, companies) =>
  companies.filter((company) => !lost.get(session)?.has(company.membershipId));

// ---------------------------------------------------------------------------------------
// Visão
// ---------------------------------------------------------------------------------------

const isPending = (account, action) =>
  account.commands.some((command) => command.action === action && command.status === "pending");
/** O pacote automático da geração vigente (o mais recente vem no fim). */
const deliveryPackage = (account) =>
  account.packages.findLast(
    (pkg) => pkg.clientRequestId === null && pkg.generation === account.cancellation?.id,
  );

function viewOf(account) {
  const { billing, cancellation, version, now } = account;
  const state = effective(account);
  const delivery = cancellation ? deliveryPackage(account) : undefined;
  const until = delivery?.deliveryUntil ?? null;
  const deliveryUntil = until === null ? null : iso(until);
  if (state.limited) {
    return {
      mode: "limited",
      accountStatus: "canceled",
      version,
      cancellationId: cancellation.id,
      deliveryUntil,
      deliveryPackageId: delivery?.id ?? null,
      actions: {
        canAccessDelivery: delivery?.status === "ready" && (until === null || until > now),
        canReverse: !isPending(account, "reverse"),
      },
    };
  }

  const signed = billing.kind === "contract" ? billing : null;
  const terms = account.catalog.plans[signed?.plan ?? "trial"];
  const catalog = offeredPlans(account);
  const open = !cancellation;
  const canQuote = open && catalog.length > 0;
  const hasOpenInvoice = account.invoices.some((invoice) => invoice.status === "open");
  return {
    mode: "full",
    version,
    catalogVersion: account.catalog.version,
    accountStatus: state.status,
    restrictionReason: state.restrictionReason,
    plan: signed?.plan ?? "trial",
    billingCycle: signed?.billingCycle ?? null,
    contractedUnits: signed?.contractedUnits ?? null,
    trialEndsAt: signed ? null : iso(billing.trialEndsAt),
    paymentStatus: state.paymentStatus,
    nextBillingOn: open && signed ? signed.nextBillingOn : null,
    paymentMethodLabel: account.paymentMethodLabel,
    usage: account.usage,
    limits: {
      maxUnits: signed
        ? Math.min(signed.contractedUnits, terms.maxUnits ?? signed.contractedUnits)
        : terms.maxUnits,
      maxUsers: terms.maxUsers,
      queriesPerMonth: terms.queriesPerMonth,
    },
    catalog,
    scheduledChange: account.scheduledChange,
    cancellation: cancellation && {
      id: cancellation.id,
      requestedBy: OWNER,
      requestedAt: iso(cancellation.at),
      reason: cancellation.reason,
      reasonText: cancellation.reasonText,
    },
    dataAvailableUntil: cancellation
      ? addDays(businessDay(cancellation.at), LAST_ORDINARY_DAY)
      : null,
    deliveryUntil,
    actions: {
      canQuote,
      canChangePlan: canQuote && !account.scheduledChange && !isPending(account, "changePlan"),
      canCancel: open && !isPending(account, "cancel"),
      canReverse: !open && !isPending(account, "reverse"),
      canRegularize: open && !isPending(account, "regularize") && hasOpenInvoice,
      canViewInvoices: true,
      canExportFull: true,
    },
  };
}

// ---------------------------------------------------------------------------------------
// Corpos (espelho dos schemas estritos da C1; o teste compara o que cada um aceita)
// ---------------------------------------------------------------------------------------

const int = z.int().min(1).max(2_147_483_647);
const attempt = z.uuid().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4/i);
const cycle = z.enum(["monthly", "annual"]);
const envelope = { expectedVersion: int, clientRequestId: attempt };
const commandSchema = z.discriminatedUnion("action", [
  z.strictObject({ ...envelope, action: z.literal("changePlan"), quoteId: z.uuid() }),
  z.strictObject({
    ...envelope,
    action: z.literal("cancel"),
    reason: z.enum([
      "price",
      "unused",
      "missing_feature",
      "restaurant_closed",
      "switched",
      "other",
    ]),
    reasonText: z.string().trim().max(1000).optional(),
  }),
  z.strictObject({ ...envelope, action: z.literal("reverse"), cancellationId: z.uuid() }),
  z.strictObject({ ...envelope, action: z.literal("regularize"), invoiceId: z.uuid() }),
]);
const quoteSchema = z.strictObject({
  plan: z.enum(PAID_PLANS),
  billingCycle: cycle,
  contractedUnits: int,
  expectedVersion: int,
});
const exportSchema = z.strictObject({ clientRequestId: attempt });
const pageSchema = z.strictObject({
  cursor: z.string().min(1).max(512).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
const cursorSchema = z.tuple([z.iso.date(), z.uuid()]);

/** Recusa com o corpo do contrato. */
class Refusal extends Error {
  constructor(status, code, extra = {}) {
    super(code);
    this.answer = { status, body: { code, ...extra } };
  }
}
function parse(schema, value) {
  const result = schema.safeParse(value);
  if (!result.success) throw new Refusal(400, "invalid_request");
  return result.data;
}
const reply = (status, body) => ({ status, body });

// ---------------------------------------------------------------------------------------
// Assinatura: visão, faturas, cotação e comandos
// ---------------------------------------------------------------------------------------

/** O que o dono pode na situação da conta (`decideAccountAction`). */
function authorize(account, intent) {
  const { status, limited } = effective(account);
  if (status === "canceled") {
    if (intent === "delivery" || intent === "reverse") return;
    const ordinary = intent === "subscription" || intent === "full_export";
    if (limited || !ordinary) throw new Refusal(403, "account_canceled");
  } else if (intent === "reverse" || intent === "delivery") {
    throw new Refusal(403, "forbidden");
  }
}

/** Indisponível uma vez (`/__subscription/fail-next`), antes de qualquer efeito. */
function failOnce(account, operation) {
  if (account.failing.delete(operation)) throw new Refusal(503, "service_unavailable");
}

function invoices(account, query) {
  const { cursor, limit } = parse(pageSchema, query);
  let after = null;
  if (cursor !== undefined) {
    let value;
    try {
      value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    } catch {
      throw new Refusal(400, "invalid_request");
    }
    after = parse(cursorSchema, value);
  }
  authorize(account, "subscription");
  const today = businessDay(account.now);
  const keyOf = ({ issuedOn, id }) => `${issuedOn} ${id}`;
  const rows = [...account.invoices]
    .sort((a, b) => (keyOf(a) < keyOf(b) ? 1 : -1))
    .filter((invoice) => after === null || keyOf(invoice) < after.join(" "));
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return reply(200, {
    items: page.map(({ status, ...item }) => {
      const late = status === "paid" ? 0 : daysFrom(item.dueOn, today);
      return {
        ...item,
        paymentStatus: late > 7 ? "overdue" : late > 0 ? "pending" : "up_to_date",
      };
    }),
    nextCursor:
      rows.length > limit
        ? Buffer.from(JSON.stringify([last.issuedOn, last.id])).toString("base64url")
        : null,
  });
}

/** A oferta de agora para a seleção, com o uso e o contrato da própria conta. */
function offerFor(account, selection) {
  const { billing } = account;
  const result = fakeQuote(
    {
      ...selection,
      founderEligible: account.founderEligible,
      current: billing.kind === "contract" ? billing : null,
      usage: account.usage,
    },
    account.catalog,
  );
  if (!result.ok) {
    const { code } = result.error;
    throw new Refusal(code === "catalog_incomplete" ? 503 : 422, code);
  }
  const downgrade = result.value.direction === "downgrade";
  return {
    ...result.value,
    effectiveOn: downgrade ? billing.nextBillingOn : businessDay(account.now),
  };
}

function quote(account, body) {
  const { expectedVersion, ...selection } = parse(quoteSchema, body);
  authorize(account, "change_plan");
  if (expectedVersion !== account.version) throw new Refusal(409, "subscription_stale");
  const offer = offerFor(account, selection);
  const stored = {
    quoteId: nextId(),
    expiresAt: iso(account.now + QUOTE_TTL),
    version: account.version,
    ...offer,
  };
  account.quotes.push({ ...stored, selection });
  return reply(200, stored);
}

/** Pendência e alvo, nesta ordem, com a versão já conferida. */
function targetOf(account, body) {
  if (isPending(account, body.action)) throw new Refusal(409, "command_pending");
  switch (body.action) {
    case "cancel":
      return { cancellationId: nextId() };
    case "reverse":
      if (body.cancellationId !== account.cancellation.id)
        throw new Refusal(409, "subscription_stale");
      return { cancellationId: body.cancellationId };
    case "regularize": {
      const invoice = account.invoices.find(({ id }) => id === body.invoiceId);
      if (!invoice) throw new Refusal(404, "not_found");
      if (invoice.status !== "open") throw new Refusal(409, "subscription_stale");
      return { invoiceId: invoice.id };
    }
    case "changePlan": {
      const found = account.quotes.find(({ quoteId }) => quoteId === body.quoteId);
      if (!found) throw new Refusal(404, "not_found");
      if (account.scheduledChange) throw new Refusal(409, "command_pending");
      if (found.version !== account.version || Date.parse(found.expiresAt) <= account.now)
        throw new Refusal(409, "quote_expired");
      const { excessUnits, excessUsers, effectiveOn } = offerFor(account, found.selection);
      if (excessUnits > 0 || excessUsers > 0)
        throw new Refusal(422, "plan_limits_exceeded", { excessUnits, excessUsers });
      // O preço do catálogo simulado não muda; o dia, sim.
      if (effectiveOn !== found.effectiveOn) throw new Refusal(409, "quote_expired");
      return { quote: found };
    }
  }
}

const INTENTS = {
  changePlan: "change_plan",
  cancel: "cancel",
  reverse: "reverse",
  regularize: "regularize",
};

/** O efeito local do comando aceito (`registerCommandIn`): só cancelar já muda a conta. */
function register(account, command, body) {
  if (command.action === "cancel") {
    if (account.scheduledChange) {
      const scheduled = account.commands.find(({ id }) => id === account.scheduledChange.commandId);
      scheduled.status = "failed";
    }
    for (const other of account.commands)
      if (other.status === "pending" && other !== command) other.status = "failed";
    account.scheduledChange = null;
    if (account.billing.kind === "pending") account.billing.kind = "trial";
    account.cancellation = {
      id: command.cancellationId,
      at: account.now,
      reason: body.reason,
      reasonText: body.reasonText || null,
    };
  } else if (command.action === "changePlan" && account.billing.kind === "trial") {
    account.billing.kind = "pending";
  }
  account.version += 1;
  project(account);
}

function command(account, raw) {
  const body = parse(commandSchema, raw);
  failOnce(account, "command");
  let found = account.commands.find((c) => c.clientRequestId === body.clientRequestId);
  const replay = found !== undefined;
  if (!found) {
    authorize(account, INTENTS[body.action]);
    if (body.expectedVersion !== account.version) throw new Refusal(409, "subscription_stale");
    const target = targetOf(account, body);
    found = {
      id: nextId(),
      action: body.action,
      clientRequestId: body.clientRequestId,
      status: "pending",
      nextAction: null,
      ...target,
    };
    account.commands.push(found);
    register(account, found, body);
  }
  // Falha definitiva: a tentativa não se repete.
  if (found.status === "failed") throw new Refusal(409, "subscription_stale");
  const subscription = viewOf(account);
  const answer = reply(replay ? 200 : 202, {
    commandId: found.id,
    status: found.status,
    subscription,
    nextAction:
      found.status === "pending" && subscription.mode === "full" ? found.nextAction : null,
  });
  // O adaptador responde depois do commit: a instrução de cobrança só aparece na repetição, e só a
  // quem regulariza (fake-billing-gateway.ts).
  if (found.action === "regularize") found.nextAction = `sim-${found.id}`;
  return answer;
}

/** A confirmação do provedor (`applyEvent`). */
function confirm(account, found) {
  if (found.action === "changePlan") {
    const { selection, direction, effectiveOn } = found.quote;
    if (direction === "downgrade") {
      account.scheduledChange = { commandId: found.id, ...selection, effectiveOn };
    } else {
      const months = selection.billingCycle === "annual" ? 12 : 1;
      account.billing = {
        kind: "contract",
        ...selection,
        nextBillingOn: addMonths(effectiveOn, months),
      };
    }
  } else if (found.action === "regularize") {
    account.invoices.find(({ id }) => id === found.invoiceId).status = "paid";
  } else if (found.action === "reverse") {
    for (const other of account.commands)
      if (other.action === "cancel" && other.status === "pending") other.status = "failed";
    account.cancellation = null;
    account.stored = { ...account.stored, status: "active" };
  }
  found.status = "applied";
  account.version += 1;
  project(account);
}

// ---------------------------------------------------------------------------------------
// Pacote integral
// ---------------------------------------------------------------------------------------

function createPackage(account, body) {
  const { clientRequestId } = parse(exportSchema, body);
  authorize(account, "full_export");
  const existing = account.packages.find((pkg) => pkg.clientRequestId === clientRequestId);
  if (existing) return reply(200, { id: existing.id, status: existing.status });
  const waiting = account.packages.filter(
    (pkg) =>
      pkg.clientRequestId !== null && (pkg.status === "queued" || pkg.status === "generating"),
  );
  if (waiting.length >= MAX_PENDING_PACKAGES) throw new Refusal(429, "rate_limited");
  const pkg = {
    id: nextId(),
    clientRequestId,
    generation: null,
    status: "queued",
    errorCode: null,
    deliveryUntil: null,
    willFail: account.failing.delete("generation"),
    parts: partsOf(nextId, null),
  };
  account.packages.push(pkg);
  // Fila fora do ar: o pedido já está gravado, e a mesma chave o retoma.
  failOnce(account, "create");
  return reply(202, { id: pkg.id, status: pkg.status });
}

/** O pacote que ainda pode ser entregue a esta pessoa; o automático exige a geração vigente. */
function ownPackage(account, id) {
  const pkg = account.packages.find((candidate) => candidate.id === id);
  if (!pkg) throw new Refusal(404, "not_found");
  if (pkg.clientRequestId !== null) authorize(account, "full_export");
  else if (pkg.generation !== account.cancellation?.id) throw new Refusal(404, "not_found");
  return pkg;
}
function ownPart(account, id, partId) {
  const pkg = ownPackage(account, id);
  const part = pkg.parts.find((candidate) => candidate.id === partId);
  if (!part) throw new Refusal(404, "not_found");
  return { pkg, part };
}
const isAvailable = (account, pkg, part) =>
  pkg.status === "ready" && part.expiresAt !== null && part.expiresAt > account.now;

/** Responde a situação de agora e só depois anda um passo, como o worker faria entre consultas. */
function readPackage(account, id) {
  const pkg = ownPackage(account, id);
  const body = {
    id: pkg.id,
    status: pkg.status,
    parts: pkg.parts.map((part) => ({
      id: part.id,
      position: part.position,
      rowCount: part.rowCount,
      available: isAvailable(account, pkg, part),
      expiresAt: part.expiresAt === null ? null : iso(part.expiresAt),
    })),
    errorCode: pkg.status === "failed" ? pkg.errorCode : null,
  };
  if (pkg.clientRequestId !== null) {
    if (pkg.status === "queued") pkg.status = "generating";
    else if (pkg.status === "generating" && pkg.willFail) {
      pkg.status = "failed";
      pkg.errorCode = "generation_failed";
    } else if (pkg.status === "generating") {
      pkg.status = "ready";
      for (const part of pkg.parts) part.expiresAt = account.now + FILE_TTL;
    }
  }
  return reply(200, body);
}

/** O token fica preso à parte: não serve em outra parte, pacote, conta ou sessão. */
function createLink(account, id, partId, exportsPath) {
  const { pkg, part } = ownPart(account, id, partId);
  if (!isAvailable(account, pkg, part)) throw new Refusal(410, "link_expired");
  counter += 1;
  const token = createHash("sha256")
    .update(`${account.key}|${part.id}|${counter}`)
    .digest("base64url");
  const path = `${exportsPath}/${pkg.id}/parts/${part.id}/download`;
  const expiresAt = Math.min(account.now + LINK_TTL, part.expiresAt);
  part.link = { token, expiresAt };
  return reply(200, { url: `${path}?t=${token}`, expiresAt: iso(expiresAt) });
}

function download(account, id, partId, token) {
  const { pkg, part } = ownPart(account, id, partId);
  const valid =
    isAvailable(account, pkg, part) &&
    part.link !== null &&
    part.link.expiresAt >= account.now &&
    part.link.token === token;
  if (!valid) throw new Refusal(410, "link_expired");
  const number = part.position + 1;
  return {
    status: 200,
    raw: zip({
      "lancamentos.csv": `\uFEFFData;Descrição;Valor\r\n01/10/2026;Insumo sintético ${number};10,00\r\n`,
      "historico.csv": "\uFEFFLançamento;Campo;Antes;Depois\r\n",
    }),
    headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": `attachment; filename="exportacao-completa_parte-${number}.zip"`,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  };
}

/** ZIP mínimo, sem compressão. */
function zip(files) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text, "utf8");
    // Do campo "versão necessária" ao "tamanho do extra": igual nos dois cabeçalhos.
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0);
    common.writeUInt16LE(0x21, 8); // 01/01/1980
    common.writeUInt32LE(crc32(data), 10);
    common.writeUInt32LE(data.length, 14);
    common.writeUInt32LE(data.length, 18);
    common.writeUInt16LE(name.length, 22);
    const local = Buffer.concat([Buffer.from("PK\x03\x04"), common, Buffer.from(name), data]);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(offset, 10);
    const madeBy = Buffer.from([20, 0]);
    central.push(Buffer.from("PK\x01\x02"), madeBy, common, tail, Buffer.from(name));
    locals.push(local);
    offset += local.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(18);
  end.writeUInt16LE(locals.length, 4);
  end.writeUInt16LE(locals.length, 6);
  end.writeUInt32LE(directory.length, 8);
  end.writeUInt32LE(offset, 12);
  return Buffer.concat([...locals, directory, Buffer.from("PK\x05\x06"), end]);
}

// ---------------------------------------------------------------------------------------
// Rotas
// ---------------------------------------------------------------------------------------

const SESSION_PATH = "/api/subscription";
const OWNED_PATH = "/api/restricted/owned";
const OPERATIONS = [
  // [método, caminho depois da raiz da família, operação, segue depois de D90]
  ["GET", /^\/subscription$/, "view", true],
  ["PATCH", /^\/subscription$/, "command", true],
  ["POST", /^\/subscription\/quote$/, "quote", false],
  ["GET", /^\/subscription\/invoices$/, "invoices", false],
  ["POST", /^\/exports$/, "create", true],
  ["GET", /^\/exports\/([^/]+)$/, "package", true],
  ["POST", /^\/exports\/([^/]+)\/parts\/([^/]+)\/link$/, "link", true],
  ["GET", /^\/exports\/([^/]+)\/parts\/([^/]+)\/download$/, "download", true],
];

/** Caminho das rotas da F9, de qualquer método: é onde a origem é conferida. */
export const isSubscriptionPath = (pathname) =>
  [SESSION_PATH, OWNED_PATH].some((root) => pathname === root || pathname.startsWith(`${root}/`));

/** A operação pedida, ou nulo se a rota não existe. `allowLimited` só importa à família da sessão. */
export function subscriptionRoute(method, pathname) {
  if (method === "GET" && pathname === OWNED_PATH)
    return { family: "restricted", operation: "list" };
  const vinculo = /^\/api\/restricted\/owned\/([^/]+)(\/.+)$/.exec(pathname);
  // Na sessão o pacote mora em /api/subscription/exports; no vínculo, ao lado de /subscription.
  const rest = vinculo
    ? vinculo[2]
    : pathname.replace("/api/subscription/exports", "/exports").replace(/^\/api\//, "/");
  for (const [verb, pattern, operation, allowLimited] of OPERATIONS) {
    const found = verb === method ? pattern.exec(rest) : null;
    if (!found) continue;
    const params = { packageId: found[1], partId: found[2] };
    return vinculo
      ? { family: "restricted", membershipId: vinculo[1], operation, params }
      : { family: "session", operation, params, allowLimited };
  }
  return null;
}

/** Empresas do dono sem unidade ativa, na ordem do servidor. */
export function ownedCompanies(companies) {
  return companies
    .filter((company) => company.role === "owner" && company.unitIds.length === 0)
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function answerOwnedList(session, companies) {
  return reply(200, {
    items: ownedCompanies(companies).map((company) => ({
      membershipId: company.membershipId,
      tenantName: company.name,
      accountStatus: accessOf(session, company).accountStatus,
    })),
  });
}

/** Roda a operação na conta do vínculo já conferido por fake-api.mjs. */
export function answerSubscription(session, company, route, url, body) {
  const account = accountOf(session, company);
  const { searchParams } = new URL(url, "http://localhost");
  const { packageId, partId } = route.params;
  const exportsPath =
    route.family === "session"
      ? `${SESSION_PATH}/exports`
      : `${OWNED_PATH}/${company.membershipId}/exports`;
  try {
    switch (route.operation) {
      case "view":
        failOnce(account, "view");
        return reply(200, viewOf(account));
      case "invoices": {
        failOnce(account, "invoices");
        // Parâmetro repetido chega como lista, que o contrato recusa.
        const query = {};
        for (const key of searchParams.keys()) {
          const all = searchParams.getAll(key);
          query[key] = all.length > 1 ? all : all[0];
        }
        return invoices(account, query);
      }
      case "quote":
        failOnce(account, "quote");
        return quote(account, body);
      case "command":
        return command(account, body);
      case "create":
        return createPackage(account, body);
      case "package":
        failOnce(account, "package");
        return readPackage(account, packageId);
      case "link":
        failOnce(account, "link");
        return createLink(account, packageId, partId, exportsPath);
      case "download":
        failOnce(account, "download");
        return download(account, packageId, partId, searchParams.get("t"));
    }
  } catch (error) {
    if (error instanceof Refusal) return error.answer;
    throw error;
  }
}

// ---------------------------------------------------------------------------------------
// Rotas de teste
// ---------------------------------------------------------------------------------------

const FAILURES = [
  "view",
  "command",
  "quote",
  "invoices",
  "create",
  "package",
  "link",
  "download",
  "generation",
];
const optionalMembership = { membershipId: z.uuid().optional() };
/** Cada ação devolve `false` quando não havia o que fazer: o teste não pode passar por engano. */
const OUTSIDE = {
  /** O provedor confirma o comando pendente mais recente (ou o da ação pedida). */
  confirm: [
    z.strictObject({ ...optionalMembership, action: z.enum(Object.keys(INTENTS)).optional() }),
    (account, { action }) => {
      const found = account.commands.findLast(
        (c) => c.status === "pending" && (action === undefined || c.action === action),
      );
      if (!found) return false;
      confirm(account, found);
    },
  ],
  /** Outra aba, a equipe ou a varredura mexeu na conta. */
  bump: [
    z.strictObject(optionalMembership),
    (account) => {
      account.version += 1;
    },
  ],
  /** Primeiro instante de D91, com ou sem a entrega automática. */
  "pass-d90": [
    z.strictObject({ ...optionalMembership, delivery: z.enum(["ready", "generating"]).optional() }),
    (account, { delivery }) => {
      const { cancellation } = account;
      if (!cancellation || effective(account).limited) return false;
      account.now = startOfDay(addDays(businessDay(cancellation.at), LAST_ORDINARY_DAY + 1));
      const membershipId = account.key.split("|")[1];
      if (delivery)
        account.packages.push(deliveryOf(membershipId, cancellation.id, delivery, account.now));
    },
  ],
  /** O relógio desta conta anda. A virada do ciclo não é simulada. */
  advance: [
    z.strictObject({ ...optionalMembership, minutes: z.int().min(1) }),
    (account, { minutes }) => {
      if (account.scheduledChange) return false;
      account.now += minutes * MINUTE;
    },
  ],
  /** A próxima chamada desta operação responde 503; `generation` faz o próximo pacote falhar. */
  "fail-next": [
    z.strictObject({ ...optionalMembership, operation: z.enum(FAILURES) }),
    (account, { operation }) => {
      account.failing.add(operation);
    },
  ],
};

/** `/__subscription/<ação>`, pela sessão do cookie. Com mais de uma empresa, o vínculo é explícito. */
export function answerOutside(session, companies, action, body) {
  if (action === "drop") {
    const target = z.strictObject({ membershipId: z.uuid() }).safeParse(body);
    const known = companies.some((c) => c.membershipId === target.data?.membershipId);
    if (!known) return reply(400, { code: "invalid_request" });
    if (!lost.has(session)) lost.set(session, new Set());
    lost.get(session).add(target.data.membershipId);
    return reply(204);
  }
  const found = Object.hasOwn(OUTSIDE, action) ? OUTSIDE[action] : null;
  if (!found) return reply(404, { code: "not_found" });
  const [schema, run] = found;
  const input = schema.safeParse(body);
  const matching = companies.filter(
    (c) => input.data?.membershipId === undefined || c.membershipId === input.data.membershipId,
  );
  if (!input.success || matching.length !== 1) return reply(400, { code: "invalid_request" });
  const done = run(accountOf(session, matching[0]), input.data);
  return done === false ? reply(409, { code: "nothing_to_do" }) : reply(204);
}
