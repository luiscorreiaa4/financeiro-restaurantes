import { randomUUID } from "node:crypto";
import { type ClientRequest, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { PLAN_CATALOG, type PlanCatalog } from "@app/core";
import {
  fullExportCreateResponseSchema,
  fullExportLinkResponseSchema,
  fullExportPackageSchema,
  invoicePageSchema,
  ownedSubscriptionListSchema,
  quoteResponseSchema,
  subscriptionErrorSchema,
  subscriptionResultSchema,
  subscriptionViewSchema,
} from "@app/core/contracts";
import { createDatabase, uuidv7 } from "@app/db";
import { hashPassword } from "better-auth/crypto";
import type { LightMyRequestResponse } from "fastify";
import { strFromU8, unzipSync } from "fflate";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createLogger } from "../src/infra/logger";
import { createCloseAccount } from "../src/modules/subscription/close-account";
import { SUBSCRIPTION_EXPORT_QUEUE } from "../src/modules/subscription/queues";
import {
  type AuthHarness,
  HOUR,
  MINUTE,
  ORIGIN,
  SECOND,
  START,
  seedTrial,
  startAuthHarness,
} from "./support/auth-harness";

const DAY = 24 * HOUR;
const PASSWORD = "senhaForte1";
const CTX = "__Secure-fr_ctx";
/** Último segundo de D90 e primeiro de D91 em São Paulo, para quem cancelou 90 dias antes de START. */
const D90_END = "2026-11-10T02:59:59.000Z";
const D91 = "2026-11-10T03:00:00.000Z";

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
  plans: { ...PLAN_CATALOG.plans, essential: terms },
};

let h: AuthHarness;
let passwordHash: string;
let ipCounter = 0;
const nextIp = () => `10.8.${Math.floor(ipCounter / 250)}.${++ipCounter % 250}`;
beforeAll(async () => {
  h = await startAuthHarness(catalog);
  passwordHash = await hashPassword(PASSWORD);
});
afterAll(async () => {
  await h?.stop();
});
beforeEach(async () => {
  await h.reset();
  h.packages.available = true;
  h.exports.jobs.length = 0;
  h.exports.failNext = false;
});

const q = async (sql: string, ...args: unknown[]) => (await h.db.admin.query(sql, args)).rows;
/** Vai ao instante; a sessão aberta antes pode ter vencido. */
const to = (iso: string) => h.clock.advance(Date.parse(iso) - Date.now());

interface Person {
  userId: string;
  email: string;
}
interface Company {
  tenantId: string;
  unitId: string;
}
/** Quem chama: cookie de sessão e, na sessão completa, o contexto. */
interface Who extends Person {
  cookie: string;
  ctx?: string;
}

async function person(name = "Marta Sigilosa"): Promise<Person> {
  const userId = uuidv7();
  const email = `sigilosa.${userId}@ex.com`;
  await q(
    "insert into users(id,name,email,email_verified) values ($1,$2,$3,true)",
    userId,
    name,
    email,
  );
  await q(
    "insert into accounts(id,account_id,provider_id,user_id,password) values ($1,$2::text,'credential',$2::uuid,$3)",
    uuidv7(),
    userId,
    passwordHash,
  );
  return { userId, email };
}
async function company(name: string, unitStatus = "inactive"): Promise<Company> {
  const tenantId = uuidv7();
  const unitId = uuidv7();
  await q("insert into tenants(id,name) values ($1,$2)", tenantId, name);
  await seedTrial(h.db, tenantId);
  await q(
    "insert into units(id,tenant_id,name,status) values ($1,$2,'Matriz',$3)",
    unitId,
    tenantId,
    unitStatus,
  );
  return { tenantId, unitId };
}
async function join(who: Person, c: Company, role = "owner", status = "active") {
  const id = uuidv7();
  await q(
    `insert into memberships(id,tenant_id,user_id,role,all_units,panel_access,status,deactivated_at)
     values ($1,$2,$3,$4,true,true,$5,$6)`,
    id,
    c.tenantId,
    who.userId,
    role,
    status,
    status === "deactivated" ? new Date() : null,
  );
  return id;
}
async function login(who: Person, c?: Company): Promise<Who> {
  const response = await h.post(
    "/api/auth/sign-in/email",
    { email: who.email, password: PASSWORD },
    undefined,
    nextIp(),
  );
  expect(response.statusCode, response.body).toBe(200);
  const cookie = h.sessionCookie(response);
  return c ? { ...who, cookie, ctx: `${c.tenantId}.all` } : { ...who, cookie };
}

/** Cancelamento pedido `days` dias civis antes de START. */
async function cancel(c: Company, userId: string, days: number) {
  const generation = uuidv7();
  await q(
    `update subscriptions set cancellation_id=$2,canceled_at=$3,canceled_by=$4,cancellation_reason='price'
      where tenant_id=$1`,
    c.tenantId,
    generation,
    new Date(START.getTime() - days * DAY),
    userId,
  );
  await q("update tenants set status='canceled' where id=$1", c.tenantId);
  return generation;
}
async function reverse(c: Company) {
  await q(
    `update subscriptions set cancellation_id=null,canceled_at=null,canceled_by=null,cancellation_reason=null
      where tenant_id=$1`,
    c.tenantId,
  );
  await q("update tenants set status='active' where id=$1", c.tenantId);
}
async function entry(c: Company, userId: string, description: string, on = "2026-10-10") {
  await q(
    `insert into entries(id,tenant_id,unit_id,type,occurred_on,paid_on,description,amount_cents,net_cents,created_by)
     values ($1,$2,$3,'expense',$4,$4,$5,1000,1000,$6)`,
    uuidv7(),
    c.tenantId,
    c.unitId,
    on,
    description,
    userId,
  );
}

type Method = "GET" | "POST" | "PATCH";
function call(
  method: Method,
  url: string,
  who: Who | null,
  options: { body?: unknown; origin?: string | null; headers?: Record<string, string> } = {},
) {
  const origin = options.origin === undefined ? ORIGIN : options.origin;
  return h.app.inject({
    method,
    url,
    remoteAddress: nextIp(),
    headers: {
      ...(origin ? { origin } : {}),
      ...(who
        ? { cookie: [who.cookie, who.ctx && `${CTX}=${who.ctx}`].filter(Boolean).join("; ") }
        : {}),
      ...(who?.ctx ? { "x-context": who.ctx } : {}),
      ...(options.body === undefined ? {} : { "content-type": "application/json" }),
      ...options.headers,
    },
    ...(options.body === undefined ? {} : { payload: JSON.stringify(options.body) }),
  });
}
/** Navegação do navegador: só cookies, sem `X-Context` nem `Origin`. */
function open(url: string, who: Who) {
  const cookie = [who.cookie, who.ctx && `${CTX}=${who.ctx}`].filter(Boolean).join("; ");
  return h.app.inject({ method: "GET", url, remoteAddress: nextIp(), headers: { cookie } });
}

