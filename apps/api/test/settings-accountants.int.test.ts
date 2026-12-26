import { ACCOUNTANT_PAYROLL_NOTICE_ACTION } from "@app/core";
import { accountantListResponseSchema, accountantResponseSchema } from "@app/core/contracts";
import { createAccessRepo, createDatabase, createMemberDirectory, uuidv7 } from "@app/db";
import { hashPassword } from "better-auth/crypto";
import type { LightMyRequestResponse } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createInviteAccountant } from "../src/modules/accountants/invite-accountant";
import { type AuthHarness, seedTrial, startAuthHarness } from "./support/auth-harness";
import { ACCOUNTANTS_ROUTE_MATRIX, PERSONAS, type Persona } from "./support/route-matrix";

const PASSWORD = "senhaForte1";
const CTX = "__Secure-fr_ctx";
const BASE = "/api/settings/accountants";

let h: AuthHarness;
let ipCounter = 0;
const nextIp = () => `10.11.${Math.floor(ipCounter / 250)}.${++ipCounter % 250}`;
let emailCounter = 0;
const nextEmail = () => `contador${++emailCounter}@escritorio.com`;

interface Who {
  userId: string;
  session: string;
  ctx?: string;
}
type Member = Who & { membershipId: string; email: string };

let who: Record<Persona, Who>;
let owner: Member;
let ownerB: Member;
let manager: Member;
let managerNoPayroll: Member;
let tenantA: string;
let tenantB: string;
let unit1: string;

const admin = (sql: string, params: unknown[] = []) => h.db.admin.query(sql, params);
const row = async (sql: string, params: unknown[] = []) => (await admin(sql, params)).rows;

async function addTenant(name: string, unitNames: string[], status = "active") {
  const tenantId = uuidv7();
  await admin("insert into tenants (id, name, status) values ($1, $2, $3)", [
    tenantId,
    name,
    status,
  ]);
  await seedTrial(h.db, tenantId);
  const unitIds: string[] = [];
  for (const unitName of unitNames) {
    const id = uuidv7();
    await admin("insert into units (id, tenant_id, name) values ($1, $2, $3)", [
      id,
      tenantId,
      unitName,
    ]);
    unitIds.push(id);
  }
  return { tenantId, unitIds };
}

async function setPassword(userId: string) {
  await admin(
    `insert into accounts (id, account_id, provider_id, user_id, password)
     values ($1, $2::text, 'credential', $2::uuid, $3)`,
    [uuidv7(), userId, await hashPassword(PASSWORD)],
  );
}

async function addUser(options: { name?: string; email?: string } = {}) {
  const userId = uuidv7();
  const email = options.email ?? `pessoa${++emailCounter}@ex.com`;
  await admin("insert into users (id, name, email, email_verified) values ($1, $2, $3, true)", [
    userId,
    options.name ?? "Pessoa",
    email,
  ]);
  await setPassword(userId);
  return { userId, email };
}

interface MembershipOptions {
  role: string;
  unitIds?: string[];
  permissions?: string[];
}

async function addMembership(
  userId: string,
  tenantId: string,
  options: MembershipOptions,
): Promise<string> {
  const id = uuidv7();
  await admin(
    `insert into memberships (id, tenant_id, user_id, role, all_units, panel_access, permissions)
     values ($1, $2, $3, $4, $5, true, $6::jsonb)`,
    [
      id,
      tenantId,
      userId,
      options.role,
      options.unitIds === undefined,
      JSON.stringify(options.permissions ?? []),
    ],
  );
  for (const unitId of options.unitIds ?? []) {
    await admin(
      "insert into membership_units (id, tenant_id, membership_id, unit_id) values ($1, $2, $3, $4)",
      [uuidv7(), tenantId, id, unitId],
    );
  }
  return id;
}

async function login(email: string): Promise<string> {
  const response = await h.post(
    "/api/auth/sign-in/email",
    { email, password: PASSWORD },
    undefined,
    nextIp(),
  );
  expect(response.statusCode, response.body).toBe(200);
  return h.sessionCookie(response);
}

async function member(
  tenantId: string,
  options: MembershipOptions,
  ctx: string,
  name?: string,
): Promise<Member> {
  const user = await addUser({ name });
  const membershipId = await addMembership(user.userId, tenantId, options);
  return {
    userId: user.userId,
    email: user.email,
    session: await login(user.email),
    ctx,
    membershipId,
  };
}

