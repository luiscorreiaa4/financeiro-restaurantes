// @vitest-environment node
import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import path from "node:path";
import {
  type Actor,
  allowedActions,
  type PlanCatalog,
  type QuoteInput,
  quotePlan,
  type Role,
} from "@app/core";
import {
  BILLING_CYCLES,
  type FullSubscriptionView,
  fullExportCreateResponseSchema,
  fullExportLinkResponseSchema,
  fullExportPackageSchema,
  fullExportRequestSchema,
  importDetailResponseSchema,
  importListResponseSchema,
  importRowsResponseSchema,
  invoicePageSchema,
  invoiceQuerySchema,
  type LimitedSubscriptionView,
  ownedSubscriptionListSchema,
  quoteRequestSchema,
  quoteResponseSchema,
  SUBSCRIPTION_PAID_PLANS,
  type SubscriptionView,
  subscriptionCommandSchema,
  subscriptionErrorSchema,
  subscriptionResultSchema,
  subscriptionViewSchema,
} from "@app/core/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { meSchema } from "@/lib/api/me-contract";
import { FULL_EXPORT_ERROR_MATRIX } from "../../../api/test/support/subscription-examples";
import {
  EMPTY_CATALOG,
  FAKE_CATALOG,
  fakeQuote,
  membershipIdFor,
  OWNED_IDS,
} from "../../e2e/fake-subscription.mjs";

// A API falsa do E2E repete à mão o que o servidor faz (subscription-service, reconcile, full-export
// e os guardas). Este teste a mantém fiel: tudo passa por HTTP, no servidor falso de verdade, e cada
// resposta pelo schema público. O comportamento esperado aqui vem dos testes de integração da API
// (subscription-routes.int.test.ts e restricted-subscription.int.test.ts), não dos exemplos da C1.

const PANEL = "http://localhost:3100";
const T1 = "0190a000-0000-7000-8000-000000000001";
const T2 = "0190a000-0000-7000-8000-000000000002";
const U1 = "0190a000-0000-7000-8000-0000000000a1";
const LIST = "/api/restricted/owned";
const SESSION = { sub: "/api/subscription", exp: "/api/subscription/exports" };
const owned = (id: string) => ({
  sub: `${LIST}/${id}/subscription`,
  exp: `${LIST}/${id}/exports`,
});
type Family = typeof SESSION;

let server: ChildProcess;
let base = "";