function failure(response: LightMyRequestResponse, status: number, code: string) {
  expect(response.statusCode, response.body).toBe(status);
  expect(subscriptionErrorSchema.parse(response.json()).code).toBe(code);
}
function ok<T>(
  schema: { parse(value: unknown): T },
  response: LightMyRequestResponse,
  status = 200,
) {
  expect(response.statusCode, response.body).toBe(status);
  return schema.parse(response.json());
}
const isZip = (response: LightMyRequestResponse) =>
  response.rawPayload.subarray(0, 2).toString("latin1") === "PK";
function served(response: LightMyRequestResponse) {
  expect(response.statusCode, response.body.slice(0, 200)).toBe(200);
  expect(isZip(response)).toBe(true);
  return unzipSync(new Uint8Array(response.rawPayload));
}

/** Roda o que o worker rodaria agora; as remoções agendadas das cópias ficam de fora. */
async function work() {
  for (const job of h.exports.jobs.splice(0))
    if (job.queue === SUBSCRIPTION_EXPORT_QUEUE && job.payload.fileKey === undefined)
      await h.packages.service.processPackage(job.payload, { retryCount: 0, retryLimit: 5 });
}
async function deliveries(c: Company) {
  await h.packages.service.scheduleDeliveries(c.tenantId);
  await work();
}
const automaticOf = async (c: Company, who: Person, generation: string) => {
  const [row] = await q(
    "select id from subscription_packages where tenant_id=$1 and user_id=$2 and generation=$3",
    c.tenantId,
    who.userId,
    generation,
  );
  return row?.id as string;
};
const packageRows = async (c: Company) =>
  (
    await q("select count(*)::int as n from subscription_packages where tenant_id=$1", c.tenantId)
  )[0]?.n as number;

/**
 * `completa`: contexto de Orion, com unidade ativa. `restrita`: só Orion, sem unidade ativa
 * (`owner_no_unit`). `completa por Cedro`: Orion sem unidade, e a sessão é a de outra empresa.
 */
type Family = "completa" | "restrita" | "completa por Cedro";
interface Scene {
  orion: Company;
  owner: Person;
  who: Who;
  membershipId: string;
  /** Prefixo das operações: `/subscription` e `/exports` da família. */
  subscription: string;
  exports: string;
}
/** Orion com o dono na sessão da família. */
async function scene(family: Family): Promise<Scene> {
  const owner = await person();
  const full = family === "completa";
  const orion = await company("Orion Reservada", full ? "active" : "inactive");
  const membershipId = await join(owner, orion);
  let context = full ? orion : undefined;
  if (family !== "restrita") {
    const cedro = await company("Cedro Reservada", "active");
    await join(owner, cedro);
    context ??= cedro;
  }
  const who = await login(owner, context);
  expect((await h.me(who.cookie)).json().access).toBe(
    family === "restrita" ? "restricted" : "full",
  );
  const base = full ? "/api" : `/api/restricted/owned/${membershipId}`;
  return {
    orion,
    owner,
    membershipId,
    who,
    subscription: `${base}/subscription`,
    exports: full ? "/api/subscription/exports" : `${base}/exports`,
  };
}
const again = async (s: Scene): Promise<Who> => ({
  ...(await login(s.owner)),
  ...(s.who.ctx ? { ctx: s.who.ctx } : {}),
});

const create = (s: Scene, key = randomUUID(), who = s.who) =>
  call("POST", s.exports, who, { body: { clientRequestId: key } });
const read = (s: Scene, id: string, who = s.who) => call("GET", `${s.exports}/${id}`, who);
const link = (s: Scene, id: string, partId: string, who = s.who) =>
  call("POST", `${s.exports}/${id}/parts/${partId}/link`, who);

/** Pacote sob demanda pronto, com as partes e o link da primeira. */
async function ready(s: Scene) {
  await entry(s.orion, s.owner.userId, "Arroz da Orion");
  const { id } = ok(fullExportCreateResponseSchema, await create(s), 202);
  await work();
  return { id, ...(await linked(s, id)) };
}
async function linked(s: Scene, id: string, who = s.who) {
  const pkg = ok(fullExportPackageSchema, await read(s, id, who));
  expect(pkg.status).toBe("ready");
  const partId = pkg.parts[0]?.id as string;
  const { url, expiresAt } = ok(fullExportLinkResponseSchema, await link(s, id, partId, who));
  return { partId, parts: pkg.parts, url, expiresAt };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const within = (promise: Promise<void>, ms = 5000) =>
  Promise.race([
    promise,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("não chegou")), ms)),
  ]);
