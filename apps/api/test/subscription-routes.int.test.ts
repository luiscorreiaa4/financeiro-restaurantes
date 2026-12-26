import { randomUUID } from "node:crypto";
import { PLAN_CATALOG, type PlanCatalog } from "@app/core";
import {
  internalAccountDetailSchema,
  internalAccountListSchema,
  invoicePageSchema,
  limitedSubscriptionViewSchema,
  quoteResponseSchema,
  subscriptionErrorSchema,
  subscriptionResultSchema,
  subscriptionViewSchema,
} from "@app/core/contracts";
import {
  createAuthStore,
  createDatabase,
  createPanelAccessStore,
  createTenantLimitsStore,
  createWhatsappQueryStore,
  uuidv7,
} from "@app/db";
import { hashPassword } from "better-auth/crypto";
import type { LightMyRequestResponse } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app";
import { createSystemClock } from "../src/infra/clock";
import { createLogger } from "../src/infra/logger";
import { createCheckEntry, createCheckSession } from "../src/modules/auth/check-session";
import { createQueriesQuotaFor } from "../src/modules/internal/effective-limits-for";
import { createBillingService } from "../src/modules/subscription/reconcile";
import {
  type AuthHarness,
  ORIGIN,
  SECOND,
  START,
  seedTrial,
  startAuthHarness,
} from "./support/auth-harness";
import { cookieJar, totp } from "./support/second-factor";

const DAY = 86_400_000;
const terms = {
  ...PLAN_CATALOG.plans.essential,
  maxUsers: 5,
  maxUnits: 5,
  rank: 1,
  prices: { monthly: { firstUnitCents: 10000, additionalUnitCents: 8000 } },
};
const catalog: PlanCatalog = {
  ...PLAN_CATALOG,
  version: "sim-v1",
  plans: {
    ...PLAN_CATALOG.plans,
    essential: terms,
    professional: { ...terms, rank: 2, queriesPerMonth: 1000 },
    founder: { ...terms, prices: { monthly: { firstUnitCents: 5000, additionalUnitCents: 4000 } } },
  },
};

let h: AuthHarness;
let app: ReturnType<typeof buildApp>;
let incomplete: ReturnType<typeof buildApp>;
/** Avisos ao worker, com a prova de que o comando já estava gravado (fora da transação). */
const woken: { tenantId: string; commandId: string; stored: boolean }[] = [];
const commandStored = async (id: string) =>
  (await q("select 1 from subscription_commands where id=$1", id)).rows.length === 1;

beforeAll(async () => {
  h = await startAuthHarness(catalog);
  const clock = createSystemClock();
  const appDb = createDatabase(h.appPool);
  const authDb = createDatabase(h.authPool);
  const store = createAuthStore(authDb, clock);
  const panel = {
    checkSession: createCheckSession({ gateway: h.gateway, access: store, clock }),
    checkEntry: createCheckEntry({ gateway: h.gateway, access: store, clock }),
    access: createPanelAccessStore(authDb, appDb),
    appDb,
    secure: true,
  };
  const build = (planCatalog: PlanCatalog) =>
    buildApp(
      { LOG_LEVEL: "silent", APP_URL: ORIGIN },
      {
        subscription: {
          ...panel,
          clock,
          planCatalog,
          registerCommandIn: createBillingService({
            appDb,
            clock,
            catalog: planCatalog,
            logger: createLogger("silent"),
            gateway: {
              submit: async () => {
                throw new Error("fora da rota");
              },
              reconcile: async () => [],
            },
            notify: async () => undefined,
          }).registerCommandIn,
          wakeBilling: async (tenantId, commandId) => {
            woken.push({ tenantId, commandId, stored: await commandStored(commandId) });
          },
          queries: createWhatsappQueryStore(appDb),
          quotaFor: createQueriesQuotaFor(createTenantLimitsStore(appDb)),
          newId: uuidv7,
        },
      },
    );
  app = build(catalog);
  incomplete = build(PLAN_CATALOG);
});

afterAll(async () => {
  await app?.close();
  await incomplete?.close();
  await h?.stop();
});

beforeEach(async () => {
  woken.length = 0;
  await h.reset();
});

const q = (sql: string, ...args: unknown[]) => h.db.admin.query(sql, args);

interface Who {
  userId: string;
  tenantId: string;
  cookie: string;
}

async function owner(): Promise<Who> {
  const user = await h.createUser();
  const {
    rows: [row],
  } = await q("select tenant_id from memberships where user_id=$1", user.userId);
  return {
    userId: user.userId,
    tenantId: row.tenant_id,
    cookie: await h.loginWithCode(user.email),
  };
}

async function join(who: { userId: string }, tenantId: string, role: string) {
  await q(
    "insert into memberships(id,tenant_id,user_id,role,all_units) values ($1,$2,$3,$4,true)",
    uuidv7(),
    tenantId,
    who.userId,
    role,
  );
}

async function company(name = "Outra") {
  const tenantId = uuidv7();
  await q("insert into tenants(id,name) values ($1,$2)", tenantId, name);
  await seedTrial(h.db, tenantId);
  await q("insert into units(id,tenant_id,name) values ($1,$2,'Centro')", uuidv7(), tenantId);
  return tenantId;
}