beforeAll(async () => {
  const entry = path.resolve(import.meta.dirname, "../../e2e/fake-api.mjs");
  // Porta 0: o sistema escolhe uma livre, e o servidor a informa ao subir.
  server = spawn(process.execPath, [entry], {
    env: { ...process.env, FAKE_API_PORT: "0" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const [line] = (await once(server.stdout as NodeJS.ReadableStream, "data")) as [Buffer];
  base = /http:\/\/localhost:\d+/.exec(String(line))?.[0] ?? "";
  expect(base).not.toMatch(/:0$|^$/);
});
afterAll(async () => {
  if (server.exitCode !== null) return;
  server.kill();
  await once(server, "exit");
});

interface Who {
  cookie: string;
  /** Contexto do painel, no `fr_ctx` e no `X-Context`. Ausente na sessão restrita. */
  ctx?: string;
}
interface Reply {
  status: number;
  // biome-ignore lint/suspicious/noExplicitAny: corpo ainda não validado; cada teste usa o schema.
  body: any;
  text: string;
  bytes: Buffer;
  headers: Headers;
}
type Options = {
  body?: unknown;
  raw?: string;
  origin?: string | null;
  xContext?: string | null;
};

/** Sessão nova da persona, isolada pelo UUID do cookie. */
const as = (persona: string, ctx?: string): Who => ({
  cookie: `sessao-falsa-${persona}-${randomUUID()}`,
  ...(ctx ? { ctx } : {}),
});
const owner = (persona: string) => as(`assinatura-${persona}`, `${T1}.all`);
const noUnit = () => as("assinatura-sem-unidade");
const exact = (value: string, ctx?: string): Who => ({ cookie: value, ...(ctx ? { ctx } : {}) });

async function call(method: string, url: string, who: Who | null, options: Options = {}) {
  const { body, raw, origin = PANEL, xContext = who?.ctx ?? null } = options;
  const payload = raw ?? (body === undefined ? undefined : JSON.stringify(body));
  const cookie = who
    ? [`better-auth.session_token=${who.cookie}`, who.ctx && `fr_ctx=${who.ctx}`]
        .filter(Boolean)
        .join("; ")
    : "";
  const response = await fetch(base + url, {
    method,
    redirect: "manual",
    headers: {
      ...(cookie ? { cookie } : {}),
      ...(xContext ? { "x-context": xContext } : {}),
      ...(method !== "GET" && origin ? { origin } : {}),
      ...(payload === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(payload === undefined ? {} : { body: payload }),
  });
  const bytes = Buffer.from(await response.arrayBuffer());
  const text = bytes.toString("utf8");
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: response.status, body: json, text, bytes, headers: response.headers } as Reply;
}
const get = (url: string, who: Who | null, options?: Options) => call("GET", url, who, options);
/** O que acontece fora da tela: cobrança, relógio e equipe. */
async function outside(who: Who, action: string, body: unknown = {}) {
  const reply = await call("POST", `/__subscription/${action}`, who, { body });
  expect(reply.status, `${action}: ${reply.text}`).toBe(204);
}

function ok<T>(schema: { parse(value: unknown): T }, reply: Reply, status = 200): T {
  expect(reply.status, reply.text).toBe(status);
  return schema.parse(reply.body);
}
function refused(reply: Reply, status: number, code: string, label = "") {
  expect(`${label} ${reply.status} ${reply.text}`).toContain(` ${status} `);
  const body = subscriptionErrorSchema.parse(reply.body);
  expect(body.code, label).toBe(code);
  return body;
}

const view = async (who: Who, family: Family = SESSION) =>
  ok(subscriptionViewSchema, await get(family.sub, who));
async function full(who: Who, family?: Family): Promise<FullSubscriptionView> {
  const found = await view(who, family);
  if (found.mode !== "full") throw new Error("esperava a visão completa");
  return found;
}
async function limited(who: Who, family?: Family): Promise<LimitedSubscriptionView> {
  const found = await view(who, family);
  if (found.mode !== "limited") throw new Error("esperava a visão limitada");
  return found;
}
const patch = (who: Who, family: Family, body: unknown) => call("PATCH", family.sub, who, { body });
const selection = { plan: "essential", billingCycle: "monthly", contractedUnits: 1 } as const;
const quote = (who: Who, family: Family, body: unknown) =>
  call("POST", `${family.sub}/quote`, who, { body });
const cancelBody = (expectedVersion: number, key = randomUUID()) => ({
  action: "cancel",
  expectedVersion,
  clientRequestId: key,
  reason: "price",
});
const reverseBody = (expectedVersion: number, cancellationId: string) => ({
  action: "reverse",
  expectedVersion,
  clientRequestId: randomUUID(),
  cancellationId,
});
const changeBody = (quoted: { quoteId: string; version: number }, key = randomUUID()) => ({
  action: "changePlan",
  expectedVersion: quoted.version,
  clientRequestId: key,
  quoteId: quoted.quoteId,
});
async function quoted(who: Who, family: Family = SESSION, change: Record<string, unknown> = {}) {
  const { version } = await view(who, family);
  return ok(
    quoteResponseSchema,
    await quote(who, family, { ...selection, ...change, expectedVersion: version }),
  );
}
const accepted = (reply: Reply) => ok(subscriptionResultSchema, reply, 202);
const create = (who: Who, family: Family, key: string = randomUUID()) =>
  call("POST", family.exp, who, { body: { clientRequestId: key } });
const readPackage = (who: Who, family: Family, id: string) => get(`${family.exp}/${id}`, who);
const link = (who: Who, family: Family, id: string, partId: string) =>
  call("POST", `${family.exp}/${id}/parts/${partId}/link`, who, { body: {} });
/** Navegação do navegador: só cookies. */
const open = (who: Who, url: string) => get(url, who, { xContext: null });

/** Pede um pacote e consulta até o desfecho. */
async function finished(who: Who, family: Family) {
  const { id } = ok(fullExportCreateResponseSchema, await create(who, family), 202);
  for (let i = 0; i < 5; i += 1) {
    const pkg = ok(fullExportPackageSchema, await readPackage(who, family, id));
    if (pkg.status === "ready" || pkg.status === "failed") return pkg;
  }
  throw new Error("o pacote não terminou");
}
const partOf = (pkg: { parts: Array<{ id: string }> }, index = 0) => pkg.parts[index]?.id as string;

/**
 * Tudo o que a pessoa lê, cada resposta no seu schema, e a situação igual em toda parte: na visão, no
 * `/api/me` (sessão completa) ou na lista (vínculo).
 */
async function consistent(who: Who, family: Family = SESSION): Promise<SubscriptionView> {
  const seen = await view(who, family);
  const me = ok(meSchema, await get("/api/me", who));
  if (family === SESSION) {
    if (me.access !== "full") throw new Error("esperava a sessão completa");
    expect(me.context.accountStatus).toBe(seen.accountStatus);
    const company = me.companies.find((c) => c.tenantId === me.context.tenantId);
    expect(company?.accountStatus).toBe(seen.accountStatus);
    expect(me.context.allowedActions.includes("entry:view")).toBe(seen.mode === "full");
  } else {
    const { items } = ok(ownedSubscriptionListSchema, await get(LIST, who));
    const item = items.find((i) => family.sub.includes(i.membershipId));
    expect(item?.accountStatus).toBe(seen.accountStatus);
  }
  if (seen.mode === "full")
    ok(invoicePageSchema, await get(`${family.sub}/invoices?limit=100`, who));
  return seen;
}

/** As oito operações de uma família, com corpos válidos. `pkg` e `part` só importam a quem opera. */
async function operations(
  who: Who | null,
  family: Family,
  options: Options & { pkg?: string; part?: string } = {},
) {
  const { pkg = randomUUID(), part = randomUUID(), ...rest } = options;
  const send = (method: string, url: string, body: unknown) =>
    call(method, url, who, { ...rest, body });
  const at = `${family.exp}/${pkg}`;
  return {
    reads: {
      visão: await get(family.sub, who, rest),
      faturas: await get(`${family.sub}/invoices`, who, rest),
      pacote: await get(at, who, rest),
    } as Record<string, Reply>,
    download: await get(`${at}/parts/${part}/download?t=x`, who, rest),
    writes: {
      comando: await send("PATCH", family.sub, cancelBody(1)),
      cotação: await send("POST", `${family.sub}/quote`, { ...selection, expectedVersion: 1 }),
      pedido: await send("POST", family.exp, { clientRequestId: randomUUID() }),
      link: await send("POST", `${at}/parts/${part}/link`, {}),
    } as Record<string, Reply>,
  };
}
async function allRefused(
  who: Who | null,
  family: Family,
  status: number,
  code: string | null,
  options: Options = {},
) {
  const { reads, writes, download } = await operations(who, family, options);
  for (const [label, reply] of Object.entries({ ...reads, ...writes, download })) {
    if (code !== null) refused(reply, status, code, label);
    expect(reply.status, `${label}: ${reply.text}`).toBe(status);
    // Quem não pode não recebe preço, plano, fatura nem o vínculo.
    expect(reply.text, label).not.toMatch(/Cents|catalog|essential|membership/);
  }
}

const OWNER_PERSONAS = [
  "teste",
  "vencida",
  "contrato",
  "pendente",
  "reducao",
  "atraso",
  "cancelada",
  "d91-pronta",
  "d91-preparo",
  "d91-reversao",
  "dono-gerente",
  "com-orion",
];

describe("situações de partida", () => {
  it.each(OWNER_PERSONAS)("%s: toda leitura cabe no contrato e a situação é uma só", async (p) => {
    const who = owner(p);
    const first = await consistent(who);
    // Ler não muda nada.
    expect(await consistent(who)).toEqual(first);
  });

  it.each([
    [
      "dono padrão",
      exact(`sessao-falsa-dono-${randomUUID()}`, `${T1}.all`),
      "active",
      "up_to_date",
    ],
    [
      "owner2 na segunda empresa",
      exact("sessao-falsa-owner2", `${T2}.all`),
      "active",
      "up_to_date",
    ],
    ["readonly", exact("sessao-falsa-readonly", `${T1}.all`), "read_only", null],
    ["equipe", exact("sessao-falsa-equipe", `${T1}.all`), "active", "up_to_date"],
  ])("persona de antes (%s) mantém a situação", async (_, who, status, payment) => {
    const seen = await consistent(who);
    expect(seen).toMatchObject({ mode: "full", accountStatus: status, paymentStatus: payment });
  });

  it("teste vigente sem catálogo é como a produção hoje: lista vazia e sem cotar (P03)", async () => {
    const who = owner("teste");
    expect(await full(who)).toMatchObject({
      accountStatus: "active",
      restrictionReason: null,
      plan: "trial",
      billingCycle: null,
      contractedUnits: null,
      paymentStatus: null,
      nextBillingOn: null,
      limits: { maxUnits: null, maxUsers: null },
      catalog: [],
      actions: {
        canQuote: false,
        canChangePlan: false,
        canCancel: true,
        canReverse: false,
        canRegularize: false,
        canViewInvoices: true,
        canExportFull: true,
      },
    });
    const { version } = await full(who);
    const body = { ...selection, expectedVersion: version };
    refused(await quote(who, SESSION, body), 503, "catalog_incomplete");
    expect(ok(invoicePageSchema, await get(`${SESSION.sub}/invoices`, who))).toEqual({
      items: [],
      nextCursor: null,
    });
  });

  it("teste vencido é somente leitura e ainda assim cota, contrata e cancela", async () => {
    expect(await full(owner("vencida"))).toMatchObject({
      accountStatus: "read_only",
      restrictionReason: "trial_expired",
      paymentStatus: null,
      actions: { canQuote: true, canChangePlan: true, canCancel: true, canRegularize: false },
    });
  });

  it("o teto de unidades do contrato é o menor entre o contratado e o do plano", async () => {
    const seen = await full(owner("contrato"));
    const plan = seen.catalog.find((option) => option.plan === seen.plan);
    expect(plan?.maxUnits).toBeGreaterThan(seen.contractedUnits as number);
    expect(seen.limits.maxUnits).toBe(seen.contractedUnits);
    expect(seen.limits.maxUsers).toBe(plan?.maxUsers);
  });

  it("em atraso cota e troca de plano, como o servidor", async () => {
    expect(await full(owner("atraso"))).toMatchObject({
      accountStatus: "read_only",
      restrictionReason: "overdue",
      paymentStatus: "overdue",
      actions: { canQuote: true, canChangePlan: true, canRegularize: true, canCancel: true },
    });
  });

  it("pendente segue ativa; a carência acaba em D+8, com a conta e o /api/me juntos", async () => {
    const who = owner("pendente");
    expect(await full(who)).toMatchObject({ accountStatus: "active", paymentStatus: "pending" });
    // A fatura venceu há 3 dias: em D+7 ainda vale, em D+8 não.
    await outside(who, "advance", { minutes: 4 * 24 * 60 });
    expect(await consistent(who)).toMatchObject({
      accountStatus: "active",
      paymentStatus: "pending",
    });
    await outside(who, "advance", { minutes: 24 * 60 });
    expect(await consistent(who)).toMatchObject({
      accountStatus: "read_only",
      restrictionReason: "overdue",
      paymentStatus: "overdue",
    });
  });

  it("redução agendada mostra plano e data, e não deixa agendar outra", async () => {
    const who = owner("reducao");
    const seen = await full(who);
    expect(seen.scheduledChange).toMatchObject({ effectiveOn: seen.nextBillingOn });
    expect(seen.scheduledChange?.plan).not.toBe(seen.plan);
    expect(seen.actions).toMatchObject({ canQuote: true, canChangePlan: false });
    refused(await patch(who, SESSION, changeBody(await quoted(who))), 409, "command_pending");
  });

  it("depois de D90 a visão não traz plano, preço, fatura nem uso", async () => {
    const ready = await limited(owner("d91-pronta"));
    expect(ready.deliveryPackageId).not.toBeNull();
    expect(ready.deliveryUntil).not.toBeNull();
    expect(ready.actions).toEqual({ canAccessDelivery: true, canReverse: true });
    const preparing = await limited(owner("d91-preparo"));
    expect(preparing.deliveryPackageId).not.toBeNull();
    expect(preparing.deliveryUntil).toBeNull();
    expect(preparing.actions).toEqual({ canAccessDelivery: false, canReverse: true });
    expect(await limited(owner("d91-reversao"))).toMatchObject({
      deliveryPackageId: null,
      deliveryUntil: null,
      actions: { canAccessDelivery: false, canReverse: true },
    });
  });

  it("Orion e Cedro: só vínculo, nome e situação, em ordem de nome, sem o id da empresa", async () => {
    const who = noUnit();
    const { items } = ok(ownedSubscriptionListSchema, await get(LIST, who));
    expect(items).toEqual([
      { membershipId: OWNED_IDS.cedro, tenantName: "Cedro Cozinha", accountStatus: "canceled" },
      { membershipId: OWNED_IDS.orion, tenantName: "Orion Alimentos", accountStatus: "read_only" },
    ]);
    await consistent(who, owned(OWNED_IDS.orion));
    await consistent(who, owned(OWNED_IDS.cedro));
    // Sem unidade ativa, o uso conta zero unidades.
    expect((await full(who, owned(OWNED_IDS.orion))).usage.activeUnits).toBe(0);
  });

  it("persona nova sem o UUID não entra: nunca vira o dono padrão", async () => {
    for (const value of ["sessao-falsa-assinatura-d91-pronta", "sessao-falsa-assinatura-x"]) {
      expect((await get("/api/me", exact(value))).status, value).toBe(401);
      expect((await get(SESSION.sub, exact(value, `${T1}.all`))).status, value).toBe(401);
    }
  });
});

describe("matriz da C3 por persona", () => {
  const strangers = async (who: Who) => {
    for (const id of [
      OWNED_IDS.orionOfSession,
      "0190a310-0000-7000-8000-0000000000ff",
      "abc",
      "0190a310-0000-7000-8000-00000000001",
    ])
      await allRefused(who, owned(id), 404, "not_found");
  };

  it("sem sessão: 401 em tudo", async () => {
    expect((await get(LIST, null)).status).toBe(401);
    await allRefused(null, SESSION, 401, null);
    await allRefused(null, owned(OWNED_IDS.orion), 401, null);
    await allRefused(exact("valor-invalido"), SESSION, 401, null);
  });

  it.each(["restrito-sem-vinculo", "interno"])(
    "%s: 403 na lista, 404 no vínculo e 401 na família da sessão",
    async (persona) => {
      const who = as(persona);
      refused(await get(LIST, who), 403, "forbidden");
      await allRefused(who, owned(OWNED_IDS.orion), 404, "not_found");
      await allRefused(who, SESSION, 401, null);
      await allRefused({ ...who, ctx: `${T1}.all` }, SESSION, 401, null);
    },
  );

  it("dono sem unidade: opera os próprios vínculos e leva 401 na família da sessão", async () => {
    const who = noUnit();
    expect(ok(meSchema, await get("/api/me", who))).toMatchObject({
      access: "restricted",
      reason: "owner_no_unit",
    });
    await allRefused(who, SESSION, 401, null);
    await allRefused({ ...who, ctx: `${T1}.all` }, SESSION, 401, null);
    expect((await get("/api/units", who)).status).toBe(401);
    await strangers(who);
    // Não precisa de contexto e não ganha um.
    const reply = await get(owned(OWNED_IDS.orion).sub, who);
    expect(reply.status).toBe(200);
    expect(reply.headers.get("set-cookie")).toBeNull();
  });

  it("sessão completa por uma empresa opera Orion pelo vínculo, e o contexto não muda", async () => {
    const who = owner("com-orion");
    const orion = owned(OWNED_IDS.orionOfSession);
    const before = await get("/api/me", who);
    expect(ok(meSchema, before)).toMatchObject({ access: "full", context: { tenantId: T1 } });
    expect(before.text).not.toContain("Orion");
    const { items } = ok(ownedSubscriptionListSchema, await get(LIST, who));
    expect(items.map((item) => item.tenantName)).toEqual(["Orion Alimentos"]);
    const seen = await consistent(who, orion);
    if (seen.mode !== "full") throw new Error("esperava a visão completa");
    accepted(await patch(who, orion, cancelBody(seen.version)));
    expect((await consistent(who, orion)).accountStatus).toBe("canceled");
    expect((await consistent(who)).accountStatus).toBe("active");
    expect((await get("/api/me", who)).body).toEqual(before.body);
    // O contexto de Orion segue inalcançável: o cookie forjado não o abre.
    const orionTenant = "0190a000-0000-7000-8000-000000000021";
    refused(await get(SESSION.sub, { ...who, ctx: `${orionTenant}.all` }), 403, "context_invalid");
    for (const id of [OWNED_IDS.orion, membershipIdFor(T1)])
      await allRefused(who, owned(id), 404, "not_found");
  });

  it("dono com unidade ativa no alvo: fora da lista, 404 pelo vínculo e opera pela sessão", async () => {
    for (const who of [owner("contrato"), exact("sessao-falsa-owner2", `${T1}.all`)]) {
      expect(ok(ownedSubscriptionListSchema, await get(LIST, who)).items).toEqual([]);
      await allRefused(who, owned(membershipIdFor(T1)), 404, "not_found");
      await strangers(who);
      await consistent(who);
    }
  });

  it.each(["gerente", "lancador", "contador"])(
    "%s: 403 na família da sessão, 404 pelo vínculo e fora da lista",
    async (role) => {
      const who = as(`assinatura-${role}`, `${T1}.${role === "contador" ? "all" : U1}`);
      await allRefused(who, SESSION, 403, "forbidden");
      expect(ok(ownedSubscriptionListSchema, await get(LIST, who)).items).toEqual([]);
      await allRefused(who, owned(membershipIdFor(T1)), 404, "not_found");
    },
  );

  it("as personas restritas e de papel de antes continuam sem empresa", async () => {
    const restricted = as("restrito-dono");
    expect(ok(ownedSubscriptionListSchema, await get(LIST, restricted)).items).toEqual([]);
    await allRefused(restricted, owned(OWNED_IDS.orion), 404, "not_found");
    for (const role of ["manager", "staff", "accountant"]) {
      const who = exact(`sessao-falsa-${role}`, `${T1}.${role === "accountant" ? "all" : U1}`);
      await allRefused(who, SESSION, 403, "forbidden");
    }
  });

  it("dono de uma empresa e gerente de outra só opera a primeira", async () => {
    const who = owner("dono-gerente");
    await consistent(who);
    await allRefused({ ...who, ctx: `${T2}.all` }, SESSION, 403, "forbidden");
    await allRefused(who, owned(membershipIdFor(T2)), 404, "not_found");
  });

  it("fr_ctx de empresa alheia é 403, X-Context ausente ou de outra aba é 409", async () => {
    const who = owner("contrato");
    const foreign = { ...who, ctx: `${T2}.all` };
    await allRefused(foreign, SESSION, 403, "context_invalid");
    for (const xContext of [null, `${T2}.all`, `${T1}.${U1}`, "lixo"]) {
      const { reads, writes, download } = await operations(who, SESSION, { xContext });
      for (const [label, reply] of Object.entries({ ...reads, ...writes }))
        refused(reply, 409, "context_changed", `${xContext} ${label}`);
      // O download é navegação: só os cookies. O pacote é que não existe.
      refused(download, 404, "not_found");
    }
    // Sem cookie de contexto vale o contexto de partida, que o cabeçalho precisa repetir.
    const { ctx, ...bare } = who;
    expect((await get(SESSION.sub, bare, { xContext: ctx as string })).status).toBe(200);
  });

  it("escrita sem a origem do painel é recusada antes de tudo, nas duas famílias", async () => {
    const cases: Array<[Who | null, Family]> = [
      [owner("contrato"), SESSION],
      [noUnit(), owned(OWNED_IDS.orion)],
      [null, SESSION],
      [as("assinatura-gerente", `${T1}.${U1}`), SESSION],
    ];
    for (const [who, family] of cases)
      for (const origin of [null, "https://evil.test", `${PANEL}/`]) {
        const { writes } = await operations(who, family, { origin });
        for (const [label, reply] of Object.entries(writes))
          refused(reply, 403, "origin_forbidden", label);
      }
    const who = owner("contrato");
    const before = await view(who);
    await patch(who, SESSION, cancelBody(before.version)).then((r) => r);
    expect((await view(who)).accountStatus).toBe("canceled");
  });
});

const D91 = [
  ["sessão completa", async () => ({ who: owner("d91-pronta"), family: SESSION })],
  [
    "vínculo",
    async () => {
      const who = noUnit();
      await outside(who, "pass-d90", { membershipId: OWNED_IDS.cedro, delivery: "ready" });
      return { who, family: owned(OWNED_IDS.cedro) };
    },
  ],
] as const;

describe.each(D91)("depois de D90, %s", (label, scene) => {
  it("sobram a visão limitada, a entrega e a reversão; o resto é 403", async () => {
    const { who, family } = await scene();
    const seen = (await consistent(who, family)) as LimitedSubscriptionView;
    expect(seen.mode).toBe("limited");
    const code = label === "vínculo" ? "account_canceled" : "forbidden";
    const { version } = seen;
    refused(await get(`${family.sub}/invoices`, who), 403, code);
    refused(await quote(who, family, { ...selection, expectedVersion: version }), 403, code);
    const key = randomUUID();
    refused(await create(who, family, key), 403, "account_canceled");
    // A ação proibida vem antes da versão.
    for (const body of [
      cancelBody(99),
      changeBody({ quoteId: randomUUID(), version: 99 }),
      {
        action: "regularize",
        expectedVersion: 99,
        clientRequestId: randomUUID(),
        invoiceId: randomUUID(),
      },
    ])
      refused(await patch(who, family, body), 403, "account_canceled", body.action);

    const id = seen.deliveryPackageId as string;
    const pkg = ok(fullExportPackageSchema, await readPackage(who, family, id));
    expect(pkg.status).toBe("ready");
    const { url } = ok(fullExportLinkResponseSchema, await link(who, family, id, partOf(pkg)));
    expect((await open(who, url)).status).toBe(200);
  });

  it("reverter fica pendente e limitado; só a confirmação devolve o painel, e a entrega acaba", async () => {
    const { who, family } = await scene();
    const seen = await limited(who, family);
    refused(
      await patch(who, family, reverseBody(seen.version, randomUUID())),
      409,
      "subscription_stale",
    );
    refused(
      await patch(who, family, reverseBody(seen.version + 1, seen.cancellationId)),
      409,
      "subscription_stale",
    );
    const body = reverseBody(seen.version, seen.cancellationId);
    const first = accepted(await patch(who, family, body));
    expect(first).toMatchObject({
      status: "pending",
      nextAction: null,
      subscription: { mode: "limited", version: seen.version + 1, actions: { canReverse: false } },
    });
    const replay = ok(subscriptionResultSchema, await patch(who, family, body));
    expect(replay).toMatchObject({ commandId: first.commandId, status: "pending" });
    // Instrução de cobrança não acompanha o acesso limitado.
    expect(replay.nextAction).toBeNull();
    refused(
      await patch(who, family, reverseBody(seen.version + 1, seen.cancellationId)),
      409,
      "command_pending",
    );
    await consistent(who, family);

    await outside(who, "confirm", label === "vínculo" ? { membershipId: OWNED_IDS.cedro } : {});
    const back = await consistent(who, family);
    expect(back).toMatchObject({ mode: "full", accountStatus: "active", cancellation: null });
    refused(await readPackage(who, family, seen.deliveryPackageId as string), 404, "not_found");
    const applied = ok(subscriptionResultSchema, await patch(who, family, body));
    expect(applied).toMatchObject({ status: "applied", nextAction: null });
  });
});

describe("D91 na sessão completa", () => {
  it("/api/me só oferece as três ações e toda rota de contexto recusa com 403", async () => {
    const who = owner("d91-reversao");
    const me = ok(meSchema, await get("/api/me", who));
    if (me.access !== "full") throw new Error("esperava a sessão completa");
    expect(me.context.allowedActions).toEqual([
      "panel:access",
      "subscription:manage",
      "support:grant",
    ]);
    const blocked: Array<[string, string]> = [
      ["GET", "/api/units"],
      ["GET", "/api/entries?from=2026-10-01&to=2026-11-30"],
      ["POST", "/api/entries"],
      ["GET", "/api/trash"],
      ["GET", "/api/usage/queries"],
      ["GET", "/api/reports/dashboard?from=2026-10-01&to=2026-10-31"],
      ["GET", "/api/exports"],
      ["POST", "/api/exports"],
      ["GET", `/api/exports/${randomUUID()}/download?t=x`],
      ["GET", "/api/imports"],
      ["POST", "/api/imports?kind=spreadsheet_entries&fileName=a.xlsx"],
      ["GET", "/api/settings/payment-methods"],
      ["GET", "/api/settings/tax"],
      ["GET", "/api/settings/members"],
    ];
    for (const [method, url] of blocked) {
      const options = method === "GET" ? {} : { body: {} };
      refused(await call(method, url, who, options), 403, "forbidden", `${method} ${url}`);
      // O acesso limitado é decidido antes do contexto da aba.
      refused(await call(method, url, who, { ...options, xContext: null }), 403, "forbidden", url);
    }
    // O que continua: suporte (ler e revogar), contexto e assinatura.
    expect((await get("/api/settings/support-access", who)).status).toBe(200);
    expect((await call("DELETE", "/api/settings/support-access", who)).status).toBe(200);
    expect((await call("POST", "/api/settings/support-access", who, { body: {} })).status).toBe(
      403,
    );
    const context = { tenantId: T1, unitId: "all" };
    expect((await call("POST", "/api/context", who, { body: context })).status).toBe(204);
  });

  it("em D30 nada disso muda: lê, exporta e não grava", async () => {
    const who = owner("cancelada");
    const me = ok(meSchema, await get("/api/me", who));
    if (me.access !== "full") throw new Error("esperava a sessão completa");
    expect(me.context.allowedActions).toContain("export:data");
    expect((await get("/api/units", who)).status).toBe(200);
    expect((await get("/api/imports", who)).status).toBe(200);
  });

  it("D90 ainda é a visão completa; o dia seguinte já é a limitada", async () => {
    const who = owner("cancelada");
    await outside(who, "advance", { minutes: 60 * 24 * 60 });
    expect((await consistent(who)).mode).toBe("full");
    ok(fullExportCreateResponseSchema, await create(who, SESSION), 202);
    await outside(who, "advance", { minutes: 24 * 60 });
    expect((await consistent(who)).mode).toBe("limited");
  });

  it("passar de D90 com a página aberta fecha o pacote pedido e a leitura comum", async () => {
    const who = owner("cancelada");
    const pkg = await finished(who, SESSION);
    const { url } = ok(fullExportLinkResponseSchema, await link(who, SESSION, pkg.id, partOf(pkg)));
    expect((await consistent(who)).mode).toBe("full");
    await outside(who, "pass-d90", { delivery: "ready" });
    const seen = (await consistent(who)) as LimitedSubscriptionView;
    expect(seen.mode).toBe("limited");
    expect(seen.deliveryPackageId).not.toBe(pkg.id);
    for (const reply of [
      await readPackage(who, SESSION, pkg.id),
      await link(who, SESSION, pkg.id, partOf(pkg)),
      await open(who, url),
    ])
      refused(reply, 403, "account_canceled");
    refused(await get("/api/units", who), 403, "forbidden");
  });
});

describe("cotação", () => {
  it("dá o mesmo que quotePlan em plano, ciclo, unidades, contrato, uso e fundador", () => {
    let compared = 0;
    const check = (input: QuoteInput, catalog: PlanCatalog) => {
      const real = quotePlan(input, catalog);
      expect(fakeQuote(input, catalog), JSON.stringify(input)).toEqual(real);
      compared += real.ok ? 1 : 0;
    };
    const currents: QuoteInput["current"][] = [
      null,
      { plan: "essential", contractedUnits: 1 },
      { plan: "professional", contractedUnits: 3 },
      { plan: "founder", contractedUnits: 2 },
    ];
    for (const plan of SUBSCRIPTION_PAID_PLANS)
      for (const billingCycle of BILLING_CYCLES)
        for (const contractedUnits of [0, 1, 2, 3, 4, 10, 11])
          for (const current of currents)
            for (const [activeUnits, countedUsers] of [
              [0, 1],
              [3, 8],
              [12, 41],
            ] as const)
              for (const founderEligible of [true, false])
                for (const catalog of [FAKE_CATALOG, EMPTY_CATALOG])
                  check(
                    {
                      plan,
                      billingCycle,
                      contractedUnits,
                      current,
                      founderEligible,
                      usage: { activeUnits, countedUsers },
                    },
                    catalog,
                  );
    expect(compared).toBeGreaterThan(100);
  });

  it("pela API, com o uso, o contrato e a elegibilidade da própria conta", async () => {
    for (const persona of ["vencida", "contrato", "atraso"]) {
      const who = owner(persona);
      const seen = await full(who);
      const contract = seen.plan === "trial" ? null : seen.plan;
      for (const plan of SUBSCRIPTION_PAID_PLANS)
        for (const billingCycle of BILLING_CYCLES)
          for (const contractedUnits of [1, 3, 11]) {
            const wanted = { plan, billingCycle, contractedUnits };
            const reply = await quote(who, SESSION, { ...wanted, expectedVersion: seen.version });
            const real = quotePlan(
              {
                ...wanted,
                founderEligible: false,
                current: contract && {
                  plan: contract,
                  contractedUnits: seen.contractedUnits as number,
                },
                usage: seen.usage,
              },
              FAKE_CATALOG,
            );
            if (!real.ok) {
              const { code } = real.error;
              const incomplete = code === "catalog_incomplete";
              refused(reply, incomplete ? 503 : 422, code, JSON.stringify(wanted));
              continue;
            }
            const { quoteId, expiresAt, effectiveOn, version, ...rest } = ok(
              quoteResponseSchema,
              reply,
            );
            expect(rest).toEqual(real.value);
            expect(version).toBe(seen.version);
            if (real.value.direction === "downgrade") expect(effectiveOn).toBe(seen.nextBillingOn);
            else expect(effectiveOn).toBe("2026-12-21");
          }
      // Cotar não muda a conta.
      expect(await full(who)).toEqual(seen);
    }
  });

  it("versão velha é 409, conta cancelada é 403, e o corpo vem antes dos dois", async () => {
    const who = owner("contrato");
    const { version } = await full(who);
    const body = { ...selection, expectedVersion: version + 1 };
    refused(await quote(who, SESSION, body), 409, "subscription_stale");
    const canceled = owner("cancelada");
    refused(
      await quote(canceled, SESSION, { ...selection, expectedVersion: 99 }),
      403,
      "account_canceled",
    );
    refused(await quote(canceled, SESSION, {}), 400, "invalid_request");
  });
});

describe("comandos", () => {
  it("contratar no teste vencido: 202 pendente e somente leitura até a confirmação", async () => {
    const who = owner("vencida");
    const before = await full(who);
    const offer = await quoted(who);
    const body = changeBody(offer);
    const first = accepted(await patch(who, SESSION, body));
    expect(first).toMatchObject({
      status: "pending",
      nextAction: null,
      subscription: {
        version: before.version + 1,
        accountStatus: "read_only",
        restrictionReason: "trial_expired",
        plan: "trial",
        paymentStatus: "pending",
        actions: { canChangePlan: false },
      },
    });
    await consistent(who);

    // A mesma chave devolve o mesmo comando, mesmo com outro corpo válido ou outra ação.
    for (const again of [
      body,
      { ...body, quoteId: randomUUID(), expectedVersion: 99 },
      cancelBody(before.version + 1, body.clientRequestId),
    ]) {
      const replay = ok(subscriptionResultSchema, await patch(who, SESSION, again));
      expect(replay).toMatchObject({ commandId: first.commandId, status: "pending" });
      expect(replay.subscription.version).toBe(before.version + 1);
      // O adaptador só dá instrução de cobrança a quem regulariza.
      expect(replay.nextAction).toBeNull();
    }
    const next = await quoted(who);
    refused(await patch(who, SESSION, changeBody(next)), 409, "command_pending");

    await outside(who, "confirm");
    expect(await consistent(who)).toMatchObject({
      accountStatus: "active",
      restrictionReason: null,
      plan: "essential",
      billingCycle: "monthly",
      contractedUnits: 1,
      paymentStatus: "up_to_date",
      trialEndsAt: null,
      actions: { canChangePlan: true },
    });
    const applied = ok(subscriptionResultSchema, await patch(who, SESSION, body));
    expect(applied).toMatchObject({
      commandId: first.commandId,
      status: "applied",
      nextAction: null,
    });
  });

  it("CA04: excedente é 422 só com contagens, e o plano não muda", async () => {
    const who = owner("contrato");
    const before = await full(who);
    const offer = await quoted(who, SESSION, { contractedUnits: 1 });
    expect(offer).toMatchObject({ direction: "downgrade", excessUnits: 2, excessUsers: 0 });
    const reply = await patch(who, SESSION, changeBody(offer));
    expect(refused(reply, 422, "plan_limits_exceeded")).toEqual({
      code: "plan_limits_exceeded",
      excessUnits: 2,
      excessUsers: 0,
    });
    expect(await full(who)).toEqual(before);
  });

  it("redução que cabe fica agendada só depois da confirmação; subir de nível vale na hora", async () => {
    const who = owner("contrato");
    const before = await full(who);
    const offer = await quoted(who, SESSION, { contractedUnits: 3 });
    expect(offer).toMatchObject({ direction: "downgrade", excessUnits: 0 });
    const { commandId } = accepted(await patch(who, SESSION, changeBody(offer)));
    expect((await full(who)).scheduledChange).toBeNull();
    await outside(who, "confirm");
    const after = await full(who);
    expect(after).toMatchObject({
      plan: before.plan,
      contractedUnits: before.contractedUnits,
      nextBillingOn: before.nextBillingOn,
      scheduledChange: {
        commandId,
        plan: "essential",
        billingCycle: "monthly",
        contractedUnits: 3,
        effectiveOn: before.nextBillingOn,
      },
      actions: { canChangePlan: false },
    });
    // Cancelar descarta o que estava agendado.
    accepted(await patch(who, SESSION, cancelBody(after.version)));
    expect((await full(who)).scheduledChange).toBeNull();

    const up = owner("contrato");
    const more = await quoted(up, SESSION, { plan: "professional", contractedUnits: 5 });
    expect(more.direction).toBe("upgrade");
    accepted(await patch(up, SESSION, changeBody(more)));
    await outside(up, "confirm");
    expect(await consistent(up)).toMatchObject({ contractedUnits: 5, limits: { maxUnits: 5 } });
  });

  it("cotação de outra conta, inventada, velha ou vencida não contrata", async () => {
    const who = owner("contrato");
    const other = await quoted(owner("contrato"), SESSION, { contractedUnits: 3 });
    const mine = await full(who);
    const send = (quoteId: string, version = mine.version) =>
      patch(who, SESSION, changeBody({ quoteId, version }));
    refused(await send(other.quoteId), 404, "not_found");
    refused(await send(randomUUID()), 404, "not_found");
    const old = await quoted(who, SESSION, { contractedUnits: 3 });
    refused(await send(old.quoteId, mine.version + 1), 409, "subscription_stale");
    await outside(who, "bump");
    refused(await send(old.quoteId), 409, "subscription_stale");
    refused(await send(old.quoteId, mine.version + 1), 409, "quote_expired");
    const fresh = await quoted(who, SESSION, { contractedUnits: 3 });
    await outside(who, "advance", { minutes: 15 });
    refused(await patch(who, SESSION, changeBody(fresh)), 409, "quote_expired");

    // Dentro dos 15 minutos, mas o dia virou em São Paulo: o início cotado já não é o de agora.
    const late = owner("contrato");
    await outside(late, "advance", { minutes: 11 * 60 + 50 });
    const change = { plan: "professional", contractedUnits: 5 };
    const beforeMidnight = await quoted(late, SESSION, change);
    expect(beforeMidnight.effectiveOn).toBe("2026-12-21");
    await outside(late, "advance", { minutes: 11 });
    refused(await patch(late, SESSION, changeBody(beforeMidnight)), 409, "quote_expired");
    expect((await quoted(late, SESSION, change)).effectiveOn).toBe("2026-12-22");

    // Entre vínculos da mesma pessoa também não.
    const both = owner("com-orion");
    const orion = owned(OWNED_IDS.orionOfSession);
    const fromOrion = await quoted(both, orion);
    const { version } = await full(both);
    const crossed = changeBody({ quoteId: fromOrion.quoteId, version });
    refused(await patch(both, SESSION, crossed), 404, "not_found");
  });

  it("cancelar já cancela a conta; reverter só vale na confirmação e recalcula a situação", async () => {
    for (const [persona, back] of [
      ["contrato", "active"],
      ["vencida", "read_only"],
      ["atraso", "read_only"],
    ] as const) {
      const who = owner(persona);
      const before = await full(who);
      const body = { ...cancelBody(before.version), reasonText: "  Pausa no movimento  " };
      const { subscription } = accepted(await patch(who, SESSION, body));
      if (subscription.mode !== "full") throw new Error("esperava a visão completa");
      expect(subscription).toMatchObject({
        version: before.version + 1,
        accountStatus: "canceled",
        restrictionReason: null,
        paymentStatus: null,
        nextBillingOn: null,
        dataAvailableUntil: "2027-03-21",
        cancellation: {
          reason: "price",
          reasonText: "Pausa no movimento",
          requestedBy: { name: "Dono Demo" },
        },
        actions: {
          canQuote: false,
          canChangePlan: false,
          canCancel: false,
          canReverse: true,
          canRegularize: false,
          canViewInvoices: true,
          canExportFull: true,
        },
      });
      await consistent(who);
      const { version } = subscription;
      refused(await patch(who, SESSION, cancelBody(version)), 403, "account_canceled");

      const id = subscription.cancellation?.id as string;
      accepted(await patch(who, SESSION, reverseBody(version, id)));
      expect(await consistent(who)).toMatchObject({
        accountStatus: "canceled",
        actions: { canReverse: false },
      });
      await outside(who, "confirm", { action: "reverse" });
      expect(await consistent(who)).toMatchObject({
        accountStatus: back,
        restrictionReason: before.restrictionReason,
        paymentStatus: before.paymentStatus,
        plan: before.plan,
        nextBillingOn: before.nextBillingOn,
        cancellation: null,
        dataAvailableUntil: null,
      });
      // O cancelamento revertido não se repete com a mesma chave.
      refused(await patch(who, SESSION, body), 409, "subscription_stale");
    }
  });

  it("texto vazio do motivo vira nulo", async () => {
    const who = owner("contrato");
    const { version } = await full(who);
    const { subscription } = accepted(
      await patch(who, SESSION, { ...cancelBody(version), reasonText: "  " }),
    );
    expect(subscription).toMatchObject({ cancellation: { reasonText: null } });
  });

  it("cancelar derruba a troca pendente, que não volta com a mesma chave", async () => {
    const who = owner("vencida");
    const body = changeBody(await quoted(who));
    const { subscription } = accepted(await patch(who, SESSION, body));
    accepted(await patch(who, SESSION, cancelBody(subscription.version)));
    refused(await patch(who, SESSION, body), 409, "subscription_stale");
    expect(await consistent(who)).toMatchObject({ accountStatus: "canceled" });
  });

  it.each(["pendente", "atraso"])(
    "regularizar em %s: só o pagamento confirmado libera",
    async (p) => {
      const who = owner(p);
      const before = await full(who);
      const page = ok(invoicePageSchema, await get(`${SESSION.sub}/invoices`, who));
      const due = page.items.filter((item) => item.paymentStatus !== "up_to_date");
      expect(due).toHaveLength(1);
      const paid = page.items.find((item) => item.paymentStatus === "up_to_date");
      const body = (invoiceId: string) => ({
        action: "regularize",
        expectedVersion: before.version,
        clientRequestId: randomUUID(),
        invoiceId,
      });
      refused(await patch(who, SESSION, body(randomUUID())), 404, "not_found");
      refused(await patch(who, SESSION, body(paid?.id as string)), 409, "subscription_stale");
      const sent = body(due[0]?.id as string);
      const first = accepted(await patch(who, SESSION, sent));
      expect(first.nextAction).toBeNull();
      expect(first.subscription).toMatchObject({
        accountStatus: before.accountStatus,
        paymentStatus: before.paymentStatus,
        actions: { canRegularize: false },
      });
      const replay = ok(subscriptionResultSchema, await patch(who, SESSION, sent));
      expect(replay.commandId).toBe(first.commandId);
      expect(replay.nextAction).toBe(`sim-${first.commandId}`);
      await consistent(who);
      await outside(who, "confirm");
      expect(await consistent(who)).toMatchObject({
        accountStatus: "active",
        restrictionReason: null,
        paymentStatus: "up_to_date",
        actions: { canRegularize: false },
      });
    },
  );

  it("a ordem é a do servidor: corpo, chave, ação, versão, pendência e alvo", async () => {
    const who = owner("contrato");
    const { version } = await full(who);
    // Ação proibida na situação, com versão velha: 403.
    refused(await patch(who, SESSION, reverseBody(99, randomUUID())), 403, "forbidden");
    // Versão velha com alvo inexistente: 409 da versão.
    refused(
      await patch(who, SESSION, changeBody({ quoteId: randomUUID(), version: 99 })),
      409,
      "subscription_stale",
    );
    const offer = await quoted(who, SESSION, { contractedUnits: 3 });
    accepted(await patch(who, SESSION, changeBody(offer)));
    // Comando igual pendente com alvo inexistente: 409 da pendência.
    refused(
      await patch(who, SESSION, changeBody({ quoteId: randomUUID(), version: version + 1 })),
      409,
      "command_pending",
    );
    // Outra ação não espera a primeira.
    accepted(await patch(who, SESSION, cancelBody(version + 1)));
  });

  it("503 não grava nada, e a mesma chave serve depois", async () => {
    const who = owner("contrato");
    const before = await full(who);
    const body = cancelBody(before.version);
    await outside(who, "fail-next", { operation: "command" });
    refused(await patch(who, SESSION, body), 503, "service_unavailable");
    expect(await full(who)).toEqual(before);
    accepted(await patch(who, SESSION, body));
    for (const [operation, run] of [
      ["view", () => get(SESSION.sub, who)],
      ["invoices", () => get(`${SESSION.sub}/invoices`, who)],
    ] as const) {
      await outside(who, "fail-next", { operation });
      refused(await run(), 503, "service_unavailable");
      expect((await run()).status).toBe(200);
    }
  });

  it("confirmar sem nada pendente é erro do teste, não sucesso", async () => {
    const reply = await call("POST", "/__subscription/confirm", owner("contrato"), { body: {} });
    expect(reply.status).toBe(409);
  });
});

describe("corpo e consulta: a simulação aceita e recusa o mesmo que os schemas públicos", () => {
  const key = randomUUID();
  const v7 = "0190a310-0000-7000-8000-0000000000aa";
  const command = { action: "cancel", expectedVersion: 1, clientRequestId: key, reason: "price" };
  const change = { action: "changePlan", expectedVersion: 1, clientRequestId: key, quoteId: v7 };

  it("comando", async () => {
    const who = owner("contrato");
    const bodies: unknown[] = [
      command,
      { ...command, reasonText: "x".repeat(1000) },
      change,
      { ...change, action: "regularize", quoteId: undefined, invoiceId: v7 },
      { ...change, action: "reverse", quoteId: undefined, cancellationId: v7 },
      { ...command, reasonText: "x".repeat(1001) },
      { ...command, reasonText: null },
      { ...command, reason: "other-thing" },
      { ...command, reason: undefined },
      { ...command, tenantId: T1 },
      { ...command, quoteId: v7 },
      { ...command, clientRequestId: v7 },
      { ...command, clientRequestId: "abc" },
      { ...command, clientRequestId: undefined },
      { ...command, expectedVersion: 0 },
      { ...command, expectedVersion: 1.5 },
      { ...command, expectedVersion: "1" },
      { ...command, action: "delete" },
      { ...change, totalCents: 1 },
      { ...change, quoteId: "abc" },
      { ...change, quoteId: undefined },
      { ...change, action: "regularize", quoteId: undefined, invoiceId: v7, paid: true },
      { ...change, action: "regularize", quoteId: undefined, invoiceId: v7, cardNumber: "4111" },
      {},
      [],
      null,
      "texto",
    ];
    for (const body of bodies) {
      const valid = subscriptionCommandSchema.safeParse(JSON.parse(JSON.stringify(body))).success;
      const reply = await patch(who, SESSION, body);
      expect(reply.status !== 400, JSON.stringify(body)).toBe(valid);
      if (!valid) refused(reply, 400, "invalid_request");
    }
  });

  it("cotação e pedido de pacote", async () => {
    const who = owner("contrato");
    const good = { ...selection, expectedVersion: 1 };
    for (const body of [
      good,
      { ...good, billingCycle: "annual" },
      { ...good, plan: "trial" },
      { ...good, billingCycle: "weekly" },
      { ...good, contractedUnits: 0 },
      { ...good, contractedUnits: 2_147_483_648 },
      { ...good, contractedUnits: "1" },
      { ...good, expectedVersion: undefined },
      { ...good, tenantId: T1 },
      { ...good, discountCents: 500 },
      { ...good, membershipId: OWNED_IDS.orion },
    ]) {
      const valid = quoteRequestSchema.safeParse(body).success;
      expect((await quote(who, SESSION, body)).status !== 400, JSON.stringify(body)).toBe(valid);
    }
    for (const body of [
      { clientRequestId: randomUUID() },
      {},
      { clientRequestId: v7 },
      { clientRequestId: randomUUID(), unitId: U1 },
    ]) {
      const valid = fullExportRequestSchema.safeParse(body).success;
      const reply = await call("POST", SESSION.exp, who, { body });
      expect(reply.status !== 400, JSON.stringify(body)).toBe(valid);
    }
  });

  it("JSON quebrado é 400 antes da sessão, como no Fastify", async () => {
    refused(await call("PATCH", SESSION.sub, null, { raw: "{" }), 400, "invalid_request");
    refused(
      await call("POST", SESSION.exp, owner("contrato"), { raw: "" }),
      400,
      "invalid_request",
    );
  });

  it("faturas: limite, cursor opaco e parâmetro a mais", async () => {
    const who = owner("contrato");
    const url = `${SESSION.sub}/invoices`;
    for (const query of [
      "limit=1",
      "limit=100",
      "limit=0",
      "limit=101",
      "limit=x",
      "cursor=",
      "status=open",
      "limit=1&limit=2",
    ]) {
      const params = new URLSearchParams(query);
      const parsed = Object.fromEntries(
        [...new Set(params.keys())].map((name) => {
          const all = params.getAll(name);
          return [name, all.length > 1 ? all : all[0]];
        }),
      );
      const valid = invoiceQuerySchema.safeParse(parsed).success;
      expect((await get(`${url}?${query}`, who)).status, query).toBe(valid ? 200 : 400);
    }
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    for (const cursor of [
      "lixo",
      "2026-10-15_0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a41",
      encode(["2026-10-15"]),
      encode(["2026-13-01", v7]),
      encode(["2026-10-15", "abc"]),
      encode({ issuedOn: "2026-10-15", id: v7 }),
    ])
      refused(await get(`${url}?cursor=${cursor}`, who), 400, "invalid_request", cursor);
    expect((await get(`${url}?cursor=${encode(["2026-10-15", v7])}`, who)).status).toBe(200);
  });

  it("faturas em ordem decrescente, em páginas que se encaixam", async () => {
    const who = owner("contrato");
    const url = `${SESSION.sub}/invoices`;
    const first = ok(invoicePageSchema, await get(url, who));
    expect(first.items).toHaveLength(20);
    const second = ok(invoicePageSchema, await get(`${url}?cursor=${first.nextCursor}`, who));
    expect(second.items.length).toBeGreaterThan(0);
    expect(second.nextCursor).toBeNull();
    const all = ok(invoicePageSchema, await get(`${url}?limit=100`, who));
    expect([...first.items, ...second.items]).toEqual(all.items);
    const keys = all.items.map((item) => `${item.issuedOn} ${item.id}`);
    expect(keys).toEqual([...keys].sort().reverse());
    expect(new Set(all.items.map((item) => item.id)).size).toBe(all.items.length);
  });
});

const FAMILIES = [
  ["sessão completa", async () => ({ who: owner("contrato"), family: SESSION })],
  ["vínculo", async () => ({ who: noUnit(), family: owned(OWNED_IDS.orion) })],
  ["vínculo em D30", async () => ({ who: noUnit(), family: owned(OWNED_IDS.cedro) })],
] as const;

describe.each(FAMILIES)("pacote integral, %s", (_, scene) => {
  it("fila, geração e pronto, um passo por consulta; baixa um ZIP de verdade", async () => {
    const { who, family } = await scene();
    const made = ok(fullExportCreateResponseSchema, await create(who, family), 202);
    expect(made.status).toBe("queued");
    const seen = [];
    for (let i = 0; i < 4; i += 1)
      seen.push(ok(fullExportPackageSchema, await readPackage(who, family, made.id)));
    expect(seen.map((pkg) => pkg.status)).toEqual(["queued", "generating", "ready", "ready"]);
    expect(seen[0]?.parts.map((part) => [part.position, part.available, part.expiresAt])).toEqual([
      [0, false, null],
      [1, false, null],
    ]);
    const pkg = seen[3] as (typeof seen)[number];
    expect(pkg.parts.every((part) => part.available && part.expiresAt !== null)).toBe(true);

    for (const [index, part] of pkg.parts.entries()) {
      const { url } = ok(fullExportLinkResponseSchema, await link(who, family, pkg.id, part.id));
      expect(url).toMatch(
        new RegExp(`^${family.exp}/${pkg.id}/parts/${part.id}/download\\?t=[A-Za-z0-9_-]{43}$`),
      );
      const file = await open(who, url);
      expect(file.status).toBe(200);
      expect(Object.fromEntries(file.headers)).toMatchObject({
        "content-type": "application/zip",
        "content-disposition": `attachment; filename="exportacao-completa_parte-${index + 1}.zip"`,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      });
      expect(file.bytes.subarray(0, 4)).toEqual(Buffer.from("PK\u0003\u0004"));
      // Fim do diretório central, com os dois arquivos.
      const end = file.bytes.length - 22;
      expect(file.bytes.readUInt32LE(end)).toBe(0x06054b50);
      expect(file.bytes.readUInt16LE(end + 10)).toBe(2);
      for (const name of ["lancamentos.csv", "historico.csv"]) expect(file.text).toContain(name);
      // Não é de uso único.
      expect((await open(who, url)).status).toBe(200);
    }
  });

  it("a mesma chave dá um pacote só, sem contar no teto; o quarto sem desfecho é 429", async () => {
    const { who, family } = await scene();
    const key = randomUUID();
    const first = ok(fullExportCreateResponseSchema, await create(who, family, key), 202);
    ok(fullExportCreateResponseSchema, await create(who, family), 202);
    ok(fullExportCreateResponseSchema, await create(who, family), 202);
    refused(await create(who, family), 429, "rate_limited");
    const replay = ok(fullExportCreateResponseSchema, await create(who, family, key));
    expect(replay.id).toBe(first.id);
    for (let i = 0; i < 3; i += 1) await readPackage(who, family, first.id);
    ok(fullExportCreateResponseSchema, await create(who, family), 202);
  });

  it("503 com o pedido já gravado: a mesma chave retoma, sem segundo pacote", async () => {
    const { who, family } = await scene();
    const target = family === SESSION ? {} : { membershipId: family.sub.split("/")[4] };
    const key = randomUUID();
    await outside(who, "fail-next", { ...target, operation: "create" });
    refused(await create(who, family, key), 503, "service_unavailable");
    const { id } = ok(fullExportCreateResponseSchema, await create(who, family, key));
    expect(ok(fullExportCreateResponseSchema, await create(who, family, key)).id).toBe(id);
    // O recusado conta no teto uma vez só.
    ok(fullExportCreateResponseSchema, await create(who, family), 202);
    ok(fullExportCreateResponseSchema, await create(who, family), 202);
    refused(await create(who, family), 429, "rate_limited");
  });

  it("falha na geração: código, nenhuma parte e nenhum link", async () => {
    const { who, family } = await scene();
    const target = family === SESSION ? {} : { membershipId: family.sub.split("/")[4] };
    await outside(who, "fail-next", { ...target, operation: "generation" });
    const pkg = await finished(who, family);
    expect(pkg).toMatchObject({ status: "failed", errorCode: "generation_failed" });
    expect(pkg.parts.every((part) => !part.available)).toBe(true);
    refused(await link(who, family, pkg.id, partOf(pkg)), 410, "link_expired");
    // Só o pedido marcado falha.
    expect((await finished(who, family)).status).toBe("ready");
  });

  it("link novo derruba o anterior só na mesma parte; link não vale em outro lugar", async () => {
    const { who, family } = await scene();
    const a = await finished(who, family);
    const b = await finished(who, family);
    const url = async (pkg: typeof a, index: number) =>
      ok(fullExportLinkResponseSchema, await link(who, family, pkg.id, partOf(pkg, index))).url;
    const other = await url(a, 1);
    const old = await url(a, 0);
    const current = await url(a, 0);
    refused(await open(who, old), 410, "link_expired");
    expect((await open(who, current)).status).toBe(200);
    expect((await open(who, other)).status).toBe(200);
    const token = current.split("?t=")[1] as string;
    const at = (pkg: string, part: string, t = `?t=${token}`) =>
      `${family.exp}/${pkg}/parts/${part}/download${t}`;
    refused(await open(who, at(a.id, partOf(a, 1))), 410, "link_expired");
    refused(await open(who, at(b.id, partOf(b))), 410, "link_expired");
    refused(await open(who, at(a.id, partOf(b))), 404, "not_found");
    refused(await open(who, at(a.id, partOf(a), "")), 410, "link_expired");
    refused(await open(who, at(a.id, partOf(a), "?t=")), 410, "link_expired");
    refused(await open(who, at(a.id, partOf(a), `?t=${token.slice(1)}`)), 410, "link_expired");
  });

  it("o link vale uma hora e a cópia, sete dias", async () => {
    const { who, family } = await scene();
    const target = family === SESSION ? {} : { membershipId: family.sub.split("/")[4] };
    const pkg = await finished(who, family);
    const { url } = ok(fullExportLinkResponseSchema, await link(who, family, pkg.id, partOf(pkg)));
    await outside(who, "advance", { ...target, minutes: 60 });
    expect((await open(who, url)).status).toBe(200);
    await outside(who, "advance", { ...target, minutes: 1 });
    refused(await open(who, url), 410, "link_expired");
    await outside(who, "advance", { ...target, minutes: 7 * 24 * 60 });
    const late = ok(fullExportPackageSchema, await readPackage(who, family, pkg.id));
    expect(late.parts.map((part) => part.available)).toEqual([false, false]);
    refused(await link(who, family, pkg.id, partOf(pkg)), 410, "link_expired");
  });
});

/** Cada linha da matriz da C3, com o cenário que a produz. Linha nova sem cenário falha. */
const MATRIX: Record<string, () => Promise<Reply[]>> = {
  "alvo, pacote ou parte que não é da pessoa, ou geração antiga": async () => {
    const [a, b] = [owner("contrato"), owner("contrato")];
    const pkg = await finished(a, SESSION);
    const mine = await finished(b, SESSION);
    const { url } = ok(fullExportLinkResponseSchema, await link(a, SESSION, pkg.id, partOf(pkg)));
    const orion = noUnit();
    return [
      await readPackage(b, SESSION, pkg.id),
      await link(b, SESSION, pkg.id, partOf(pkg)),
      await open(b, url),
      await link(b, SESSION, mine.id, partOf(pkg)),
      await readPackage(b, SESSION, "abc"),
      await link(b, SESSION, mine.id, "abc"),
      // Pacote de Orion pelo vínculo de Cedro, da mesma pessoa.
      await readPackage(
        orion,
        owned(OWNED_IDS.cedro),
        (await finished(orion, owned(OWNED_IDS.orion))).id,
      ),
    ];
  },
  "pacote pedido pelo dono, depois de D90": async () => {
    const who = owner("cancelada");
    const pkg = await finished(who, SESSION);
    await outside(who, "pass-d90");
    return [await readPackage(who, SESSION, pkg.id), await create(who, SESSION)];
  },
  "papel perdido": async () => {
    const who = as("assinatura-gerente", `${T1}.${U1}`);
    return [await create(who, SESSION), await readPackage(who, SESSION, randomUUID())];
  },
  "contexto de empresa que não serve mais": async () => {
    const who = owner("dono-gerente");
    await outside(who, "drop", { membershipId: membershipIdFor(T1) });
    return [
      await create(who, SESSION),
      await open(who, `${SESSION.exp}/${randomUUID()}/parts/${randomUUID()}/download?t=x`),
    ];
  },
  "X-Context de outra aba, exceto no download": async () => {
    const who = owner("contrato");
    const body = { clientRequestId: randomUUID() };
    return [await call("POST", SESSION.exp, who, { body, xContext: `${T2}.all` })];
  },
  "sessão sem nenhum vínculo ativo": async () => {
    const who = noUnit();
    await outside(who, "drop", { membershipId: OWNED_IDS.orion });
    await outside(who, "drop", { membershipId: OWNED_IDS.cedro });
    return [await get(LIST, who), await get(LIST, as("restrito-sem-vinculo"))];
  },
  "chave ausente ou que não é UUID v4": async () => {
    const who = noUnit();
    const family = owned(OWNED_IDS.orion);
    return [
      await call("POST", family.exp, who, { body: {} }),
      await create(who, family, "0190a310-0000-7000-8000-0000000000aa"),
    ];
  },
  "três pedidos ainda sem desfecho": async () => {
    const who = owner("contrato");
    for (let i = 0; i < 3; i += 1) await create(who, SESSION);
    return [await create(who, SESSION)];
  },
  "sem geração disponível ou fila fora do ar; repita a mesma chave": async () => {
    const who = owner("contrato");
    await outside(who, "fail-next", { operation: "create" });
    return [await create(who, SESSION)];
  },
  "parte com available falso": async () => {
    const who = owner("contrato");
    const { id } = ok(fullExportCreateResponseSchema, await create(who, SESSION), 202);
    const pkg = ok(fullExportPackageSchema, await readPackage(who, SESSION, id));
    return [await link(who, SESSION, id, partOf(pkg))];
  },
  // Substituído, inválido e vencido estão em "pacote integral"; aqui, a cópia vencida com o link
  // ainda novo. Conta encerrada no meio do download depende de corrida e fica fora.
  "link vencido, substituído ou inválido, cópia vencida ou conta encerrada no meio": async () => {
    const who = owner("contrato");
    const pkg = await finished(who, SESSION);
    await outside(who, "advance", { minutes: 7 * 24 * 60 - 10 });
    const { url } = ok(fullExportLinkResponseSchema, await link(who, SESSION, pkg.id, partOf(pkg)));
    expect((await open(who, url)).status).toBe(200);
    await outside(who, "advance", { minutes: 10 });
    return [await open(who, url)];
  },
};

describe("matriz de erros da portabilidade (C3)", () => {
  it.each(FULL_EXPORT_ERROR_MATRIX.map((row) => [row.situation, row] as const))(
    "%s",
    async (situation, row) => {
      const run = MATRIX[situation];
      if (run === undefined) throw new Error("linha da matriz sem cenário");
      for (const reply of await run()) refused(reply, row.status, row.error.code, situation);
    },
  );
});

describe("vínculo perdido no meio", () => {
  it("sai da lista e responde 404 em tudo; o outro vínculo continua", async () => {
    const who = noUnit();
    await outside(who, "drop", { membershipId: OWNED_IDS.orion });
    await allRefused(who, owned(OWNED_IDS.orion), 404, "not_found");
    const { items } = ok(ownedSubscriptionListSchema, await get(LIST, who));
    expect(items.map((item) => item.membershipId)).toEqual([OWNED_IDS.cedro]);
    await consistent(who, owned(OWNED_IDS.cedro));
    await outside(who, "drop", { membershipId: OWNED_IDS.cedro });
    expect(ok(meSchema, await get("/api/me", who))).toMatchObject({
      access: "restricted",
      reason: "no_membership",
    });
  });

  it("sem a empresa da sessão, sobra o acesso restrito de Orion", async () => {
    const who = owner("com-orion");
    await outside(who, "drop", { membershipId: membershipIdFor(T1) });
    expect(ok(meSchema, await get("/api/me", who))).toMatchObject({
      access: "restricted",
      reason: "owner_no_unit",
    });
    await allRefused(who, SESSION, 401, null);
    await consistent(who, owned(OWNED_IDS.orionOfSession));
  });
});

describe("/api/me", () => {
  const actorOf = (role: Role): Actor => ({
    role,
    permissions: [],
    units: "all",
    panelAccess: true,
  });
  it("as ações de cada papel nunca passam das do core, e assinar é só do dono", async () => {
    const people: Array<[Role, Who]> = [
      ["owner", owner("contrato")],
      ["owner", exact("sessao-falsa-dono", `${T1}.all`)],
      ["owner", owner("d91-pronta")],
      ["manager", as("assinatura-gerente", `${T1}.${U1}`)],
      ["manager", exact("sessao-falsa-manager", `${T1}.${U1}`)],
      ["staff", as("assinatura-lancador", `${T1}.${U1}`)],
      ["staff", exact("sessao-falsa-staff", `${T1}.${U1}`)],
      ["accountant", as("assinatura-contador", `${T1}.all`)],
      ["accountant", exact("sessao-falsa-accountant", `${T1}.all`)],
    ];
    for (const [role, who] of people) {
      const me = ok(meSchema, await get("/api/me", who));
      if (me.access !== "full") throw new Error("esperava a sessão completa");
      expect(me.context.role).toBe(role);
      const real: readonly string[] = allowedActions(actorOf(role));
      expect(me.context.allowedActions.filter((action) => !real.includes(action))).toEqual([]);
      expect(me.context.allowedActions.includes("subscription:manage")).toBe(role === "owner");
    }
  });
});

describe("importações em conta que não grava", () => {
  const BATCH = "/api/imports/0190a800-0000-7000-8000-000000000002";
  const writes = (who: Who) =>
    Promise.all(
      (
        [
          ["POST", `/api/imports?kind=spreadsheet_entries&unitId=${U1}&fileName=a.xlsx`],
          ["POST", `/api/imports?kind=nfe_xml&unitId=${U1}&fileName=nota-ok.xml`],
          ["PATCH", `${BATCH}/mapping`],
          ["PATCH", `${BATCH}/rows/0`],
          ["POST", `${BATCH}/confirm`],
          ["POST", `${BATCH}/undo`],
        ] as const
      ).map(([method, url]) => call(method, url, who, { body: {} })),
    );

  it.each(["vencida", "atraso", "cancelada"])(
    "%s: lê a lista, o lote e as linhas, e toda escrita é 403 account_read_only",
    async (persona) => {
      const who = owner(persona);
      const reads = async () => [
        ok(importListResponseSchema, await get("/api/imports", who)),
        ok(importDetailResponseSchema, await get(BATCH, who)),
        ok(importRowsResponseSchema, await get(`${BATCH}/rows`, who)),
      ];
      const before = await reads();
      for (const reply of await writes(who)) refused(reply, 403, "account_read_only");
      expect(await reads()).toEqual(before);
    },
  );

  it("a permissão vem antes da situação da conta", async () => {
    const who = as("assinatura-contador-vencida", `${T1}.all`);
    for (const reply of await writes(who)) refused(reply, 403, "forbidden");
  });

  it("a conta liberada pela contratação volta a gravar", async () => {
    const who = owner("vencida");
    accepted(await patch(who, SESSION, changeBody(await quoted(who))));
    for (const reply of await writes(who)) refused(reply, 403, "account_read_only");
    await outside(who, "confirm");
    for (const reply of await writes(who)) expect(reply.text).not.toContain("account_read_only");
    await call("POST", "/__reset", null);
  });
});

describe("isolamento e reset", () => {
  it("duas sessões da mesma persona e dois vínculos da mesma sessão não se afetam", async () => {
    const [a, b] = [noUnit(), noUnit()];
    const orion = owned(OWNED_IDS.orion);
    const cedro = owned(OWNED_IDS.cedro);
    const snapshot = async (who: Who) => [
      (await get(LIST, who)).body,
      await view(who, orion),
      await view(who, cedro),
    ];
    const initial = await snapshot(b);
    const cedroBefore = await view(a, cedro);

    const { version } = await full(a, orion);
    accepted(await patch(a, orion, cancelBody(version)));
    const key = randomUUID();
    const pkg = ok(fullExportCreateResponseSchema, await create(a, orion, key), 202);
    await outside(a, "fail-next", { membershipId: OWNED_IDS.orion, operation: "view" });
    expect(await view(a, cedro)).toEqual(cedroBefore);
    refused(await get(orion.sub, a), 503, "service_unavailable");
    refused(await readPackage(a, cedro, pkg.id), 404, "not_found");
    // A mesma chave em outro vínculo ou outra sessão é outro pedido.
    expect(ok(fullExportCreateResponseSchema, await create(a, cedro, key), 202).id).not.toBe(
      pkg.id,
    );
    expect(ok(fullExportCreateResponseSchema, await create(b, orion, key), 202).id).not.toBe(
      pkg.id,
    );
    refused(await readPackage(b, orion, pkg.id), 404, "not_found");
    expect(await snapshot(b)).toEqual(initial);

    accepted(await patch(b, orion, cancelBody(version)));
    await outside(b, "drop", { membershipId: OWNED_IDS.cedro });
    expect(await full(a, orion)).toMatchObject({ accountStatus: "canceled" });

    expect((await call("POST", "/__reset", null)).status).toBe(204);
    expect(await snapshot(a)).toEqual(initial);
    expect(await snapshot(b)).toEqual(initial);
    refused(await readPackage(a, orion, pkg.id), 404, "not_found");
  });

  it("as rotas de teste exigem a sessão e o vínculo certos, e não moram em /api", async () => {
    const send = (who: Who | null, url: string, body: unknown = {}) =>
      call("POST", url, who, { body });
    expect((await send(null, "/__subscription/bump")).status).toBe(401);
    // Com mais de uma empresa, a escolha é explícita.
    expect((await send(noUnit(), "/__subscription/bump")).status).toBe(400);
    const elsewhere = { membershipId: OWNED_IDS.orionOfSession };
    expect((await send(noUnit(), "/__subscription/bump", elsewhere)).status).toBe(400);
    expect((await send(owner("contrato"), "/__subscription/outra")).status).toBe(404);
    expect((await send(owner("contrato"), "/api/__subscription/bump")).status).toBe(404);
  });
});