function call(
  user: Who,
  method: "GET" | "POST" | "PATCH",
  url: string,
  extra: { xContext?: string | null; body?: unknown } = {},
) {
  const xContext = extra.xContext === undefined ? user.ctx : extra.xContext;
  const cookie = [user.session, user.ctx !== undefined ? `${CTX}=${user.ctx}` : ""]
    .filter(Boolean)
    .join("; ");
  return h.app.inject({
    method,
    url,
    remoteAddress: nextIp(),
    headers: {
      origin: h.origin,
      "user-agent": "vitest",
      cookie,
      ...(xContext != null ? { "x-context": xContext } : {}),
      ...(extra.body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(extra.body !== undefined ? { payload: JSON.stringify(extra.body) } : {}),
  });
}

const inviteBody = (overrides: Record<string, unknown> = {}) => ({
  name: "Contadora Teste",
  email: nextEmail(),
  acceptedPayrollNotice: true,
  ...overrides,
});

const invite = (user: Who, overrides: Record<string, unknown> = {}) =>
  call(user, "POST", BASE, { body: inviteBody(overrides) });

async function invited(user: Who, overrides: Record<string, unknown> = {}) {
  const response = await invite(user, overrides);
  expect(response.statusCode, response.body).toBe(201);
  return accountantResponseSchema.parse(response.json()).item;
}

const revoke = (user: Who, membershipId: string) =>
  call(user, "POST", `${BASE}/${membershipId}/revoke`);

const reactivate = (
  user: Who,
  membershipId: string,
  body: unknown = { acceptedPayrollNotice: true },
) => call(user, "POST", `${BASE}/${membershipId}/reactivate`, { body });

const itemOf = (response: LightMyRequestResponse) => {
  expect(response.statusCode, response.body).toBe(200);
  return accountantResponseSchema.parse(response.json()).item;
};

async function listOf(user: Who) {
  const response = await call(user, "GET", BASE);
  expect(response.statusCode, response.body).toBe(200);
  return accountantListResponseSchema.parse(response.json()).items;
}

async function userIdByEmail(email: string): Promise<string> {
  const rows = await row("select id from users where email = $1", [email]);
  expect(rows).toHaveLength(1);
  return rows[0].id;
}

const membershipRow = async (id: string) =>
  (
    await row(
      "select role, status, (deactivated_at is not null) as deactivated from memberships where id = $1",
      [id],
    )
  )[0];

const acceptances = (userId: string, tenantId = tenantA) =>
  row(
    "select actor_id, metadata from audit_log where tenant_id = $1 and action = $2 and target = $3 order by created_at, id",
    [tenantId, ACCOUNTANT_PAYROLL_NOTICE_ACTION, userId],
  );

const countOf = async (table: "users" | "memberships" | "audit_log"): Promise<number> =>
  (await row(`select count(*)::int as n from ${table}`))[0].n;

const snapshot = async () => ({
  users: await countOf("users"),
  memberships: await countOf("memberships"),
  audits: await countOf("audit_log"),
  emails: h.email.sentAccountantInvites.length,
});

beforeAll(async () => {
  h = await startAuthHarness();
  const a = await addTenant("Empresa A", ["Unidade 1", "Unidade 2"]);
  tenantA = a.tenantId;
  const [first, second] = a.unitIds as [string, string];
  unit1 = first;
  const b = await addTenant("Empresa B", ["Unidade da B"]);
  tenantB = b.tenantId;
  const c = await addTenant("Empresa C", ["Matriz"], "read_only");

  const at1 = `${tenantA}.${unit1}`;
  const restrictedUser = await h.createUser({ membership: "deactivated", password: PASSWORD });
  const staffNoPanelUser = await addUser();
  await addMembership(staffNoPanelUser.userId, tenantA, { role: "staff", unitIds: [unit1] });
  const staffNoPanelSession = await login(staffNoPanelUser.email);
  await admin("update memberships set panel_access = false where user_id = $1", [
    staffNoPanelUser.userId,
  ]);
  owner = await member(tenantA, { role: "owner" }, `${tenantA}.all`, "Dona da A");
  manager = await member(
    tenantA,
    { role: "manager", unitIds: [unit1, second], permissions: ["VER_FOLHA"] },
    at1,
  );
  managerNoPayroll = await member(tenantA, { role: "manager", unitIds: [unit1, second] }, at1);
  who = {
    owner,
    manager,
    managerNoPayroll,
    staff: await member(tenantA, { role: "staff", unitIds: [unit1] }, at1),
    accountant: await member(tenantA, { role: "accountant" }, `${tenantA}.all`),
    restricted: { userId: restrictedUser.userId, session: await login(restrictedUser.email) },
    readOnly: await member(c.tenantId, { role: "owner" }, `${c.tenantId}.all`),
    staffNoPanel: { userId: staffNoPanelUser.userId, session: staffNoPanelSession, ctx: at1 },
  };
  ownerB = await member(tenantB, { role: "owner" }, `${tenantB}.all`, "Dono da B");
}, 120_000);

afterAll(async () => {
  await h?.stop();
});

describe("matriz papel × rota do contador (RF36, RF06.CA06)", () => {
  for (const route of ACCOUNTANTS_ROUTE_MATRIX) {
    for (const persona of PERSONAS) {
      const status = route.expected[persona];
      it(`${route.name}: ${persona} recebe ${status}`, async () => {
        const response = await call(who[persona], route.method, route.url(), {
          body: route.body?.(),
        });
        expect(response.statusCode, response.body).toBe(status);
        if (status >= 400) expect(response.json()).toHaveProperty("code");
      });
    }
  }

  it("sem X-Context: 409 context_changed em todas as rotas", async () => {
    for (const route of ACCOUNTANTS_ROUTE_MATRIX) {
      const response = await call(who.owner, route.method, route.url(), {
        xContext: null,
        body: route.body?.(),
      });
      expect(response.statusCode, route.name).toBe(409);
      expect(response.json(), route.name).toEqual({ code: "context_changed" });
    }
  });

  it("cookie de contexto forjado para a empresa B: 403 context_invalid", async () => {
    const response = await call({ ...owner, ctx: `${tenantB}.all` }, "GET", BASE);
    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({ code: "context_invalid" });
  });
});

describe("convidar o contador (RF36)", () => {
  it("CA03: sem aceite responde 422 payroll_notice_required, sem vínculo, sem e-mail", async () => {
    const before = await snapshot();
    const response = await invite(owner, { acceptedPayrollNotice: false });
    expect(response.statusCode, response.body).toBe(422);
    expect(response.json()).toEqual({ code: "payroll_notice_required" });

    // E-mail de quem já tem conta: também não ganha vínculo.
    const existing = await addUser();
    const afterUser = await snapshot();
    const again = await invite(owner, { email: existing.email, acceptedPayrollNotice: false });
    expect(again.statusCode).toBe(422);
    expect(await snapshot()).toEqual(afterUser);
    expect(afterUser).toEqual({ ...before, users: before.users + 1 });
  });

  it("o aceite é um booleano, sem coerção, e o corpo não aceita campo extra: 400", async () => {
    const before = await snapshot();
    for (const overrides of [
      { acceptedPayrollNotice: "true" },
      { acceptedPayrollNotice: 1 },
      { acceptedPayrollNotice: null },
      { acceptedPayrollNotice: undefined },
      { email: "sem-arroba" },
      { name: "" },
      { role: "owner" },
    ]) {
      const response = await invite(owner, overrides);
      expect(response.statusCode, JSON.stringify(overrides)).toBe(400);
      expect(response.json()).toEqual({ code: "invalid_request" });
    }
    expect(await snapshot()).toEqual(before);
  });

  it("nome curto demais: 422 validation, sem criar usuário", async () => {
    const before = await snapshot();
    const response = await invite(owner, { name: " A " });
    expect(response.statusCode, response.body).toBe(422);
    expect(response.json()).toEqual({ code: "validation" });
    expect(await snapshot()).toEqual(before);
  });

  it("CA03: com aceite cria vínculo convidado, auditoria com data e manda um e-mail", async () => {
    const email = "com.aceite@escritorio.com";
    const sentBefore = h.email.sentAccountantInvites.length;
    const response = await invite(owner, { name: "  Carla Contadora ", email });
    expect(response.statusCode, response.body).toBe(201);
    const { item } = accountantResponseSchema.parse(response.json());
    expect(item).toEqual({
      membershipId: expect.any(String),
      name: "Carla Contadora",
      email,
      office: null,
      crc: null,
      status: "invited",
      invitedAt: new Date().toISOString(),
      payrollNoticeAcceptedAt: expect.any(String),
    });
    const userId = await userIdByEmail(email);
    expect(response.body).not.toContain(userId);
    expect(
      await row(
        `select tenant_id, user_id, role, status, all_units, panel_access, invited_by, display_name
         from memberships where id = $1`,
        [item.membershipId],
      ),
    ).toEqual([
      {
        tenant_id: tenantA,
        user_id: userId,
        role: "accountant",
        status: "invited",
        all_units: true,
        panel_access: true,
        invited_by: owner.userId,
        display_name: "Carla Contadora",
      },
    ]);
    expect(await row("select phone_e164 from users where id = $1", [userId])).toEqual([
      { phone_e164: null },
    ]);
    expect(await acceptances(userId)).toEqual([
      { actor_id: owner.userId, metadata: { payrollNoticeAcceptedAt: new Date().toISOString() } },
    ]);
    expect(h.email.sentAccountantInvites.slice(sentBefore)).toEqual([
      {
        to: email,
        tenantName: "Empresa A",
        inviterName: "Dona da A",
        loginUrl: `${h.origin}/login`,
      },
    ]);
  });

  it("o convidado entra pelo código no e-mail e o vínculo vira ativo (RF05.R8)", async () => {
    const email = nextEmail();
    const item = await invited(owner, { email });
    const session = await h.loginWithCode(email);
    const me = await h.me(session);
    expect(me.statusCode, me.body).toBe(200);
    expect(me.json().companies.map((c: { tenantId: string }) => c.tenantId)).toEqual([tenantA]);
    expect(await membershipRow(item.membershipId)).toMatchObject({ status: "active" });
  });

  it("convite neutro: e-mail novo e e-mail de usuário de outra empresa dão a mesma resposta e o mesmo texto de e-mail", async () => {
    const fresh = "neutro.aaaa@escritorio.com";
    const known = "neutro.bbbb@escritorio.com";
    const { userId: knownId } = await addUser({ name: "Nome Sigiloso", email: known });
    await admin(
      "update users set accounting_office = 'Escritório Sigiloso', crc = 'AL-999999' where id = $1",
      [knownId],
    );
    await addMembership(knownId, tenantB, { role: "accountant" });
    const sentBefore = h.email.sentAccountantInvites.length;

    const first = await invite(owner, { name: "Contador Convidado", email: fresh });
    const second = await invite(owner, { name: "Contador Convidado", email: known });
    expect([first.statusCode, second.statusCode]).toEqual([201, 201]);

    /** Tudo menos o que é de cada convite: o id, o e-mail digitado e a hora gravada pelo banco. */
    const neutral = (item: Record<string, unknown>) => {
      const { membershipId, email, payrollNoticeAcceptedAt, ...rest } = item;
      expect(typeof membershipId).toBe("string");
      expect(typeof email).toBe("string");
      expect(typeof payrollNoticeAcceptedAt).toBe("string");
      return { keys: Object.keys(item), rest };
    };
    expect(neutral(second.json().item)).toEqual(neutral(first.json().item));
    expect(Object.keys(second.json())).toEqual(Object.keys(first.json()));
    expect(second.body).not.toMatch(/Sigiloso|999999|Empresa B/);
    expect(second.body).not.toContain(knownId);

    const [mailFresh, mailKnown] = h.email.sentAccountantInvites.slice(sentBefore);
    expect(mailFresh?.to).toBe(fresh);
    expect(mailKnown?.to).toBe(known);
    expect({ ...mailKnown, to: "" }).toEqual({ ...mailFresh, to: "" });

    // A lista também não distingue os dois.
    const list = await listOf(owner);
    const listed = (email: string) => {
      const found = list.find((item) => item.email === email);
      expect(found).toBeDefined();
      return neutral(found as Record<string, unknown>);
    };
    expect(listed(known)).toEqual(listed(fresh));

    // O usuário existente é reaproveitado e não é renomeado.
    expect(await userIdByEmail(known)).toBe(knownId);
    expect(await row("select name from users where id = $1", [knownId])).toEqual([
      { name: "Nome Sigiloso" },
    ]);
  });

  it("reaproveita usuário pelo e-mail com maiúsculas e espaços", async () => {
    const { userId } = await addUser({ email: "conta@escritorio.com" });
    const item = await invited(owner, { email: " Conta@Escritorio.COM " });
    expect(item.email).toBe("conta@escritorio.com");
    expect(await row("select id from users where lower(email) = 'conta@escritorio.com'")).toEqual([
      { id: userId },
    ]);
    expect(
      await row("select id from memberships where tenant_id = $1 and user_id = $2", [
        tenantA,
        userId,
      ]),
    ).toEqual([{ id: item.membershipId }]);
    expect(h.email.sentAccountantInvites.at(-1)?.to).toBe("conta@escritorio.com");
  });

  it("409 already_member quando o e-mail já tem vínculo nesta empresa", async () => {
    const accountant = nextEmail();
    await invited(owner, { email: accountant });
    const revokedEmail = nextEmail();
    const revoked = await invited(owner, { email: revokedEmail });
    expect((await revoke(owner, revoked.membershipId)).statusCode).toBe(200);
    const before = await snapshot();

    // Contador convidado, contador revogado, gerente e o próprio dono.
    for (const email of [accountant, revokedEmail, manager.email, owner.email]) {
      const response = await invite(owner, { email });
      expect(response.statusCode, response.body).toBe(409);
      expect(response.json()).toEqual({ code: "already_member" });
    }
    expect(await snapshot()).toEqual(before);
    expect(await membershipRow(revoked.membershipId)).toMatchObject({ status: "deactivated" });
  });

  it("dois convites simultâneos do mesmo e-mail novo nunca dão 500", async () => {
    const shared = nextEmail();
    const across = await Promise.all([
      invite(owner, { email: shared }),
      invite(ownerB, { email: shared }),
    ]);
    expect(across.map((r) => r.statusCode)).toEqual([201, 201]);
    await userIdByEmail(shared);

    const twice = nextEmail();
    const same = await Promise.all([
      invite(owner, { email: twice }),
      invite(owner, { email: twice }),
    ]);
    expect(same.map((r) => r.statusCode).sort()).toEqual([201, 409]);
    const userId = await userIdByEmail(twice);
    expect(await acceptances(userId)).toHaveLength(1);
  });

  it("quem perde a corrida para criar o usuário reaproveita o que o outro criou", async () => {
    const real = createMemberDirectory(createDatabase(h.authPool));
    let winner = "";
    const inviteAccountant = createInviteAccountant({
      accountants: createAccessRepo(createDatabase(h.appPool)),
      directory: {
        async findUserIdByEmail(email) {
          const found = await real.findUserIdByEmail(email);
          // Grava o usuário entre a busca e o INSERT da transação do convite.
          if (!winner) winner = await real.createEmailUser({ name: "Contadora", email });
          return found;
        },
      },
      now: () => new Date(),
    });
    const email = nextEmail();
    const outcome = await inviteAccountant(
      {
        tenantId: tenantA,
        inviterUserId: owner.userId,
        inviter: { role: "owner", permissions: [], units: "all", panelAccess: true },
      },
      { name: "Contadora Teste", email, acceptedPayrollNotice: true },
    );
    expect(outcome).toMatchObject({ kind: "ok", value: { userId: winner, status: "invited" } });
    expect(await userIdByEmail(email)).toBe(winner);
    expect(await acceptances(winner)).toHaveLength(1);
  });

  it("falha no envio do e-mail não desfaz o convite", async () => {
    const email = "falha.envio@escritorio.com";
    h.email.failInvites = true;
    let response: LightMyRequestResponse;
    try {
      response = await invite(owner, { email, name: "Falha Sigilosa" });
    } finally {
      h.email.failInvites = false;
    }
    expect(response.statusCode, response.body).toBe(201);
    const userId = await userIdByEmail(email);
    expect(await membershipRow(response.json().item.membershipId)).toMatchObject({
      role: "accountant",
      status: "invited",
    });
    expect(await acceptances(userId)).toHaveLength(1);
    const logs = h.logLines.join("\n");
    expect(logs).toContain("falha ao enviar o convite do contador");
    expect(logs).not.toContain("falha.envio");
    expect(logs).not.toContain("Sigilosa");
  });
});

describe("lista de contadores", () => {
  it("o dono vê o e-mail; o gerente vê a mesma lista com email nulo (RF05.Obs1)", async () => {
    await invited(owner);
    const forOwner = await listOf(owner);
    expect(forOwner.length).toBeGreaterThan(0);
    for (const item of forOwner) expect(item.email).toContain("@");

    for (const reader of [manager, managerNoPayroll]) {
      const response = await call(reader, "GET", BASE);
      expect(response.statusCode, response.body).toBe(200);
      const { items } = accountantListResponseSchema.parse(response.json());
      expect(items.map((i) => i.membershipId)).toEqual(forOwner.map((i) => i.membershipId));
      for (const item of items) expect(item.email).toBeNull();
      expect(response.body).not.toContain("@");
    }
  });

  it("não leva o id de usuário de ninguém e só traz contadores", async () => {
    const response = await call(owner, "GET", BASE);
    const { items } = accountantListResponseSchema.parse(response.json());
    const members = await row("select id, user_id, role from memberships where tenant_id = $1", [
      tenantA,
    ]);
    for (const m of members) expect(response.body).not.toContain(m.user_id);
    expect(items.map((i) => i.membershipId).sort()).toEqual(
      members
        .filter((m) => m.role === "accountant")
        .map((m) => m.id)
        .sort(),
    );
  });

  it("outra empresa não vê, não revoga e não reativa o contador desta", async () => {
    const email = nextEmail();
    const item = await invited(owner, { email });
    const listB = await call(ownerB, "GET", BASE);
    expect(listB.body).not.toContain(item.membershipId);
    expect(listB.body).not.toContain(email);

    const revoked = await revoke(ownerB, item.membershipId);
    expect(revoked.statusCode).toBe(404);
    expect(revoked.json()).toEqual({ code: "not_found" });
    expect(await membershipRow(item.membershipId)).toMatchObject({ status: "invited" });

    expect((await revoke(owner, item.membershipId)).statusCode).toBe(200);
    const reactivated = await reactivate(ownerB, item.membershipId);
    expect(reactivated.statusCode).toBe(404);
    expect(await membershipRow(item.membershipId)).toMatchObject({ status: "deactivated" });
    expect(await acceptances(await userIdByEmail(email), tenantB)).toHaveLength(0);
  });
});

describe("revogar e reativar", () => {
  it("CA02: revogado some do /api/me do contador e a rota da empresa não responde 200", async () => {
    const email = nextEmail();
    const inA = await invited(owner, { email });
    const inB = await invited(ownerB, { email });
    const userId = await userIdByEmail(email);
    await setPassword(userId);
    const session = await login(email);
    const ctxA = `${tenantA}.all`;
    const ctxB = `${tenantB}.all`;
    const asA: Who = { userId, session, ctx: ctxA };
    const asB: Who = { userId, session, ctx: ctxB };
    const companyRoutes = [
      "/api/units",
      "/api/entries?from=2026-11-01&to=2026-11-30",
      "/api/entries/options",
      "/api/reports/monthly?to=2026-11-30",
      "/api/exports",
    ];
    for (const url of companyRoutes) {
      expect((await call(asA, "GET", url)).statusCode, url).toBe(200);
    }

    expect(itemOf(await revoke(owner, inA.membershipId)).status).toBe("deactivated");

    // A sessão continua (DD-51): quem perde o acesso é só a empresa que revogou.
    expect(await row("select 1 from sessions where user_id = $1", [userId])).toHaveLength(1);
    const me = await call(asA, "GET", "/api/me");
    expect(me.statusCode, me.body).toBe(200);
    expect(me.json().companies.map((c: { tenantId: string }) => c.tenantId)).toEqual([tenantB]);
    expect(me.json().context.tenantId).toBe(tenantB);
    expect(me.json().contextSource).toBe("invalid_cookie");
    for (const url of companyRoutes) {
      const stale = await call(asA, "GET", url);
      expect(stale.statusCode, url).toBe(403);
      expect(stale.json(), url).toEqual({ code: "context_invalid" });
      // Sem o cookie, só com o X-Context da empresa revogada.
      const headerOnly = await call({ userId, session }, "GET", url, { xContext: ctxA });
      expect(headerOnly.statusCode, url).toBe(409);
      expect((await call(asB, "GET", url)).statusCode, url).toBe(200);
    }

    // Sem nenhuma outra empresa: nada de empresa responde.
    expect((await revoke(ownerB, inB.membershipId)).statusCode).toBe(200);
    for (const url of companyRoutes) {
      expect((await call(asA, "GET", url)).statusCode, url).toBe(401);
      expect((await call(asB, "GET", url)).statusCode, url).toBe(401);
    }
    const alone = await call(asA, "GET", "/api/me");
    expect(alone.body).not.toContain("Empresa A");
    expect(alone.body).not.toContain("Empresa B");
  });

  it("revogar duas vezes dá o mesmo resultado e audita uma vez", async () => {
    const item = await invited(owner);
    expect(itemOf(await revoke(owner, item.membershipId)).status).toBe("deactivated");
    expect(itemOf(await revoke(owner, item.membershipId)).status).toBe("deactivated");
    expect(
      await row(
        "select actor_id from audit_log where tenant_id = $1 and action = 'member.deactivate' and target = $2",
        [tenantA, item.membershipId],
      ),
    ).toEqual([{ actor_id: owner.userId }]);
  });

  it("reativar pede aceite; com aceite volta a invited e audita", async () => {
    const email = nextEmail();
    const item = await invited(owner, { email });
    const userId = await userIdByEmail(email);
    expect((await revoke(owner, item.membershipId)).statusCode).toBe(200);
    const sent = h.email.sentAccountantInvites.length;

    const refused = await reactivate(owner, item.membershipId, { acceptedPayrollNotice: false });
    expect(refused.statusCode, refused.body).toBe(422);
    expect(refused.json()).toEqual({ code: "payroll_notice_required" });
    for (const body of [
      {},
      { acceptedPayrollNotice: "true" },
      // Quem é reativado sai do vínculo, nunca do corpo.
      { acceptedPayrollNotice: true, accountantUserId: owner.userId },
    ]) {
      const response = await reactivate(owner, item.membershipId, body);
      expect(response.statusCode, JSON.stringify(body)).toBe(400);
    }
    expect(await membershipRow(item.membershipId)).toMatchObject({ status: "deactivated" });
    expect(await acceptances(userId)).toHaveLength(1);

    expect(itemOf(await reactivate(owner, item.membershipId)).status).toBe("invited");
    expect(await membershipRow(item.membershipId)).toEqual({
      role: "accountant",
      status: "invited",
      deactivated: false,
    });
    const audits = await acceptances(userId);
    expect(audits).toHaveLength(2);
    expect(audits[1]).toEqual({
      actor_id: owner.userId,
      metadata: { payrollNoticeAcceptedAt: new Date().toISOString() },
    });

    // Reativar quem já está liberado não muda nada.
    expect(itemOf(await reactivate(owner, item.membershipId)).status).toBe("invited");
    expect(await acceptances(userId)).toHaveLength(2);
    expect(h.email.sentAccountantInvites).toHaveLength(sent);
  });

  it("revoke e reactivate com id de gerente respondem 404 e não mudam nada", async () => {
    const user = await addUser();
    const membershipId = await addMembership(user.userId, tenantA, {
      role: "manager",
      unitIds: [unit1],
    });
    const before = await countOf("audit_log");

    const revoked = await revoke(owner, membershipId);
    expect(revoked.statusCode).toBe(404);
    expect(revoked.json()).toEqual({ code: "not_found" });
    expect(await membershipRow(membershipId)).toEqual({
      role: "manager",
      status: "active",
      deactivated: false,
    });

    await admin(
      "update memberships set status = 'deactivated', deactivated_at = now() where id = $1",
      [membershipId],
    );
    const reactivated = await reactivate(owner, membershipId);
    expect(reactivated.statusCode).toBe(404);
    expect(reactivated.json()).toEqual({ code: "not_found" });
    expect(await membershipRow(membershipId)).toEqual({
      role: "manager",
      status: "deactivated",
      deactivated: true,
    });
    expect(await countOf("audit_log")).toBe(before);
  });

  it("id que não é UUID responde 404, nunca 500", async () => {
    for (const id of ["nao-e-uuid", "1", "01900000-0000-7000-8000-00000000000g", "%27"]) {
      for (const response of [await revoke(owner, id), await reactivate(owner, id)]) {
        expect(response.statusCode, id).toBe(404);
        expect(response.json()).toEqual({ code: "not_found" });
      }
    }
  });
});

describe("log (regra 9)", () => {
  it("nenhum e-mail, nome, cookie ou X-Context vai para o log", async () => {
    await invited(owner, { name: "Fulana Muito Secreta", email: "secreta.log@escritorio.com" });
    const logs = h.logLines.join("\n");
    expect(logs).not.toContain("Secreta");
    expect(logs).not.toContain("@escritorio.com");
    expect(logs).not.toContain(owner.session.split("=")[1] as string);
    expect(logs).not.toContain(`${tenantA}.all`);
  });
});