/** Retém a leitura do arquivo até `go`. */
function holdReads() {
  const reached = deferred();
  const go = deferred();
  const original = h.exports.store.get;
  const state = { reads: 0 };
  h.exports.store.get = async (key) => {
    state.reads += 1;
    reached.resolve();
    await go.promise;
    return original(key);
  };
  return {
    state,
    reached: reached.promise,
    go: go.resolve,
    restore: () => {
      go.resolve();
      h.exports.store.get = original;
    },
  };
}
async function waitForLock() {
  for (let i = 0; i < 200; i += 1) {
    const [row] = await q(
      "select count(*)::int as n from pg_stat_activity where wait_event_type='Lock' and query ilike '%subscriptions%for update%'",
    );
    if (row?.n > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("ninguém ficou esperando a trava");
}
/** Muda o banco enquanto a requisição, já autorizada na entrada, espera a trava da conta. */
async function during(
  c: Company,
  run: () => PromiseLike<LightMyRequestResponse>,
  sql: string,
  args: unknown[],
) {
  const admin = await h.db.admin.connect();
  try {
    await admin.query("begin");
    await admin.query("select 1 from subscriptions where tenant_id=$1 for update", [c.tenantId]);
    const pending = Promise.resolve(run());
    await waitForLock();
    await admin.query(sql, args);
    await admin.query("commit");
    return await pending;
  } catch (error) {
    await admin.query("rollback");
    throw error;
  } finally {
    admin.release();
  }
}

const FAMILIES: Family[] = ["completa", "restrita", "completa por Cedro"];
const REVOCATIONS: Array<[string, (s: Scene) => [string, unknown[]]]> = [
  [
    "papel rebaixado",
    (s) => ["update memberships set role='manager' where id=$1", [s.membershipId]],
  ],
  [
    "vínculo desativado",
    (s) => [
      "update memberships set status='deactivated',deactivated_at=now() where id=$1",
      [s.membershipId],
    ],
  ],
  ["sessão encerrada", (s) => ["delete from sessions where user_id=$1", [s.owner.userId]]],
];
const revocationsOf = (family: Family) =>
  family === "completa"
    ? REVOCATIONS
    : [
        ...REVOCATIONS,
        [
          "unidade reativada",
          (s: Scene) => ["update units set status='active' where id=$1", [s.orion.unitId]],
        ] as (typeof REVOCATIONS)[number],
      ];

describe("empresas do dono sem unidade ativa", () => {
  it("lista as duas, só com vínculo, nome e situação, e opera uma sem afetar a outra", async () => {
    const owner = await person();
    const orion = await company("Orion Reservada");
    const cedro = await company("Cedro Reservada");
    const inOrion = await join(owner, orion);
    const inCedro = await join(owner, cedro);
    await cancel(cedro, owner.userId, 30);
    const who = await login(owner);
    expect((await h.me(who.cookie)).json()).toMatchObject({ access: "restricted" });

    const listed = await call("GET", "/api/restricted/owned", who);
    expect(ok(ownedSubscriptionListSchema, listed).items).toEqual([
      { membershipId: inCedro, tenantName: "Cedro Reservada", accountStatus: "canceled" },
      { membershipId: inOrion, tenantName: "Orion Reservada", accountStatus: "active" },
    ]);
    expect(listed.body).not.toContain(orion.tenantId);

    const response = await call("PATCH", `/api/restricted/owned/${inOrion}/subscription`, who, {
      body: {
        action: "cancel",
        expectedVersion: 1,
        clientRequestId: randomUUID(),
        reason: "price",
      },
    });
    expect(ok(subscriptionResultSchema, response, 202)).toMatchObject({
      status: "pending",
      subscription: { mode: "full", accountStatus: "canceled" },
    });
    const [other] = await q("select version from subscriptions where tenant_id=$1", cedro.tenantId);
    expect(other?.version).toBe(1);
    expect(
      await q("select 1 from subscription_commands where tenant_id=$1", cedro.tenantId),
    ).toEqual([]);
    expect((await h.me(who.cookie)).json()).toMatchObject({ access: "restricted" });
  });

  it("sessão completa por Cedro opera Orion, e o contexto continua o de Cedro", async () => {
    const s = await scene("completa por Cedro");
    const before = (await call("GET", "/api/me", s.who)).json();
    expect(before.access).toBe("full");
    const responses = [
      await call("GET", "/api/restricted/owned", s.who),
      await call("GET", s.subscription, s.who),
      await create(s),
    ];
    expect(ok(ownedSubscriptionListSchema, responses[0] as LightMyRequestResponse).items).toEqual([
      { membershipId: s.membershipId, tenantName: "Orion Reservada", accountStatus: "active" },
    ]);
    expect(ok(subscriptionViewSchema, responses[1] as LightMyRequestResponse).mode).toBe("full");
    for (const response of responses)
      expect(String(response.headers["set-cookie"] ?? "")).not.toContain("fr_ctx");
    expect((await call("GET", "/api/me", s.who)).json()).toEqual(before);
    // O contexto de Orion segue inalcançável: o cookie forjado não o abre.
    const forged = { ...s.who, ctx: `${s.orion.tenantId}.all` };
    failure(await call("GET", "/api/subscription", forged), 403, "context_invalid");
  });

  it("vê, cota, contrata, lista faturas, cancela e reverte no formato da C1", async () => {
    const s = await scene("restrita");
    const view = ok(subscriptionViewSchema, await call("GET", s.subscription, s.who));
    const quoted = ok(
      quoteResponseSchema,
      await call("POST", `${s.subscription}/quote`, s.who, {
        body: {
          plan: "essential",
          billingCycle: "monthly",
          contractedUnits: 1,
          expectedVersion: view.version,
        },
      }),
    );
    expect(quoted.totalCents).toBe(10000);
    const change = {
      action: "changePlan",
      expectedVersion: view.version,
      clientRequestId: randomUUID(),
      quoteId: quoted.quoteId,
    };
    const first = ok(
      subscriptionResultSchema,
      await call("PATCH", s.subscription, s.who, { body: change }),
      202,
    );
    const replay = ok(
      subscriptionResultSchema,
      await call("PATCH", s.subscription, s.who, { body: change }),
    );
    expect(replay.commandId).toBe(first.commandId);
    await q(
      `insert into subscription_invoices(id,tenant_id,invoice_ref,issued_on,due_on,amount_cents,plan,billing_cycle,status)
       values ($1,$2,'inv','2026-11-01','2026-11-20',10000,'essential','monthly','open')`,
      uuidv7(),
      s.orion.tenantId,
    );
    const page = ok(invoicePageSchema, await call("GET", `${s.subscription}/invoices`, s.who));
    expect(page.items).toHaveLength(1);

    const other = await scene("restrita");
    const canceled = ok(
      subscriptionResultSchema,
      await call("PATCH", other.subscription, other.who, {
        body: {
          action: "cancel",
          expectedVersion: 1,
          clientRequestId: randomUUID(),
          reason: "price",
        },
      }),
      202,
    );
    const { subscription } = canceled;
    if (subscription.mode !== "full" || !subscription.cancellation)
      throw new Error("sem cancelamento");
    const reversed = ok(
      subscriptionResultSchema,
      await call("PATCH", other.subscription, other.who, {
        body: {
          action: "reverse",
          expectedVersion: subscription.version,
          clientRequestId: randomUUID(),
          cancellationId: subscription.cancellation.id,
        },
      }),
      202,
    );
    expect(reversed.commandId).not.toBe(canceled.commandId);
  });

  it("os erros da C2 valem também sem unidade: corpo, versão, ação e empresa no corpo", async () => {
    const s = await scene("restrita");
    const cancelBody = { action: "cancel", clientRequestId: randomUUID(), reason: "price" };
    const patch = (body: unknown) => call("PATCH", s.subscription, s.who, { body });
    failure(await patch({ ...cancelBody, expectedVersion: 9 }), 409, "subscription_stale");
    failure(
      await patch({ ...cancelBody, expectedVersion: 1, tenantId: s.orion.tenantId }),
      400,
      "invalid_request",
    );
    // Ação que não cabe na situação é 403, não 404: o alvo é elegível.
    failure(
      await patch({
        action: "reverse",
        expectedVersion: 1,
        clientRequestId: randomUUID(),
        cancellationId: uuidv7(),
      }),
      403,
      "forbidden",
    );
    failure(
      await call("GET", `${s.subscription}/invoices?cursor=x`, s.who),
      400,
      "invalid_request",
    );
  });
});

describe("quem não é o dono sem unidade", () => {
  /** Todas as operações sobre um vínculo, com corpos válidos. */
  const operations = (membershipId: string, who: Who | null, origin?: string | null) => {
    const base = `/api/restricted/owned/${membershipId}`;
    const pkg = `${base}/exports/${uuidv7()}`;
    const extra = origin === undefined ? {} : { origin };
    const write = (method: Method, url: string, body?: unknown) =>
      call(method, url, who, { ...extra, ...(body === undefined ? {} : { body }) });
    return {
      reads: () =>
        Promise.all([
          call("GET", `${base}/subscription`, who),
          call("GET", `${base}/subscription/invoices`, who),
          call("GET", pkg, who),
          call("GET", `${pkg}/parts/${uuidv7()}/download?t=x`, who),
        ]),
      writes: () =>
        Promise.all([
          write("PATCH", `${base}/subscription`, {
            action: "cancel",
            expectedVersion: 1,
            clientRequestId: randomUUID(),
            reason: "price",
          }),
          write("POST", `${base}/subscription/quote`, {
            plan: "essential",
            billingCycle: "monthly",
            contractedUnits: 1,
            expectedVersion: 1,
          }),
          write("POST", `${base}/exports`, { clientRequestId: randomUUID() }),
          write("POST", `${pkg}/parts/${uuidv7()}/link`),
        ]),
    };
  };

  it("todo alvo inelegível recebe o mesmo 404, em todas as operações, sem efeito", async () => {
    const me = await person();
    await join(me, await company("Base", "active"));
    const stranger = await person("Outro Dono");
    const targets: Record<string, string> = { inexistente: uuidv7(), "não é uuid": "abc" };
    const companies: Company[] = [];
    const target = async (label: string, role: string, status = "active", unit = "inactive") => {
      const c = await company(`Alvo ${label}`, unit);
      companies.push(c);
      targets[label] = await join(me, c, role, status);
      return c;
    };
    await target("contador", "accountant");
    await target("gerente", "manager");
    await target("lançador", "staff");
    await target("desativado", "owner", "deactivated");
    await target("convidado", "owner", "invited");
    await target("com unidade ativa", "owner", "active", "active");
    const closed = await target("encerrada", "owner");
    const foreign = await company("Alheia");
    companies.push(foreign);
    targets["de outra pessoa"] = await join(stranger, foreign);
    await q("update tenants set status='closed' where id=$1", closed.tenantId);
    const who = await login(me);

    const bodies = new Set<string>();
    for (const [label, membershipId] of Object.entries(targets)) {
      const all = operations(membershipId, who);
      for (const response of [...(await all.reads()), ...(await all.writes())]) {
        expect(response.statusCode, `${label}: ${response.body}`).toBe(404);
        bodies.add(response.body);
      }
    }
    expect([...bodies]).toEqual([JSON.stringify({ code: "not_found" })]);
    expect(
      ok(ownedSubscriptionListSchema, await call("GET", "/api/restricted/owned", who)).items,
    ).toEqual([]);
    for (const c of companies) {
      expect(await packageRows(c)).toBe(0);
      expect(await q("select 1 from subscription_commands where tenant_id=$1", c.tenantId)).toEqual(
        [],
      );
    }
  });

  it("sem sessão é 401, sem vínculo é 403 na lista e 404 no alvo, e a escrita sem Origin é recusada", async () => {
    const s = await scene("restrita");
    const all = operations(s.membershipId, null);
    for (const response of [
      await call("GET", "/api/restricted/owned", null),
      ...(await all.reads()),
      ...(await all.writes()),
    ])
      expect(response.statusCode, response.body).toBe(401);

    const loose = await login(await person("Sem Vínculo"));
    expect((await h.me(loose.cookie)).json()).toMatchObject({ reason: "no_membership" });
    failure(await call("GET", "/api/restricted/owned", loose), 403, "forbidden");
    // Ser da equipe do produto não dá acesso de dono.
    h.internalStaff.add(loose.email);
    failure(await call("GET", "/api/restricted/owned", loose), 403, "forbidden");
    const loosely = operations(s.membershipId, loose);
    for (const response of [...(await loosely.reads()), ...(await loosely.writes())])
      failure(response, 404, "not_found");

    for (const response of await operations(s.membershipId, s.who, null).writes())
      failure(response, 403, "origin_forbidden");
  });

  it("a sessão restrita não abre a família do contexto nem o resto do painel", async () => {
    const owner = await person();
    const orion = await company("Orion Reservada");
    await join(owner, orion);
    const who = { ...(await login(owner)), ctx: `${orion.tenantId}.all` };
    for (const response of [
      await call("GET", "/api/subscription", who),
      await call("POST", "/api/subscription/exports", who, {
        body: { clientRequestId: randomUUID() },
      }),
      await call("GET", `/api/subscription/exports/${uuidv7()}`, who),
      await call("GET", "/api/units", who),
      await call("GET", "/api/entries", who),
    ])
      expect(response.statusCode, response.body).toBe(401);
  });

  it("papel perdido enquanto espera a trava: 404 e nada gravado", async () => {
    const s = await scene("restrita");
    const demote = "update memberships set role='manager' where id=$1";
    failure(
      await during(s.orion, () => call("GET", s.subscription, s.who), demote, [s.membershipId]),
      404,
      "not_found",
    );
    await q("update memberships set role='owner' where id=$1", s.membershipId);
    failure(await during(s.orion, () => create(s), demote, [s.membershipId]), 404, "not_found");
    expect(await packageRows(s.orion)).toBe(0);
  });
});

describe.each(FAMILIES)("pacote integral, sessão %s", (family) => {
  it("dia 30: pede, acompanha, emite o link e baixa todos os lançamentos (RF37.CA03)", async () => {
    const s = await scene(family);
    const closedUnit = uuidv7();
    await q(
      "insert into units(id,tenant_id,name,status) values ($1,$2,'Quiosque','inactive')",
      closedUnit,
      s.orion.tenantId,
    );
    await entry(s.orion, s.owner.userId, "Arroz da Orion");
    await entry({ ...s.orion, unitId: closedUnit }, s.owner.userId, "Gelo do Quiosque");
    await entry(s.orion, s.owner.userId, "Descartado da Orion");
    await q(
      "update entries set deleted_at=now() where description='Descartado da Orion' and tenant_id=$1",
      s.orion.tenantId,
    );
    await cancel(s.orion, s.owner.userId, 30);

    const { id, status } = ok(fullExportCreateResponseSchema, await create(s), 202);
    expect(status).toBe("queued");
    const waiting = ok(fullExportPackageSchema, await read(s, id));
    expect(waiting).toMatchObject({ status: "queued", errorCode: null });
    expect(waiting.parts).toMatchObject([
      { position: 0, rowCount: 3, available: false, expiresAt: null },
    ]);
    failure(await link(s, id, waiting.parts[0]?.id as string), 410, "link_expired");

    await work();
    const { url, partId, parts } = await linked(s, id);
    expect(parts).toMatchObject([
      { available: true, expiresAt: new Date(Date.now() + 7 * DAY).toISOString() },
    ]);
    expect(url).toMatch(
      new RegExp(`^${s.exports}/${id}/parts/${partId}/download\\?t=[A-Za-z0-9_-]{43}$`),
    );
    const response = await open(url, s.who);
    const csv = strFromU8(served(response)["lancamentos.csv"] as Uint8Array);
    for (const text of ["Arroz da Orion", "Gelo do Quiosque", "Descartado da Orion"])
      expect(csv).toContain(text);
    expect(response.headers).toMatchObject({
      "content-type": "application/zip",
      "content-disposition": 'attachment; filename="exportacao-completa_parte-1.zip"',
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    expect(
      await q(
        "select actor_id,target,metadata from audit_log where tenant_id=$1 and action='export_downloaded'",
        s.orion.tenantId,
      ),
    ).toEqual([
      { actor_id: s.owner.userId, target: id, metadata: { content: "integral", part: 1 } },
    ]);
    // O mesmo link serve de novo dentro do prazo: não é de uso único.
    served(await open(url, s.who));
  });

  it("a mesma chave dá um pacote só, em série e em corrida; a quarta pendente é 429", async () => {
    const s = await scene(family);
    const key = randomUUID();
    const race = await Promise.all([create(s, key), create(s, key)]);
    expect(race.map((r) => r.statusCode).sort()).toEqual([200, 202]);
    const ids = race.map((r) => fullExportCreateResponseSchema.parse(r.json()).id);
    expect(new Set(ids).size).toBe(1);
    expect(await packageRows(s.orion)).toBe(1);

    const more = await Promise.all([create(s), create(s), create(s), create(s)]);
    expect(more.map((r) => r.statusCode).sort()).toEqual([202, 202, 429, 429]);
    for (const response of more.filter((r) => r.statusCode === 429))
      failure(response, 429, "rate_limited");
    expect(await packageRows(s.orion)).toBe(3);
    // Repetir não conta no limite, e outro dono tem o próprio.
    expect(ok(fullExportCreateResponseSchema, await create(s, key)).id).toBe(ids[0]);
    const partner = await person("Sócia");
    const partnerMembership = await join(partner, s.orion);
    const partnerWho = await login(partner, family === "completa" ? s.orion : undefined);
    const theirs = { ...s, exports: s.exports.replace(s.membershipId, partnerMembership) };
    expect((await create(theirs, randomUUID(), partnerWho)).statusCode).toBe(202);

    await work();
    expect((await create(s)).statusCode).toBe(202);
  });

  it("sem worker responde 503 e não grava nada; consultar e baixar continuam", async () => {
    const s = await scene(family);
    const { id, url } = await ready(s);
    h.packages.available = false;
    failure(await create(s), 503, "service_unavailable");
    expect(await packageRows(s.orion)).toBe(1);
    expect(h.exports.jobs.filter((job) => job.payload.fileKey === undefined)).toEqual([]);
    expect(ok(fullExportPackageSchema, await read(s, id)).status).toBe("ready");
    served(await open(url, s.who));
  });

  it("fila fora do ar: 503, e a mesma chave retoma o pedido já gravado", async () => {
    const s = await scene(family);
    const key = randomUUID();
    h.exports.failNext = true;
    failure(await create(s, key), 503, "service_unavailable");
    const { id } = ok(fullExportCreateResponseSchema, await create(s, key));
    expect(h.exports.jobs.map((job) => job.payload)).toEqual([
      { tenantId: s.orion.tenantId, packageId: id },
    ]);
  });

  it("dois donos: um não vê, não emite link e não baixa o pacote do outro", async () => {
    const s = await scene(family);
    const { id, partId, url } = await ready(s);
    const partner = await person("Sócia");
    const partnerMembership = await join(partner, s.orion);
    const who = await login(partner, family === "completa" ? s.orion : undefined);
    const own = (path: string) => path.replace(s.membershipId, partnerMembership);
    const theirs = { ...s, exports: own(s.exports) };
    failure(await read(theirs, id, who), 404, "not_found");
    failure(await link(theirs, id, partId, who), 404, "not_found");
    failure(await open(own(url), who), 404, "not_found");
    for (const bad of [uuidv7(), "abc"]) {
      failure(await read(s, bad), 404, "not_found");
      failure(await link(s, id, bad), 404, "not_found");
    }
    served(await open(url, s.who));
  });

  it("falha na geração aparece com código e sem parte disponível", async () => {
    const s = await scene(family);
    const { id } = ok(fullExportCreateResponseSchema, await create(s), 202);
    const put = h.exports.store.put;
    h.exports.store.put = async () => {
      throw new Error("disco cheio");
    };
    try {
      const [job] = h.exports.jobs.splice(0);
      await expect(
        h.packages.service.processPackage(job?.payload, { retryCount: 5, retryLimit: 5 }),
      ).rejects.toThrow("disco cheio");
    } finally {
      h.exports.store.put = put;
    }
    const pkg = ok(fullExportPackageSchema, await read(s, id));
    expect(pkg).toMatchObject({ status: "failed", errorCode: "generation_failed" });
    expect(pkg.parts.every((part) => !part.available)).toBe(true);
    failure(await link(s, id, pkg.parts[0]?.id as string), 410, "link_expired");
  });

  it("fim de D90 serve tudo; em D91 só a visão limitada, a entrega automática e a reversão", async () => {
    const s = await scene(family);
    await entry(s.orion, s.owner.userId, "Arroz da Orion");
    const generation = await cancel(s.orion, s.owner.userId, 90);
    await deliveries(s.orion);
    to(D90_END);
    const who = await again(s);
    const key = randomUUID();
    const { id } = ok(fullExportCreateResponseSchema, await create(s, key, who), 202);
    await work();
    const own = await linked(s, id, who);
    const automatic = await automaticOf(s.orion, s.owner, generation);
    const delivered = await linked(s, automatic, who);
    served(await open(own.url, who));
    expect(ok(subscriptionViewSchema, await call("GET", s.subscription, who)).mode).toBe("full");
    ok(invoicePageSchema, await call("GET", `${s.subscription}/invoices`, who));

    to(D91);
    const view = ok(subscriptionViewSchema, await call("GET", s.subscription, who));
    expect(view).toMatchObject({
      mode: "limited",
      cancellationId: generation,
      deliveryPackageId: automatic,
      actions: { canAccessDelivery: true, canReverse: true },
    });
    for (const response of [
      await create(s, randomUUID(), who),
      await create(s, key, who),
      await read(s, id, who),
      await link(s, id, own.partId, who),
      await open(own.url, who),
    ])
      failure(response, 403, "account_canceled");
    expect(await packageRows(s.orion)).toBe(2);
    for (const response of [
      await call("GET", `${s.subscription}/invoices`, who),
      await call("POST", `${s.subscription}/quote`, who, {
        body: {
          plan: "essential",
          billingCycle: "monthly",
          contractedUnits: 1,
          expectedVersion: view.version,
        },
      }),
    ]) {
      expect(response.statusCode, response.body).toBe(403);
      expect(response.body).not.toMatch(/Cents|10000|essential/);
    }
    served(await open(delivered.url, who));
    served(await open((await linked(s, automatic, who)).url, who));

    const reversed = await call("PATCH", s.subscription, who, {
      body: {
        action: "reverse",
        expectedVersion: view.version,
        clientRequestId: randomUUID(),
        cancellationId: generation,
      },
    });
    // Aceita e pendente do provedor; a visão continua limitada, sem instrução de cobrança.
    expect(ok(subscriptionResultSchema, reversed, 202)).toMatchObject({
      status: "pending",
      subscription: { mode: "limited" },
      nextAction: null,
    });
  });

  it("cancelar, reverter e cancelar de novo: o pacote da geração antiga não entrega", async () => {
    const s = await scene(family);
    await entry(s.orion, s.owner.userId, "Arroz da Orion");
    const first = await cancel(s.orion, s.owner.userId, 84);
    await deliveries(s.orion);
    const old = await automaticOf(s.orion, s.owner, first);
    const { url, partId } = await linked(s, old);
    served(await open(url, s.who));
    const refused = async () => {
      const [row] = await q("select status from subscription_packages where id=$1", old);
      expect(row?.status).toBe("ready");
      failure(await read(s, old), 404, "not_found");
      failure(await link(s, old, partId), 404, "not_found");
      failure(await open(url, s.who), 404, "not_found");
    };
    await reverse(s.orion);
    await refused();
    const second = await cancel(s.orion, s.owner.userId, 84);
    await refused();
    await deliveries(s.orion);
    await refused();
    served(await open((await linked(s, await automaticOf(s.orion, s.owner, second))).url, s.who));
  });
});

describe("pacote integral na sessão completa é só do dono", () => {
  it.each(["manager", "accountant", "staff"])(
    "%s recebe 403 em tudo e nada é gravado",
    async (role) => {
      const s = await scene("completa");
      const { id, partId, url } = await ready(s);
      const colleague = await person("Colega");
      await join(colleague, s.orion, role);
      const who = await login(colleague, s.orion);
      for (const response of [
        await create(s, randomUUID(), who),
        await read(s, id, who),
        await link(s, id, partId, who),
        await open(url, who),
      ])
        failure(response, 403, "forbidden");
      expect(await packageRows(s.orion)).toBe(1);
    },
  );

  it("X-Context de outra aba é 409 no pedido, e a escrita sem Origin é recusada", async () => {
    const s = await scene("completa");
    const body = { clientRequestId: randomUUID() };
    const headers = { "x-context": `${uuidv7()}.all` };
    failure(await call("POST", s.exports, s.who, { body, headers }), 409, "context_changed");
    failure(await call("POST", s.exports, s.who, { body, origin: null }), 403, "origin_forbidden");
    expect(await packageRows(s.orion)).toBe(0);
  });
});

describe.each(FAMILIES)("link temporário, sessão %s", (family) => {
  it("vale uma hora exata; um segundo depois, não", async () => {
    const s = await scene(family);
    const { url, expiresAt } = await ready(s);
    expect(expiresAt).toBe(new Date(Date.now() + HOUR).toISOString());
    h.clock.advance(HOUR);
    served(await open(url, s.who));
    h.clock.advance(SECOND);
    const late = await open(url, s.who);
    failure(late, 410, "link_expired");
    expect(isZip(late)).toBe(false);
  });

  it("não passa da validade da cópia, e cópia vencida ou ausente não entrega", async () => {
    const s = await scene(family);
    const { id, partId } = await ready(s);
    const end = new Date(Date.now() + 10 * MINUTE);
    await q(
      "update subscription_parts set link_hash=null,link_expires_at=null,expires_at=$2 where id=$1",
      partId,
      end,
    );
    const short = await linked(s, id);
    expect(short.expiresAt).toBe(end.toISOString());
    h.clock.advance(10 * MINUTE - SECOND);
    served(await open(short.url, s.who));
    h.clock.advance(SECOND);
    failure(await open(short.url, s.who), 410, "link_expired");
    failure(await link(s, id, partId), 410, "link_expired");
    expect(ok(fullExportPackageSchema, await read(s, id)).parts[0]).toMatchObject({
      available: false,
    });

    const lost = await ready(s);
    for (const key of h.exports.store.keys()) await h.exports.store.delete(key);
    failure(await open(lost.url, s.who), 410, "link_expired");
    expect(
      await q("select 1 from audit_log where target=$1 and action='export_downloaded'", lost.id),
    ).toEqual([]);
  });

  it("é recusado em outra parte, pacote, empresa e família, na exportação comum, adulterado ou sem token", async () => {
    const s = await scene(family);
    await entry(s.orion, s.owner.userId, "Antigo", "2023-01-10");
    const a = await ready(s);
    const b = await ready(s);
    expect(a.parts).toHaveLength(2);
    const token = new URL(a.url, ORIGIN).searchParams.get("t") as string;
    const at = (pkg: string, part: string, t = token) =>
      `${s.exports}/${pkg}/parts/${part}/download?t=${t}`;
    const part2 = a.parts[1]?.id as string;
    failure(await open(at(a.id, part2), s.who), 410, "link_expired");
    failure(await open(at(b.id, b.partId), s.who), 410, "link_expired");
    failure(await open(at(a.id, b.partId), s.who), 404, "not_found");
    failure(await open(at(a.id, a.partId, `${token.slice(0, -2)}xx`), s.who), 410, "link_expired");
    failure(await open(at(a.id, a.partId, ""), s.who), 410, "link_expired");
    failure(
      await open(`${s.exports}/${a.id}/parts/${a.partId}/download`, s.who),
      410,
      "link_expired",
    );
    // O link da exportação comum, mesmo para os mesmos ids, não abre a parte, nem o contrário.
    const common = h.exports.signer.issue({
      exportId: a.partId,
      userId: s.owner.userId,
      tenantId: s.orion.tenantId,
    });
    failure(await open(at(a.id, a.partId, common.token), s.who), 410, "link_expired");
    expect((await open(`/api/exports/${a.id}/download?t=${token}`, s.who)).statusCode).toBe(
      // A sessão restrita nem entra na exportação comum.
      family === "restrita" ? 401 : 404,
    );

    // A mesma pessoa em outra empresa: o pacote de Orion não existe lá.
    const other = await company("Terceira", family === "completa" ? "active" : "inactive");
    const otherMembership = await join(s.owner, other);
    if (family === "completa")
      failure(await open(a.url, { ...s.who, ctx: `${other.tenantId}.all` }), 404, "not_found");
    else
      failure(await open(a.url.replace(s.membershipId, otherMembership), s.who), 404, "not_found");

    // Muda a unidade: a outra família passa a servir, e o link desta não vale lá.
    served(await open(a.url, s.who));
    await q(
      "update units set status=$2 where id=$1",
      s.orion.unitId,
      family === "completa" ? "inactive" : "active",
    );
    const query = `/exports/${a.id}/parts/${a.partId}/download?t=${token}`;
    if (family === "completa") {
      failure(
        await open(`/api/restricted/owned/${s.membershipId}${query}`, s.who),
        410,
        "link_expired",
      );
    } else {
      failure(await open(a.url, s.who), 404, "not_found");
      const inOrion = { ...s.who, ctx: `${s.orion.tenantId}.all` };
      failure(await open(`/api/subscription${query}`, inOrion), 410, "link_expired");
    }
  });

  it("link novo substitui o anterior, e a troca da cópia invalida o link", async () => {
    const s = await scene(family);
    await entry(s.orion, s.owner.userId, "Arroz da Orion");
    const generation = await cancel(s.orion, s.owner.userId, 84);
    await deliveries(s.orion);
    const id = await automaticOf(s.orion, s.owner, generation);
    const first = await linked(s, id);
    const second = await linked(s, id);
    failure(await open(first.url, s.who), 410, "link_expired");
    served(await open(second.url, s.who));
    // Perto do vencimento a varredura renova a cópia, com o mesmo pacote pronto.
    await q(
      "update subscription_parts set expires_at=$2 where package_id=$1",
      id,
      new Date(Date.now() + DAY),
    );
    const [before] = await q("select file_key from subscription_parts where package_id=$1", id);
    await deliveries(s.orion);
    const [after] = await q("select file_key from subscription_parts where package_id=$1", id);
    expect(after?.file_key).not.toBe(before?.file_key);
    failure(await open(second.url, s.who), 410, "link_expired");
    served(await open((await linked(s, id)).url, s.who));
  });
});

describe.each(FAMILIES)("acesso perdido no meio do caminho, sessão %s", (family) => {
  const denied = (response: LightMyRequestResponse, label: string) => {
    expect([401, 403, 404], `${label}: ${response.body.slice(0, 200)}`).toContain(
      response.statusCode,
    );
    expect(isZip(response), label).toBe(false);
  };

  it.each(revocationsOf(family))(
    "%s: pedir, consultar, emitir e baixar recusam",
    async (_, revoke) => {
      const s = await scene(family);
      const { id, partId, url } = await ready(s);
      const [sql, args] = revoke(s);
      await q(sql, ...args);
      denied(await create(s), "pedir");
      denied(await read(s, id), "consultar");
      denied(await link(s, id, partId), "emitir");
      denied(await open(url, s.who), "baixar");
      expect(await packageRows(s.orion)).toBe(1);
    },
  );

  it.each(revocationsOf(family))(
    "%s com a requisição já admitida: emitir e baixar recusam dentro da transação",
    async (_, revoke) => {
      const s = await scene(family);
      const { url } = await ready(s);
      const [sql, args] = revoke(s);
      const reads = holdReads();
      try {
        denied(await during(s.orion, () => open(url, s.who), sql, args), "baixar");
        expect(reads.state.reads).toBe(0);
      } finally {
        reads.restore();
      }
      const t = await scene(family);
      const other = await ready(t);
      const hashOf = async () =>
        (await q("select link_hash from subscription_parts where id=$1", other.partId))[0]
          ?.link_hash as string;
      const before = await hashOf();
      expect(before).toEqual(expect.any(String));
      const [sql2, args2] = revoke(t);
      denied(await during(t.orion, () => link(t, other.id, other.partId), sql2, args2), "emitir");
      expect(await hashOf()).toBe(before);
    },
  );

  it.each(revocationsOf(family))(
    "%s durante a leitura do arquivo: nenhum byte sai",
    async (_, revoke) => {
      const s = await scene(family);
      const { id, url } = await ready(s);
      const reads = holdReads();
      try {
        const running = Promise.resolve(open(url, s.who));
        await within(reads.reached);
        const [sql, args] = revoke(s);
        await q(sql, ...args);
        reads.go();
        denied(await running, "baixar");
      } finally {
        reads.restore();
      }
      expect(
        await q("select 1 from audit_log where target=$1 and action='export_downloaded'", id),
      ).toEqual([]);
    },
  );

  it("papel perdido entre o pedido e a geração: nada é gerado e a volta do papel não entrega", async () => {
    const s = await scene(family);
    const { id } = ok(fullExportCreateResponseSchema, await create(s), 202);
    await q("update memberships set role='manager' where id=$1", s.membershipId);
    await work();
    expect(h.exports.store.keys().filter((key) => key.includes(s.orion.tenantId))).toEqual([]);
    await q("update memberships set role='owner' where id=$1", s.membershipId);
    const pkg = ok(fullExportPackageSchema, await read(s, id));
    expect(pkg).toMatchObject({ status: "failed", errorCode: "forbidden" });
    failure(await link(s, id, pkg.parts[0]?.id as string), 410, "link_expired");
  });
});

describe.each(FAMILIES)("download e encerramento, sessão %s", (family) => {
  const queue = { enqueue: async () => ({ jobId: "job" }) };
  const closer = () =>
    createCloseAccount({
      adminDb: createDatabase(h.db.admin),
      appDb: createDatabase(h.appPool),
      queue,
      clock: { now: () => new Date() },
      logger: createLogger("silent"),
      staffEmails: new Set(),
    });
  /** Entrega cumprida e link aberto na véspera; o fechamento é tentado com a janela já vencida. */
  async function delivering() {
    const s = await scene(family);
    await entry(s.orion, s.owner.userId, "Arroz da Orion");
    const generation = await cancel(s.orion, s.owner.userId, 84);
    for (let day = 0; day < 7; day += 1) {
      if (day > 0) h.clock.advance(DAY);
      await deliveries(s.orion);
    }
    const who = await again(s);
    const { url } = await linked(s, await automaticOf(s.orion, s.owner, generation), who);
    const later = new Date(Date.now() + 2 * DAY);
    const close = () => closer().closeIfEligible(s.orion.tenantId, generation, later);
    return { s, who, url, close };
  }
  const listen = async () => {
    if (!h.app.server.listening) await h.app.listen({ port: 0, host: "127.0.0.1" });
    return (h.app.server.address() as AddressInfo).port;
  };
  const dropGate = () =>
    q(
      "select pg_terminate_backend(l.pid) from pg_locks l where l.locktype='advisory' and l.mode='ShareLock'",
    );

  it("a leitura segura o fechamento; depois de encerrar não há bytes", async () => {
    const d = await delivering();
    const reads = holdReads();
    try {
      const running = Promise.resolve(open(d.url, d.who));
      await within(reads.reached);
      expect(await d.close()).toEqual({ status: "waiting", reason: "operations" });
      reads.go();
      served(await running);
      await expect.poll(d.close).toEqual({ status: "closed" });
      const late = await open(d.url, d.who);
      // Na sessão completa o contexto da empresa encerrada deixa de valer.
      if (family === "completa") failure(late, 403, "context_invalid");
      else if (family === "restrita") expect(late.statusCode).toBe(401);
      else failure(late, 404, "not_found");
      expect(isZip(late)).toBe(false);
    } finally {
      reads.restore();
    }
  });

  it("conta que fechou entre a autorização e a leitura: 410 e o arquivo não é lido", async () => {
    const d = await delivering();
    const reads = holdReads();
    const enter = h.gate.enter;
    h.gate.enter = async (tenantId) => {
      expect(await d.close()).toEqual({ status: "closed" });
      return enter(tenantId);
    };
    try {
      failure(await open(d.url, d.who), 410, "link_expired");
      expect(reads.state.reads).toBe(0);
    } finally {
      h.gate.enter = enter;
      reads.restore();
    }
  });

  it("proteção perdida logo depois da admissão: 503 e o arquivo não é lido", async () => {
    const d = await delivering();
    const reads = holdReads();
    const enter = h.gate.enter;
    h.gate.enter = async (tenantId) => {
      const operation = await enter(tenantId);
      await dropGate();
      await expect.poll(() => operation.signal.aborted).toBe(true);
      return operation;
    };
    try {
      failure(await open(d.url, d.who), 503, "service_unavailable");
      expect(reads.state.reads).toBe(0);
    } finally {
      h.gate.enter = enter;
      reads.restore();
    }
  });

  it("proteção perdida durante a leitura: a resposta é interrompida", async () => {
    const d = await delivering();
    const reads = holdReads();
    let client: ClientRequest | undefined;
    try {
      const port = await listen();
      const cookie = [d.who.cookie, d.who.ctx && `${CTX}=${d.who.ctx}`].filter(Boolean).join("; ");
      const ended = new Promise<string>((resolve) => {
        client = httpRequest({ port, host: "127.0.0.1", path: d.url, headers: { cookie } });
        client.on("response", (response) => resolve(`resposta ${response.statusCode}`));
        client.on("error", () => resolve("interrompida"));
        client.end();
      });
      await within(reads.reached);
      await dropGate();
      expect(await ended).toBe("interrompida");
      expect(await d.close()).toEqual({ status: "closed" });
    } finally {
      client?.destroy();
      reads.restore();
    }
  });
});

describe("sigilo", () => {
  it("o log não tem token, cookie, nome, e-mail nem empresa, inclusive nas falhas", async () => {
    const from = h.logLines.length;
    const secrets: string[] = [];
    for (const family of FAMILIES) {
      const s = await scene(family);
      const { id, partId, url } = await ready(s);
      served(await open(url, s.who));
      await open(`${url}x`, s.who);
      await call("GET", "/api/restricted/owned", s.who);
      const get = h.exports.store.get;
      h.exports.store.get = async () => {
        throw new Error(`falha lendo ${s.owner.email}`);
      };
      try {
        failure(await open(url, s.who), 503, "service_unavailable");
      } finally {
        h.exports.store.get = get;
      }
      h.exports.failNext = true;
      failure(await create(s), 503, "service_unavailable");
      const [row] = await q("select link_hash from subscription_parts where id=$1", partId);
      const token = new URL(url, ORIGIN).searchParams.get("t") as string;
      // O banco guarda só o resumo do token.
      expect(row?.link_hash).not.toContain(token);
      secrets.push(token, row?.link_hash, s.who.cookie.split("=")[1] as string, s.owner.email);
      expect(id).toEqual(expect.any(String));
    }
    const logged = h.logLines.slice(from).join("\n");
    expect(logged).toContain("/download");
    for (const secret of [...secrets, "Sigilosa", "Reservada", "Arroz da Orion"])
      expect(logged).not.toContain(secret);
  });
});