type Method = "GET" | "POST" | "PATCH";
function call(
  method: Method,
  url: string,
  who: Who | null,
  options: { body?: unknown; context?: string; origin?: string | null; target?: typeof app } = {},
) {
  const origin = options.origin === undefined ? ORIGIN : options.origin;
  return (options.target ?? app).inject({
    method,
    url,
    headers: {
      ...(origin ? { origin } : {}),
      ...(who ? { cookie: who.cookie, "x-context": options.context ?? `${who.tenantId}.all` } : {}),
      ...(options.body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(options.body === undefined ? {} : { payload: JSON.stringify(options.body) }),
  });
}

const get = (who: Who) => call("GET", "/api/subscription", who);
const patch = (who: Who, body: unknown) => call("PATCH", "/api/subscription", who, { body });
const invoices = (who: Who, query = "") => call("GET", `/api/subscription/invoices${query}`, who);
const quote = (who: Who, body: unknown) => call("POST", "/api/subscription/quote", who, { body });

async function view(who: Who) {
  const response = await get(who);
  expect(response.statusCode, response.body).toBe(200);
  return subscriptionViewSchema.parse(response.json());
}

async function fullView(who: Who) {
  const body = await view(who);
  if (body.mode !== "full") throw new Error("esperava a visão completa");
  return body;
}

function failure(response: LightMyRequestResponse, status: number, code: string) {
  expect(response.statusCode, response.body).toBe(status);
  const body = subscriptionErrorSchema.parse(response.json());
  expect(body.code).toBe(code);
  return body;
}

async function result(response: LightMyRequestResponse, status: number) {
  expect(response.statusCode, response.body).toBe(status);
  return subscriptionResultSchema.parse(response.json());
}

async function quoteFor(who: Who, plan = "essential", contractedUnits = 1) {
  const { version } = await view(who);
  const response = await quote(who, {
    plan,
    billingCycle: "monthly",
    contractedUnits,
    expectedVersion: version,
  });
  expect(response.statusCode, response.body).toBe(200);
  return quoteResponseSchema.parse(response.json());
}

const changeBody = (quoted: { quoteId: string; version: number }, key = randomUUID()) => ({
  action: "changePlan",
  expectedVersion: quoted.version,
  clientRequestId: key,
  quoteId: quoted.quoteId,
});

const cancelBody = (version: number, key = randomUUID()) => ({
  action: "cancel",
  expectedVersion: version,
  clientRequestId: key,
  reason: "price",
  reasonText: "",
});

async function counts(tenantId: string) {
  const {
    rows: [row],
  } = await q(
    `select (select count(*)::int from subscription_commands where tenant_id=$1) as commands,
      (select count(*)::int from subscription_effects where tenant_id=$1 and action='billing_submit') as submits`,
    tenantId,
  );
  return row as { commands: number; submits: number };
}

/** Contrato mensal de uma unidade, gravado como o adaptador confirmaria. */
async function contract(tenantId: string, plan = "essential") {
  await q("update tenants set plan=$2 where id=$1", tenantId, plan);
  await q(
    `update subscriptions set billing_kind='contract', billing_cycle='monthly', contracted_units=1,
     subscription_ref=$2, next_billing_on='2026-12-09' where tenant_id=$1`,
    tenantId,
    `sim-${tenantId}`,
  );
}

async function invoice(tenantId: string, issuedOn: string, dueOn: string, status = "open") {
  const id = uuidv7();
  await q(
    `insert into subscription_invoices(id,tenant_id,invoice_ref,issued_on,due_on,amount_cents,plan,billing_cycle,status,paid_at)
     values ($1,$2,$3,$4,$5,10000,'essential','monthly',$6,$7)`,
    id,
    tenantId,
    `inv-${id}`,
    issuedOn,
    dueOn,
    status,
    status === "paid" ? START : null,
  );
  return id;
}

/** Cancelamento feito `days` dias civis antes de hoje. */
async function canceledSince(who: Who, days: number) {
  const id = uuidv7();
  await q(
    `update subscriptions set cancellation_id=$2, canceled_at=$3, canceled_by=$4,
     cancellation_reason='price' where tenant_id=$1`,
    who.tenantId,
    id,
    new Date(START.getTime() - days * DAY),
    who.userId,
  );
  await q("update tenants set status='canceled' where id=$1", who.tenantId);
  return id;
}

async function waitForLock(queryLike: string) {
  for (let i = 0; i < 200; i += 1) {
    const {
      rows: [row],
    } = await q(
      `select count(*)::int as n from pg_stat_activity where wait_event_type='Lock' and query ilike $1`,
      queryLike,
    );
    if (row.n > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("ninguém ficou esperando a trava");
}

describe("GET /api/subscription", () => {
  it("serve ao dono o teste vigente, com uso, limites e catálogo, no formato da C1", async () => {
    const who = await owner();
    const body = await fullView(who);
    expect(body).toMatchObject({
      mode: "full",
      version: 1,
      catalogVersion: "sim-v1",
      accountStatus: "active",
      plan: "trial",
      billingCycle: null,
      contractedUnits: null,
      paymentStatus: null,
      nextBillingOn: null,
      paymentMethodLabel: null,
      usage: { activeUnits: 1, countedUsers: 1, queriesThisMonth: 0 },
      limits: { maxUnits: null, maxUsers: null, queriesPerMonth: 300 },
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
    });
    expect(body.trialEndsAt).not.toBeNull();
    // Fundador sem elegibilidade não é oferecido.
    expect(body.catalog.map((p) => p.plan)).toEqual(["essential", "professional"]);
  });

  it("catálogo incompleto (P03) não oferece nada nem cota", async () => {
    const who = await owner();
    const response = await call("GET", "/api/subscription", who, { target: incomplete });
    const body = subscriptionViewSchema.parse(response.json());
    expect(body).toMatchObject({ mode: "full", catalog: [], actions: { canQuote: false } });
    const quoted = await call("POST", "/api/subscription/quote", who, {
      target: incomplete,
      body: { plan: "essential", billingCycle: "monthly", contractedUnits: 1, expectedVersion: 1 },
    });
    failure(quoted, 503, "catalog_incomplete");
  });

  it("401 sem sessão, 409 com contexto divergente e 403 de origem nas escritas", async () => {
    const who = await owner();
    expect((await call("GET", "/api/subscription", null)).statusCode).toBe(401);
    expect((await call("PATCH", "/api/subscription", null, { body: {} })).statusCode).toBe(401);
    const other = await company();
    failure(
      await call("GET", "/api/subscription", who, { context: `${other}.all` }),
      409,
      "context_changed",
    );
    for (const [method, url] of [
      ["PATCH", "/api/subscription"],
      ["POST", "/api/subscription/quote"],
    ] as const) {
      const response = await call(method, url, who, { body: {}, origin: "https://evil.test" });
      failure(response, 403, "origin_forbidden");
    }
    failure(await patch(who, { action: "cancel" }), 400, "invalid_request");
    failure(await quote(who, { plan: "essential", totalCents: 1 }), 400, "invalid_request");
  });

  it("dono de A que é gerente de B não vê preço, fatura nem cotação de B", async () => {
    const who = await owner();
    const other = await company();
    await join(who, other, "manager");
    await contract(other);
    await invoice(other, "2026-11-01", "2026-11-08");
    await q(
      "update memberships set preferred_at=$2 where user_id=$1 and tenant_id=$3",
      who.userId,
      START,
      other,
    );
    const inB = { ...who, tenantId: other };
    const cookie = `${who.cookie}; __Secure-fr_ctx=${other}.all`;
    const asManager = { ...inB, cookie };
    const attempts = [
      await get(asManager),
      await invoices(asManager),
      await quote(asManager, {
        plan: "essential",
        billingCycle: "monthly",
        contractedUnits: 1,
        expectedVersion: 1,
      }),
      await patch(asManager, cancelBody(1)),
    ];
    for (const response of attempts) {
      failure(response, 403, "forbidden");
      expect(response.body).not.toMatch(/Cents|catalog|10000/);
    }
    expect(await counts(other)).toEqual({ commands: 0, submits: 0 });
    const asOwner = { ...who, cookie: `${who.cookie}; __Secure-fr_ctx=${who.tenantId}.all` };
    expect((await get(asOwner)).statusCode).toBe(200);
  });

  it("reautoriza dentro da transação: papel rebaixado durante a espera não recebe dados", async () => {
    const who = await owner();
    const admin = await h.db.admin.connect();
    try {
      await admin.query("begin");
      await admin.query("select 1 from subscriptions where tenant_id=$1 for update", [
        who.tenantId,
      ]);
      const pending = get(who).then((r) => r);
      await waitForLock("%subscriptions%for update%");
      await admin.query("update memberships set role='manager' where user_id=$1", [who.userId]);
      await admin.query("commit");
      failure(await pending, 403, "forbidden");
    } finally {
      admin.release();
    }
  });
});

describe("GET /api/subscription/invoices", () => {
  it("pagina por data e ID, omite void, projeta a situação e isola a empresa", async () => {
    const who = await owner();
    await contract(who.tenantId);
    const paid = await invoice(who.tenantId, "2026-08-01", "2026-08-08", "paid");
    const overdue = await invoice(who.tenantId, "2026-09-01", "2026-11-01");
    const grace = await invoice(who.tenantId, "2026-10-01", "2026-11-02");
    const notDue = await invoice(who.tenantId, "2026-11-01", "2026-11-20");
    await invoice(who.tenantId, "2026-11-05", "2026-11-20", "void");
    const other = await company();
    await contract(other);
    const foreign = await invoice(other, "2026-11-01", "2026-11-08");

    const first = invoicePageSchema.parse((await invoices(who, "?limit=3")).json());
    expect(first.items.map((i) => [i.id, i.paymentStatus])).toEqual([
      [notDue, "up_to_date"],
      [grace, "pending"],
      [overdue, "overdue"],
    ]);
    const second = invoicePageSchema.parse(
      (await invoices(who, `?limit=3&cursor=${first.nextCursor}`)).json(),
    );
    expect(second.items.map((i) => [i.id, i.paymentStatus])).toEqual([[paid, "up_to_date"]]);
    expect(second.nextCursor).toBeNull();
    expect(JSON.stringify([first, second])).not.toContain(foreign);
    failure(await invoices(who, "?cursor=lixo"), 400, "invalid_request");
    failure(await invoices(who, "?limit=101"), 400, "invalid_request");
  });

  it("fatura aberta segue a carência: em dia até o vencimento, atrasada de D+8", async () => {
    const who = await owner();
    await contract(who.tenantId);
    // Hoje é 09/11/2026 em São Paulo.
    const cases = [
      ["2026-11-10", "up_to_date"],
      ["2026-11-09", "up_to_date"],
      ["2026-11-08", "pending"],
      ["2026-11-02", "pending"],
      ["2026-11-01", "overdue"],
    ] as const;
    for (const [index, [dueOn, expected]] of cases.entries()) {
      await q("delete from subscription_invoices where tenant_id=$1", who.tenantId);
      await invoice(who.tenantId, `2026-10-0${index + 1}`, dueOn);
      const [item] = invoicePageSchema.parse((await invoices(who)).json()).items;
      expect(item?.paymentStatus, dueOn).toBe(expected);
      expect((await fullView(who)).paymentStatus, dueOn).toBe(expected);
    }
  });

  it("histórico vazio é válido", async () => {
    const who = await owner();
    expect((await invoices(who)).json()).toEqual({ items: [], nextCursor: null });
  });
});

describe("cotação e troca de plano", () => {
  it("cota em centavos no servidor e registra um comando com uma cobrança", async () => {
    const who = await owner();
    const quoted = await quoteFor(who, "essential", 3);
    expect(quoted).toMatchObject({
      totalCents: 26000,
      discountCents: 4000,
      direction: "initial",
      effectiveOn: "2026-11-09",
      excessUnits: 0,
      excessUsers: 0,
      catalogVersion: "sim-v1",
      expiresAt: new Date(START.getTime() + 15 * 60_000).toISOString(),
    });
    expect(await counts(who.tenantId)).toEqual({ commands: 0, submits: 0 });

    const body = changeBody(quoted);
    const first = await result(await patch(who, body), 202);
    // O worker é avisado já com o comando gravado, sem esperar a varredura da meia-noite.
    const wake = { tenantId: who.tenantId, commandId: first.commandId, stored: true };
    expect(woken).toEqual([wake]);
    expect(first).toMatchObject({ status: "pending", nextAction: null });
    expect(first.subscription).toMatchObject({
      mode: "full",
      version: 2,
      plan: "trial",
      actions: { canChangePlan: false },
    });

    // Replay depois de nova versão, com outro corpo válido e até outra ação.
    for (const again of [
      body,
      { ...body, quoteId: uuidv7(), expectedVersion: 99 },
      cancelBody(2, body.clientRequestId),
    ]) {
      const replay = await result(await patch(who, again), 200);
      expect(replay.commandId).toBe(first.commandId);
    }
    expect(await counts(who.tenantId)).toEqual({ commands: 1, submits: 1 });

    // Outra chave não duplica a cobrança enquanto há uma troca pendente.
    const next = await quoteFor(who);
    failure(await patch(who, changeBody(next)), 409, "command_pending");
    expect(await counts(who.tenantId)).toEqual({ commands: 1, submits: 1 });
    // O reenvio pendente avisa de novo (o primeiro aviso pode ter falhado); a recusa, não.
    expect(woken).toEqual([wake, wake, wake, wake]);
    await q("update subscription_commands set status='applied' where id=$1", first.commandId);
    await result(await patch(who, body), 200);
    expect(woken).toHaveLength(4);
  });

  it("a mesma chave de outro autor ou de outra empresa não alcança o comando", async () => {
    const who = await owner();
    const body = changeBody(await quoteFor(who));
    const first = await result(await patch(who, body), 202);

    const second = await owner();
    await join(second, who.tenantId, "owner");
    const coOwner = {
      ...second,
      tenantId: who.tenantId,
      cookie: `${second.cookie}; __Secure-fr_ctx=${who.tenantId}.all`,
    };
    const sameTenant = await patch(coOwner, body);
    failure(sameTenant, 409, "subscription_stale");
    expect(sameTenant.body).not.toContain(first.commandId);
    failure(await patch(coOwner, { ...body, expectedVersion: 2 }), 409, "command_pending");
    // Sem a troca pendente, a cotação de outro dono continua inalcançável.
    await q("update subscription_commands set status='applied' where id=$1", first.commandId);
    failure(await patch(coOwner, { ...body, expectedVersion: 2 }), 404, "not_found");

    const stranger = await owner();
    const foreign = await patch(stranger, body);
    failure(foreign, 404, "not_found");
    expect(foreign.body).not.toContain(first.commandId);
    expect(await counts(stranger.tenantId)).toEqual({ commands: 0, submits: 0 });
  });

  it("CA04: 422 só com contagens, sem nomes, inclusive quando a capacidade muda depois", async () => {
    const who = await owner();
    const quoted = await quoteFor(who);
    for (const name of ["Filial Sigilosa", "Outra Sigilosa"])
      await q(
        "insert into units(id,tenant_id,name) values ($1,$2,$3)",
        uuidv7(),
        who.tenantId,
        name,
      );
    const response = await patch(who, changeBody(quoted));
    expect(failure(response, 422, "plan_limits_exceeded")).toEqual({
      code: "plan_limits_exceeded",
      excessUnits: 2,
      excessUsers: 0,
    });
    expect(response.body).not.toContain("Sigilosa");
    expect(await counts(who.tenantId)).toEqual({ commands: 0, submits: 0 });
    expect(await quoteFor(who)).toMatchObject({ excessUnits: 2 });
  });

  it("recusa cotação vencida, adulterada, de catálogo antigo, inexistente ou com versão velha", async () => {
    const who = await owner();
    const quoted = await quoteFor(who);
    const forge = async (change: Record<string, unknown>) => {
      const row = {
        total: 10000,
        catalog: "sim-v1",
        expires: new Date(START.getTime() + 60_000),
        effective: "2026-11-09",
        ...change,
      };
      const id = uuidv7();
      await q(
        `insert into subscription_quotes(id,tenant_id,user_id,version,catalog_version,plan,billing_cycle,contracted_units,total_cents,discount_cents,effective_on,expires_at)
         values ($1,$2,$3,1,$4,'essential','monthly',1,$5,0,$6,$7)`,
        id,
        who.tenantId,
        who.userId,
        row.catalog,
        row.total,
        row.effective,
        row.expires,
      );
      return { quoteId: id, version: 1 };
    };
    for (const change of [
      { total: 1 },
      { catalog: "sim-v0" },
      { expires: START },
      { effective: "2026-12-01" },
    ]) {
      failure(await patch(who, changeBody(await forge(change))), 409, "quote_expired");
    }
    failure(await patch(who, changeBody({ quoteId: uuidv7(), version: 1 })), 404, "not_found");
    failure(await patch(who, changeBody({ ...quoted, version: 2 })), 409, "subscription_stale");
    failure(
      await quote(who, {
        plan: "essential",
        billingCycle: "monthly",
        contractedUnits: 1,
        expectedVersion: 2,
      }),
      409,
      "subscription_stale",
    );
    failure(
      await quote(who, {
        plan: "founder",
        billingCycle: "monthly",
        contractedUnits: 1,
        expectedVersion: 1,
      }),
      422,
      "founder_ineligible",
    );
    failure(
      await quote(who, {
        plan: "essential",
        billingCycle: "annual",
        contractedUnits: 1,
        expectedVersion: 1,
      }),
      503,
      "catalog_incomplete",
    );
    failure(
      await quote(who, {
        plan: "essential",
        billingCycle: "monthly",
        contractedUnits: 6,
        expectedVersion: 1,
      }),
      422,
      "invalid_selection",
    );
    expect(await counts(who.tenantId)).toEqual({ commands: 0, submits: 0 });
  });

  it("redução confirmada aparece como mudança programada", async () => {
    const who = await owner();
    await contract(who.tenantId, "professional");
    const quoted = await quoteFor(who);
    expect(quoted).toMatchObject({ direction: "downgrade", effectiveOn: "2026-12-09" });
    const applied = await result(await patch(who, changeBody(quoted)), 202);
    await q(
      `update subscriptions set scheduled_change=$2 where tenant_id=$1`,
      who.tenantId,
      JSON.stringify({
        commandId: applied.commandId,
        effectiveOn: "2026-12-09",
        nextBillingOn: "2027-01-09",
      }),
    );
    await q("update subscription_commands set status='applied' where id=$1", applied.commandId);
    expect(await fullView(who)).toMatchObject({
      plan: "professional",
      billingCycle: "monthly",
      contractedUnits: 1,
      nextBillingOn: "2026-12-09",
      paymentStatus: "up_to_date",
      limits: { maxUnits: 1, maxUsers: 5, queriesPerMonth: 1000 },
      scheduledChange: {
        commandId: applied.commandId,
        plan: "essential",
        billingCycle: "monthly",
        contractedUnits: 1,
        effectiveOn: "2026-12-09",
      },
      actions: { canChangePlan: false },
    });
  });
});

describe("regularizar, cancelar e reverter", () => {
  it("regulariza em somente leitura, sem exigir conta gravável", async () => {
    const who = await owner();
    await contract(who.tenantId);
    const due = await invoice(who.tenantId, "2026-10-01", "2026-10-08");
    const paid = await invoice(who.tenantId, "2026-09-01", "2026-09-08", "paid");
    const before = await fullView(who);
    expect(before).toMatchObject({
      accountStatus: "read_only",
      restrictionReason: "overdue",
      paymentStatus: "overdue",
      actions: { canRegularize: true },
    });
    const other = await company();
    await contract(other);
    const foreign = await invoice(other, "2026-10-01", "2026-10-08");
    const body = (invoiceId: string) => ({
      action: "regularize",
      expectedVersion: before.version,
      clientRequestId: randomUUID(),
      invoiceId,
    });
    failure(await patch(who, body(foreign)), 404, "not_found");
    failure(await patch(who, body(paid)), 409, "subscription_stale");
    const sent = body(due);
    const first = await result(await patch(who, sent), 202);
    expect(first.subscription).toMatchObject({ actions: { canRegularize: false } });
    // O adaptador grava a instrução opaca depois. O replay a devolve, sem cartão.
    const next = `sim-${first.commandId}`;
    await q("update subscription_commands set next_action=$2 where id=$1", first.commandId, next);
    expect((await result(await patch(who, sent), 200)).nextAction).toBe(next);
    expect(await counts(who.tenantId)).toEqual({ commands: 1, submits: 1 });
  });

  it("cancela com teste vencido, grava texto vazio como nulo e reverte a geração certa", async () => {
    const who = await owner();
    await q("update tenants set trial_ends_at=$2 where id=$1", who.tenantId, START);
    await q(
      "update tenants set trial_started_at=$2 where id=$1",
      who.tenantId,
      new Date(START.getTime() - 14 * DAY),
    );
    const before = await fullView(who);
    expect(before).toMatchObject({
      accountStatus: "read_only",
      restrictionReason: "trial_expired",
    });
    const sent = cancelBody(before.version);
    const canceled = await result(await patch(who, sent), 202);
    const after = canceled.subscription;
    if (after.mode !== "full") throw new Error("esperava a visão completa");
    expect(after).toMatchObject({
      accountStatus: "canceled",
      restrictionReason: null,
      paymentStatus: null,
      dataAvailableUntil: "2027-02-07",
      cancellation: {
        requestedBy: { id: who.userId, name: "Pessoa" },
        reason: "price",
        reasonText: null,
      },
      actions: { canReverse: true, canCancel: false, canQuote: false },
    });
    const {
      rows: [row],
    } = await q("select cancellation_text from subscriptions where tenant_id=$1", who.tenantId);
    expect(row.cancellation_text).toBeNull();

    failure(await patch(who, cancelBody(after.version)), 403, "account_canceled");
    const reverse = (cancellationId: string) => ({
      action: "reverse",
      expectedVersion: after.version,
      clientRequestId: randomUUID(),
      cancellationId,
    });
    failure(await patch(who, reverse(uuidv7())), 409, "subscription_stale");
    const reversal = await result(await patch(who, reverse(after.cancellation?.id ?? "")), 202);
    expect(reversal.subscription).toMatchObject({ actions: { canReverse: false } });
    expect(await counts(who.tenantId)).toEqual({ commands: 2, submits: 2 });
  });

  it("replay de comando que falhou no banco é recusa definitiva, sem novo efeito", async () => {
    const who = await owner();
    const sent = changeBody(await quoteFor(who));
    const first = await result(await patch(who, sent), 202);
    await q("update subscription_commands set status='failed' where id=$1", first.commandId);
    const replay = await patch(who, sent);
    failure(replay, 409, "subscription_stale");
    expect(replay.body).not.toContain(first.commandId);
    expect(await counts(who.tenantId)).toEqual({ commands: 1, submits: 1 });
  });

  it("dois envios simultâneos geram um comando e uma cobrança", async () => {
    const who = await owner();
    const sent = changeBody(await quoteFor(who));
    const [a, b] = await Promise.all([patch(who, sent), patch(who, sent)]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 202]);
    expect(a.json().commandId).toBe(b.json().commandId);
    expect(await counts(who.tenantId)).toEqual({ commands: 1, submits: 1 });
  });

  it("colisão real da chave (23505) vira replay fora da transação desfeita", async () => {
    const who = await owner();
    const quoted = await quoteFor(who);
    const sent = changeBody(quoted);
    const winner = uuidv7();
    const admin = await h.db.admin.connect();
    try {
      // Sem os gatilhos de FK o vencedor não trava a assinatura: o outro só o
      // encontra no índice único.
      await admin.query("begin");
      await admin.query("set local session_replication_role = replica");
      await admin.query(
        `insert into subscription_commands(id,tenant_id,user_id,client_request_id,action,expected_version,quote_id)
         values ($1,$2,$3,$4,'changePlan',1,$5)`,
        [winner, who.tenantId, who.userId, sent.clientRequestId, quoted.quoteId],
      );
      const pending = patch(who, sent).then((r) => r);
      await waitForLock('%insert into "subscription_commands"%');
      await admin.query("commit");
      const replay = await result(await pending, 200);
      expect(replay.commandId).toBe(winner);
    } finally {
      admin.release();
    }
    expect(await counts(who.tenantId)).toEqual({ commands: 1, submits: 0 });
  });
});

describe("acesso limitado depois de D90", () => {
  it("D90 ainda é a visão completa; D91 não mostra plano, preço, fatura nem uso", async () => {
    const who = await owner();
    await canceledSince(who, 90);
    expect((await fullView(who)).actions.canReverse).toBe(true);
    expect((await invoices(who)).statusCode).toBe(200);

    const cancellationId = await canceledSince(who, 91);
    const response = await get(who);
    const limited = limitedSubscriptionViewSchema.parse(response.json());
    expect(limited).toEqual({
      mode: "limited",
      accountStatus: "canceled",
      version: 1,
      cancellationId,
      deliveryUntil: null,
      deliveryPackageId: null,
      actions: { canAccessDelivery: false, canReverse: true },
    });
    for (const blocked of [
      await invoices(who),
      await quote(who, {
        plan: "essential",
        billingCycle: "monthly",
        contractedUnits: 1,
        expectedVersion: 1,
      }),
    ]) {
      failure(blocked, 403, "forbidden");
    }
    failure(await patch(who, cancelBody(1)), 403, "account_canceled");
    failure(
      await patch(who, {
        action: "regularize",
        expectedVersion: 1,
        clientRequestId: randomUUID(),
        invoiceId: uuidv7(),
      }),
      403,
      "account_canceled",
    );
  });

  it("mostra só o pacote da geração e do destinatário, e reverte sem instrução de cobrança", async () => {
    const who = await owner();
    const cancellationId = await canceledSince(who, 91);
    const pack = async (generation: string, until: Date | null) => {
      const id = uuidv7();
      await q(
        `insert into subscription_packages(id,tenant_id,user_id,generation,status,selection,notified_at,delivery_until)
         values ($1,$2,$3,$4,'ready','{}',$5,$5)`,
        id,
        who.tenantId,
        who.userId,
        generation,
        until,
      );
      return id;
    };
    await pack(uuidv7(), new Date(START.getTime() + DAY));
    const current = await pack(cancellationId, new Date(START.getTime() + DAY));
    expect(await view(who)).toMatchObject({
      mode: "limited",
      deliveryPackageId: current,
      deliveryUntil: new Date(START.getTime() + DAY).toISOString(),
      actions: { canAccessDelivery: true, canReverse: true },
    });
    const sent = {
      action: "reverse",
      expectedVersion: 1,
      clientRequestId: randomUUID(),
      cancellationId,
    };
    const first = await result(await patch(who, sent), 202);
    expect(first.subscription).toMatchObject({
      mode: "limited",
      actions: { canReverse: false },
    });
    await q(
      "update subscription_commands set next_action=$2 where id=$1",
      first.commandId,
      `sim-${first.commandId}`,
    );
    const replay = await patch(who, sent);
    expect((await result(replay, 200)).nextAction).toBeNull();
    expect(replay.body).not.toMatch(/catalog|Cents|plan"/);
  });

  it("D91 na casca: /api/me só oferece assinatura e suporte, e a geral continua completa", async () => {
    const who = await owner();
    const me = async () => (await h.me(who.cookie)).json().context.allowedActions as string[];
    expect(await me()).toContain("export:data");
    await canceledSince(who, 90);
    expect(await me()).toContain("export:data");
    await canceledSince(who, 91);
    expect(await me()).toEqual(["panel:access", "subscription:manage", "support:grant"]);
  });

  it("conta encerrada não serve a assinatura", async () => {
    const who = await owner();
    await q("update tenants set status='closed' where id=$1", who.tenantId);
    expect((await get(who)).statusCode).toBe(401);
  });

  it("pós-D90 com pacote falho ou em geração não anuncia canAccessDelivery", async () => {
    const who = await owner();
    const cancellationId = await canceledSince(who, 91);
    const insertPackage = async (status: "queued" | "generating" | "failed") => {
      const id = uuidv7();
      await q("delete from subscription_packages where tenant_id=$1", who.tenantId);
      await q(
        `insert into subscription_packages(id,tenant_id,user_id,generation,status,selection,delivery_until)
         values ($1,$2,$3,$4,$5,'{}',null)`,
        id,
        who.tenantId,
        who.userId,
        cancellationId,
        status,
      );
      return id;
    };
    for (const status of ["queued", "generating", "failed"] as const) {
      const packageId = await insertPackage(status);
      const body = limitedSubscriptionViewSchema.parse((await get(who)).json());
      expect(body, status).toMatchObject({
        mode: "limited",
        deliveryPackageId: packageId,
        deliveryUntil: null,
        actions: { canAccessDelivery: false, canReverse: true },
      });
    }
  });

  it("cancelamento cujo solicitante tem display_name ou nome em branco ainda serve a visão C1", async () => {
    const who = await owner();
    await canceledSince(who, 5);
    await q(
      "update memberships set display_name='   ' where tenant_id=$1 and user_id=$2",
      who.tenantId,
      who.userId,
    );
    const withBlank = await fullView(who);
    expect(withBlank.cancellation?.requestedBy.name).toBe("Pessoa");

    await q("update users set name='' where id=$1", who.userId);
    const withEmptyUser = await fullView(who);
    expect(withEmptyUser.cancellation?.requestedBy.name.trim().length).toBeGreaterThan(0);
  });

  it("PATCH com ação proibida no estado atual recusa com 403 mesmo com expectedVersion desatualizado", async () => {
    const who = await owner();
    // Em conta ativa, reverse é proibido (403 forbidden) mesmo se expectedVersion estiver velho.
    failure(
      await patch(who, {
        action: "reverse",
        expectedVersion: 99,
        clientRequestId: randomUUID(),
        cancellationId: uuidv7(),
      }),
      403,
      "forbidden",
    );

    // Em D91, changePlan e cancel são proibidos (403 account_canceled) mesmo com versão velha.
    await canceledSince(who, 91);
    failure(
      await patch(who, {
        action: "changePlan",
        expectedVersion: 99,
        clientRequestId: randomUUID(),
        quoteId: uuidv7(),
      }),
      403,
      "account_canceled",
    );
    failure(await patch(who, cancelBody(99)), 403, "account_canceled");
  });
});

describe("matriz de papéis, contexto, read_only, concorrência de capacidade e sigilo F10", () => {
  async function memberWith(
    tenantId: string,
    role: "manager" | "staff" | "accountant",
    options: { panelAccess?: boolean; permissions?: string[] } = {},
  ): Promise<Who> {
    const userId = uuidv7();
    const email = `${role}.${uuidv7().slice(-6)}@ex.com`;
    await q(
      "insert into users(id,name,email,email_verified) values ($1,'Membro',$2,true)",
      userId,
      email,
    );
    await q(
      `insert into memberships(id,tenant_id,user_id,role,panel_access,permissions,all_units,status)
       values ($1,$2,$3,$4,$5,$6::jsonb,true,'active')`,
      uuidv7(),
      tenantId,
      userId,
      role,
      options.panelAccess ?? true,
      JSON.stringify(options.permissions ?? []),
    );
    return { userId, tenantId, cookie: await h.loginWithCode(email) };
  }

  it("recusa gerente (com e sem VER_FOLHA), lançador (com e sem painel), contador, sessão restrita e cookie inválido sem vazar valores", async () => {
    const dono = await owner();
    await contract(dono.tenantId);
    const invId = await invoice(dono.tenantId, "2026-10-01", "2026-10-08");
    const managerNoPayroll = await memberWith(dono.tenantId, "manager");
    const managerPayroll = await memberWith(dono.tenantId, "manager", {
      permissions: ["VER_FOLHA"],
    });
    const staffPanel = await memberWith(dono.tenantId, "staff", { panelAccess: true });
    const accountant = await memberWith(dono.tenantId, "accountant");

    for (const actor of [managerNoPayroll, managerPayroll, staffPanel, accountant]) {
      const responses = [
        await get(actor),
        await invoices(actor),
        await quote(actor, {
          plan: "essential",
          billingCycle: "monthly",
          contractedUnits: 1,
          expectedVersion: 1,
        }),
        await patch(actor, {
          action: "regularize",
          expectedVersion: 1,
          clientRequestId: randomUUID(),
          invoiceId: invId,
        }),
      ];
      for (const res of responses) {
        failure(res, 403, "forbidden");
        expect(res.body).not.toMatch(/Cents|catalog|10000|invoice|plan/i);
      }
    }

    // Lançador sem acesso ao painel (revogado após abrir sessão) recebe 401 nas 4 rotas.
    const staffNoPanel = await memberWith(dono.tenantId, "staff", { panelAccess: true });
    await q(
      "update memberships set panel_access=false where tenant_id=$1 and user_id=$2",
      dono.tenantId,
      staffNoPanel.userId,
    );
    for (const res of [
      await get(staffNoPanel),
      await invoices(staffNoPanel),
      await quote(staffNoPanel, {
        plan: "essential",
        billingCycle: "monthly",
        contractedUnits: 1,
        expectedVersion: 1,
      }),
      await patch(staffNoPanel, {
        action: "regularize",
        expectedVersion: 1,
        clientRequestId: randomUUID(),
        invoiceId: invId,
      }),
    ]) {
      expect(res.statusCode, res.body).toBe(401);
      expect(res.body).not.toMatch(/Cents|catalog|10000|invoice/i);
    }

    // Sessão restrita (owner_no_unit) recebe 401 nas rotas de sessão completa.
    const noUnitUser = await h.createUser({ withUnit: false });
    const noUnitCookie = await h.loginWithCode(noUnitUser.email);
    const {
      rows: [noUnitRow],
    } = await q("select tenant_id from memberships where user_id=$1", noUnitUser.userId);
    const restrictedWho: Who = {
      userId: noUnitUser.userId,
      tenantId: noUnitRow.tenant_id,
      cookie: noUnitCookie,
    };
    expect((await get(restrictedWho)).statusCode).toBe(401);
    expect((await invoices(restrictedWho)).statusCode).toBe(401);

    // Cookie de contexto inválido devolve 403 context_invalid.
    const invalidCookieWho: Who = {
      ...dono,
      cookie: `${dono.cookie}; __Secure-fr_ctx=${uuidv7()}.all`,
    };
    failure(await get(invalidCookieWho), 403, "context_invalid");
    expect(await counts(dono.tenantId)).toEqual({ commands: 0, submits: 0 });
  });

  it("read_only por teste vencido libera cotação e contratação sem exigir requireWritable", async () => {
    const who = await owner();
    await q("update tenants set trial_ends_at=$2 where id=$1", who.tenantId, START);
    await q(
      "update tenants set trial_started_at=$2 where id=$1",
      who.tenantId,
      new Date(START.getTime() - 14 * DAY),
    );
    const before = await fullView(who);
    expect(before).toMatchObject({
      accountStatus: "read_only",
      restrictionReason: "trial_expired",
      actions: { canQuote: true, canChangePlan: true },
    });

    const quoted = await quoteFor(who, "essential", 2);
    expect(quoted).toMatchObject({
      totalCents: 18000,
      discountCents: 2000,
      direction: "initial",
      excessUnits: 0,
      excessUsers: 0,
    });
    const res = await result(await patch(who, changeBody(quoted)), 202);
    expect(res.status).toBe("pending");
    expect(res.subscription).toMatchObject({
      mode: "full",
      version: 3,
      accountStatus: "read_only",
      restrictionReason: "trial_expired",
      paymentStatus: "pending",
      actions: { canChangePlan: false },
    });
    expect(await counts(who.tenantId)).toEqual({ commands: 1, submits: 1 });
  });

  it("CA04 com excesso de usuários e contexto de unidade única conta uso do tenant inteiro sem nomes", async () => {
    const who = await owner();
    const {
      rows: [firstUnit],
    } = await q("select id from units where tenant_id=$1", who.tenantId);
    const secondUnitId = uuidv7();
    await q(
      "insert into units(id,tenant_id,name) values ($1,$2,'Filial Secreta')",
      secondUnitId,
      who.tenantId,
    );
    // 1 dono + 5 ativos/convidados = 6 contados (teto 5 -> excessUsers = 1); contador e desativado não contam.
    for (let i = 0; i < 5; i += 1) {
      const uid = uuidv7();
      await q(
        "insert into users(id,name,email,email_verified) values ($1,$2,$3,true)",
        uid,
        `Colaborador Sigiloso ${i}`,
        `colab${i}.${uuidv7().slice(-6)}@ex.com`,
      );
      await q(
        `insert into memberships(id,tenant_id,user_id,role,all_units,status)
         values ($1,$2,$3,'staff',true,$4)`,
        uuidv7(),
        who.tenantId,
        uid,
        i === 0 ? "invited" : "active",
      );
    }
    for (const [role, status] of [
      ["accountant", "active"],
      ["manager", "deactivated"],
    ] as const) {
      const uid = uuidv7();
      await q(
        "insert into users(id,name,email,email_verified) values ($1,'NaoConta',$2,true)",
        uid,
        `naoconta.${uuidv7().slice(-6)}@ex.com`,
      );
      await q(
        `insert into memberships(id,tenant_id,user_id,role,all_units,status,deactivated_at)
         values ($1,$2,$3,$4,true,$5,$6)`,
        uuidv7(),
        who.tenantId,
        uid,
        role,
        status,
        status === "deactivated" ? START : null,
      );
    }

    const scopedWho: Who = {
      ...who,
      cookie: `${who.cookie}; __Secure-fr_ctx=${who.tenantId}.${firstUnit.id}`,
    };
    const scopedContext = `${who.tenantId}.${firstUnit.id}`;
    const viewRes = await call("GET", "/api/subscription", scopedWho, { context: scopedContext });
    expect(viewRes.statusCode, viewRes.body).toBe(200);
    const parsedView = subscriptionViewSchema.parse(viewRes.json());
    expect(parsedView).toMatchObject({
      mode: "full",
      usage: { activeUnits: 2, countedUsers: 6 },
    });

    const quoteRes = await call("POST", "/api/subscription/quote", scopedWho, {
      context: scopedContext,
      body: { plan: "essential", billingCycle: "monthly", contractedUnits: 1, expectedVersion: 1 },
    });
    expect(quoteRes.statusCode, quoteRes.body).toBe(200);
    const quoted = quoteResponseSchema.parse(quoteRes.json());
    expect(quoted).toMatchObject({ excessUnits: 1, excessUsers: 1 });

    const patchRes = await call("PATCH", "/api/subscription", scopedWho, {
      context: scopedContext,
      body: changeBody(quoted),
    });
    expect(failure(patchRes, 422, "plan_limits_exceeded")).toEqual({
      code: "plan_limits_exceeded",
      excessUnits: 1,
      excessUsers: 1,
    });
    expect(patchRes.body).not.toMatch(/Secreta|Sigiloso/);
    expect(await counts(who.tenantId)).toEqual({ commands: 0, submits: 0 });
  });

  it("corrida determinística de capacidade entre duas conexões revalida sob lockAccount", async () => {
    const who = await owner();
    const quoted = await quoteFor(who, "essential", 1);
    const admin = await h.db.admin.connect();
    try {
      await admin.query("begin");
      await admin.query("select 1 from subscriptions where tenant_id=$1 for update", [
        who.tenantId,
      ]);
      const pending = patch(who, changeBody(quoted)).then((r) => r);
      await waitForLock("%subscriptions%for update%");
      await admin.query(
        "insert into units(id,tenant_id,name) values ($1,$2,'Unidade Concorrente')",
        [uuidv7(), who.tenantId],
      );
      await admin.query("commit");
      const res = await pending;
      expect(failure(res, 422, "plan_limits_exceeded")).toEqual({
        code: "plan_limits_exceeded",
        excessUnits: 1,
        excessUsers: 0,
      });
      expect(res.body).not.toContain("Concorrente");
    } finally {
      admin.release();
    }
    expect(await counts(who.tenantId)).toEqual({ commands: 0, submits: 0 });
  });

  it("recusa payloads adulterados (.strict() C1): cartão, quitação, tenantId, campos misturados e UUID v7 na chave", async () => {
    const who = await owner();
    const quoted = await quoteFor(who);
    const badPayloads = [
      { ...changeBody(quoted), tenantId: who.tenantId },
      { ...changeBody(quoted), totalCents: 1 },
      { ...changeBody(quoted), discountCents: 9999 },
      { ...changeBody(quoted), invoiceId: uuidv7() },
      { ...changeBody(quoted), clientRequestId: uuidv7() },
      {
        action: "regularize",
        expectedVersion: 1,
        clientRequestId: randomUUID(),
        invoiceId: uuidv7(),
        cardNumber: "4111111111111111",
      },
      {
        action: "regularize",
        expectedVersion: 1,
        clientRequestId: randomUUID(),
        invoiceId: uuidv7(),
        paid: true,
      },
    ];
    for (const payload of badPayloads) {
      failure(await patch(who, payload), 400, "invalid_request");
    }
    for (const badQuote of [
      {
        plan: "essential",
        billingCycle: "monthly",
        contractedUnits: 1,
        expectedVersion: 1,
        tenantId: who.tenantId,
      },
      {
        plan: "essential",
        billingCycle: "monthly",
        contractedUnits: 1,
        expectedVersion: 1,
        discountCents: 500,
      },
    ]) {
      failure(await quote(who, badQuote), 400, "invalid_request");
    }
    expect(await counts(who.tenantId)).toEqual({ commands: 0, submits: 0 });
  });

  it("F10 (/api/internal/accounts) preserva apenas metadados permitidos, sem preços, faturas ou cartão", async () => {
    const who = await owner();
    await contract(who.tenantId);
    await q(
      "update subscriptions set payment_method_label='card' where tenant_id=$1",
      who.tenantId,
    );
    const invId = uuidv7();
    await q(
      `insert into subscription_invoices(id,tenant_id,invoice_ref,issued_on,due_on,amount_cents,plan,billing_cycle,status)
       values ($1,$2,$3,'2026-10-01','2026-10-08',26789,'essential','monthly','open')`,
      invId,
      who.tenantId,
      `inv-${invId}`,
    );

    const staffEmail = `equipe.${uuidv7().slice(-6)}@produto.test`;
    const staffPassword = "senhaForte1";
    const staffId = uuidv7();
    h.internalStaff.add(staffEmail);
    try {
      await q(
        "insert into users(id,name,email,email_verified) values ($1,'Equipe',$2,true)",
        staffId,
        staffEmail,
      );
      await q(
        `insert into accounts(id,account_id,provider_id,user_id,password)
         values ($1,$2::text,'credential',$2::uuid,$3)`,
        uuidv7(),
        staffId,
        await hashPassword(staffPassword),
      );
      const login = (email: string) =>
        h.post("/api/auth/sign-in/email", { email, password: staffPassword });
      const first = cookieJar(await login(staffEmail));
      const enabled = await h.post(
        "/api/auth/two-factor/enable",
        { password: staffPassword },
        first,
      );
      expect(enabled.statusCode, enabled.body).toBe(200);
      const uri = (enabled.json() as { totpURI: string }).totpURI;
      const verified1 = await h.post(
        "/api/auth/two-factor/verify-totp",
        { code: totp(uri) },
        first,
      );
      expect(verified1.statusCode, verified1.body).toBe(200);
      h.clock.advance(31 * SECOND);
      const challenge = cookieJar(await login(staffEmail));
      const verified2 = await h.post(
        "/api/auth/two-factor/verify-totp",
        { code: totp(uri) },
        challenge,
      );
      expect(verified2.statusCode, verified2.body).toBe(200);
      const staffCookie = h.sessionCookie(verified2);

      const detailRes = await h.app.inject({
        method: "GET",
        url: `/api/internal/accounts/${who.tenantId}`,
        headers: { cookie: staffCookie },
      });
      expect(detailRes.statusCode, detailRes.body).toBe(200);
      internalAccountDetailSchema.parse(detailRes.json());
      expect(detailRes.body).not.toMatch(
        /26789|amountCents|totalCents|paymentMethod|invoice|card/i,
      );

      const listRes = await h.app.inject({
        method: "GET",
        url: "/api/internal/accounts",
        headers: { cookie: staffCookie },
      });
      expect(listRes.statusCode, listRes.body).toBe(200);
      internalAccountListSchema.parse(listRes.json());
      expect(listRes.body).not.toMatch(/26789|amountCents|totalCents|paymentMethod|invoice|card/i);
    } finally {
      h.internalStaff.delete(staffEmail);
    }
  });
});
