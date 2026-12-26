import { supportAccessStateSchema } from "@app/core/contracts";
import { uuidv7 } from "@app/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type AuthHarness, seedTrial, startAuthHarness } from "./support/auth-harness";
import { PERSONAS, type Persona } from "./support/route-matrix";

/**
 * Autorização do suporte pelo dono (RF38.R3, desenho F10 C14 e C15): `GET`, `POST` (autoriza ou
 * renova por 24 h) e `DELETE` (revoga) em `/api/settings/support-access`. É a trava que decide se a
 * equipe consegue ler lançamentos de uma empresa: o teste prova também, no banco, o que o papel
 * `app_internal` enxerga depois de cada ação.
 */
const PASSWORD = "senhaForte1";
const CTX = "__Secure-fr_ctx";
const URL = "/api/settings/support-access";
const HOUR_MS = 3_600_000;
const DURATION_MS = 24 * HOUR_MS;

let h: AuthHarness;
let ipCounter = 0;
const nextIp = () => `10.8.${Math.floor(ipCounter / 250)}.${++ipCounter % 250}`;
let phoneCounter = 0;

interface Who {
  userId: string;
  session: string;
  /** Valor do `fr_ctx` e do `X-Context`; a sessão restrita não tem. */
  ctx?: string;
}

let who: Record<Persona, Who>;
let tenantA: string;

const admin = (sql: string, params: unknown[] = []) => h.db.admin.query(sql, params);

async function addTenant(name: string, status = "active") {
  const tenantId = uuidv7();
  await admin("insert into tenants (id, name, status) values ($1, $2, $3)", [
    tenantId,
    name,
    status,
  ]);
  await seedTrial(h.db, tenantId);
  const unitId = uuidv7();
  await admin(
    "insert into units (id, tenant_id, name, city, uf) values ($1, $2, 'Matriz', 'Maceió', 'AL')",
    [unitId, tenantId],
  );
  return { tenantId, unitId };
}

async function addUser(): Promise<{ userId: string; email: string }> {
  const user = await h.createUser({ password: PASSWORD });
  await admin("update memberships set status = 'deactivated' where user_id = $1", [user.userId]);
  return user;
}

async function addMembership(
  userId: string,
  tenantId: string,
  options: { role: string; unitIds?: string[]; permissions?: string[] },
): Promise<void> {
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
}

async function login(email: string): Promise<string> {
  const response = await h.post(
    "/api/auth/sign-in/email",
    { email, password: PASSWORD },
    undefined,
    nextIp(),
  );
  expect(response.statusCode).toBe(200);
  return h.sessionCookie(response);
}

async function member(
  tenantId: string,
  options: { role: string; unitIds?: string[]; permissions?: string[] },
  ctx: string,
): Promise<Who> {
  const user = await addUser();
  await addMembership(user.userId, tenantId, options);
  return { userId: user.userId, session: await login(user.email), ctx };
}

function call(
  user: Who,
  method: "GET" | "POST" | "DELETE",
  extra: {
    xContext?: string | null;
    body?: unknown;
    origin?: string;
    rawBody?: string;
  } = {},
) {
  const xContext = extra.xContext === undefined ? user.ctx : extra.xContext;
  const cookie = [user.session, user.ctx !== undefined ? `${CTX}=${user.ctx}` : ""]
    .filter(Boolean)
    .join("; ");
  const hasBody = extra.body !== undefined || extra.rawBody !== undefined;
  return h.app.inject({
    method,
    url: URL,
    remoteAddress: nextIp(),
    headers: {
      origin: extra.origin ?? h.origin,
      "user-agent": "vitest",
      cookie,
      ...(xContext != null ? { "x-context": xContext } : {}),
      ...(hasBody ? { "content-type": "application/json" } : {}),
    },
    ...(hasBody ? { payload: extra.rawBody ?? JSON.stringify(extra.body) } : {}),
  });
}

const getState = async (user: Who) => {
  const response = await call(user, "GET");
  expect(response.statusCode, response.body).toBe(200);
  return supportAccessStateSchema.parse(response.json());
};
const post = (user: Who) => call(user, "POST", { body: {} });
const del = (user: Who) => call(user, "DELETE", { body: {} });

/** Empresa nova com o dono dela e um lançamento comum (despesa sem categoria). */
async function freshCompany(status = "active") {
  const company = await addTenant(`Empresa ${uuidv7()}`, status);
  const owner = await member(company.tenantId, { role: "owner" }, `${company.tenantId}.all`);
  const entryId = uuidv7();
  await admin(
    `insert into entries (id, tenant_id, unit_id, type, occurred_on, paid_on, description,
       amount_cents, net_cents, created_by)
     values ($1, $2, $3, 'expense', '2026-10-27', '2026-10-27', 'Gás', 500, 500, $4)`,
    [entryId, company.tenantId, company.unitId, owner.userId],
  );
  return { ...company, owner, entryId };
}

const dbNow = async (): Promise<number> =>
  ((await admin("select now() as now")).rows[0].now as Date).getTime();

interface GrantRow {
  id: string;
  granted_by: string;
  created_at: Date;
  expires_at: Date;
  revoked_at: Date | null;
  revoked_by: string | null;
}

const grantsOf = async (tenantId: string): Promise<GrantRow[]> =>
  (
    await admin(
      "select * from support_access_grants where tenant_id = $1 order by created_at, id",
      [tenantId],
    )
  ).rows;

const activeGrantsOf = async (tenantId: string): Promise<GrantRow[]> =>
  (
    await admin(
      `select * from support_access_grants
        where tenant_id = $1 and revoked_at is null and expires_at > now()`,
      [tenantId],
    )
  ).rows;

/** Insere uma autorização direto no banco (conexão admin), com datas relativas ao `now()` do banco. */
async function insertGrant(
  tenantId: string,
  grantedBy: string,
  options: { expiresIn: string; revoked?: boolean; createdAgo?: string },
): Promise<string> {
  const id = uuidv7();
  await admin(
    `insert into support_access_grants (id, tenant_id, granted_by, created_at, expires_at, revoked_at, revoked_by)
     values ($1, $2, $3, now() - $4::interval, now() + $5::interval,
             case when $6::boolean then now() - interval '1 minute' end,
             case when $6::boolean then $3::uuid end)`,
    [
      id,
      tenantId,
      grantedBy,
      options.createdAgo ?? "1 hour",
      options.expiresIn,
      options.revoked === true,
    ],
  );
  return id;
}

/** Quantos lançamentos da empresa o papel `app_internal` consegue ler agora. */
async function internalReads(tenantId: string): Promise<number> {
  const { rows } = await h.db.internal.query<{ n: number }>(
    "select count(*)::int as n from entries where tenant_id = $1",
    [tenantId],
  );
  return rows[0]?.n ?? 0;
}

const auditOf = async (tenantId: string) =>
  (
    await admin(
      `select actor_id, action, target, metadata from audit_log
        where tenant_id = $1 and action like 'support_access.%' order by created_at, id`,
      [tenantId],
    )
  ).rows as Array<{
    actor_id: string;
    action: string;
    target: string | null;
    metadata: Record<string, unknown>;
  }>;

async function addStaff(): Promise<{ id: string; email: string }> {
  const id = uuidv7();
  const email = `equipe-${id}@interno.test`;
  await admin("insert into users (id, name, email, phone_e164) values ($1, 'Equipe', $2, $3)", [
    id,
    email,
    `+5511${String(980000000 + ++phoneCounter)}`,
  ]);
  return { id, email };
}

async function addView(
  tenantId: string,
  grantId: string,
  staff: { id: string },
  view: { name: string; reason: string; month: string; viewedAgo: string },
): Promise<void> {
  await admin(
    `insert into support_access_views (id, tenant_id, grant_id, staff_user_id, staff_name, reason, month, viewed_at)
     values ($1, $2, $3, $4, $5, $6, $7, now() - $8::interval)`,
    [uuidv7(), tenantId, grantId, staff.id, view.name, view.reason, view.month, view.viewedAgo],
  );
}

beforeAll(async () => {
  h = await startAuthHarness();
  const a = await addTenant("Empresa A");
  tenantA = a.tenantId;
  const c = await addTenant("Empresa C", "read_only");
  const all = `${tenantA}.all`;
  const at1 = `${tenantA}.${a.unitId}`;
  const restrictedUser = await h.createUser({ membership: "deactivated", password: PASSWORD });
  const staffNoPanelUser = await addUser();
  await addMembership(staffNoPanelUser.userId, tenantA, { role: "staff", unitIds: [a.unitId] });
  const staffNoPanelWho = {
    userId: staffNoPanelUser.userId,
    session: await login(staffNoPanelUser.email),
    ctx: at1,
  };
  await admin("update memberships set panel_access = false where user_id = $1", [
    staffNoPanelUser.userId,
  ]);

  who = {
    owner: await member(tenantA, { role: "owner" }, all),
    manager: await member(
      tenantA,
      { role: "manager", unitIds: [a.unitId], permissions: ["VER_FOLHA"] },
      at1,
    ),
    managerNoPayroll: await member(tenantA, { role: "manager", unitIds: [a.unitId] }, at1),
    staff: await member(tenantA, { role: "staff", unitIds: [a.unitId] }, at1),
    accountant: await member(tenantA, { role: "accountant" }, all),
    restricted: { userId: restrictedUser.userId, session: await login(restrictedUser.email) },
    readOnly: await member(c.tenantId, { role: "owner" }, `${c.tenantId}.all`),
    staffNoPanel: staffNoPanelWho,
  };
}, 120_000);

afterAll(async () => {
  await h?.stop();
});

/**
 * Matriz papel × ação (RF06.CA06): só o dono chega à autorização (`support:grant`). A conta
 * somente leitura lê e REVOGA (a revogação é proteção do dono), mas não autoriza. A sessão
 * restrita e o lançador sem painel não entram em rota de empresa (401, como nas outras rotas).
 */
const BLOCKED = {
  manager: 403,
  managerNoPayroll: 403,
  staff: 403,
  accountant: 403,
  restricted: 401,
  staffNoPanel: 401,
} as const;

const SUPPORT_ROUTE_MATRIX: ReadonlyArray<{
  name: string;
  method: "GET" | "POST" | "DELETE";
  expected: Readonly<Record<Persona, number>>;
}> = [
  { name: "GET", method: "GET", expected: { owner: 200, readOnly: 200, ...BLOCKED } },
  { name: "POST", method: "POST", expected: { owner: 200, readOnly: 403, ...BLOCKED } },
  { name: "DELETE", method: "DELETE", expected: { owner: 200, readOnly: 200, ...BLOCKED } },
];

describe("matriz papel × ação da autorização do suporte (RF06.CA06)", () => {
  for (const route of SUPPORT_ROUTE_MATRIX) {
    for (const persona of PERSONAS) {
      const status = route.expected[persona];
      it(`${route.name}: ${persona} recebe ${status}`, async () => {
        const response = await call(who[persona], route.method, {
          ...(route.method === "GET" ? {} : { body: {} }),
        });
        expect(response.statusCode, response.body).toBe(status);
        // 401 vem do guard de sessão (`code` e `message`, como nas outras rotas); o resto, só `code`.
        if (status === 401) expect(response.json()).toHaveProperty("code");
        else if (status >= 400) expect(Object.keys(response.json())).toEqual(["code"]);
        else expect(supportAccessStateSchema.safeParse(response.json()).success).toBe(true);
      });
    }
  }

  it("gerente, lançador e contador recebem 403 forbidden antes do corpo e sem gravar nada", async () => {
    const before = (await grantsOf(tenantA)).length;
    for (const persona of ["manager", "managerNoPayroll", "staff", "accountant"] as const) {
      for (const method of ["POST", "DELETE"] as const) {
        const response = await call(who[persona], method, {
          body: { expiresAt: "2030-01-01T00:00:00.000Z" },
        });
        expect(response.statusCode, `${persona} ${method}`).toBe(403);
        expect(response.json(), `${persona} ${method}`).toEqual({ code: "forbidden" });
      }
    }
    expect((await grantsOf(tenantA)).length).toBe(before);
    expect(await auditOf(tenantA)).toHaveLength(
      (await auditOf(tenantA)).filter((row) => row.actor_id === who.owner.userId).length,
    );
  });

  it("sem X-Context: 409 context_changed nas três ações", async () => {
    for (const method of ["GET", "POST", "DELETE"] as const) {
      const response = await call(who.owner, method, {
        xContext: null,
        ...(method === "GET" ? {} : { body: {} }),
      });
      expect(response.statusCode, method).toBe(409);
      expect(response.json(), method).toEqual({ code: "context_changed" });
    }
  });
});

describe("GET /api/settings/support-access", () => {
  it("empresa sem autorização nem acesso: grant nulo e views vazio", async () => {
    const company = await freshCompany();
    expect(await getState(company.owner)).toEqual({ grant: null, views: [] });
  });

  it("devolve a autorização só se vigente: vencida e revogada viram nulo", async () => {
    const company = await freshCompany();
    await insertGrant(company.tenantId, company.owner.userId, {
      expiresIn: "-1 minute",
      createdAgo: "2 hours",
    });
    await insertGrant(company.tenantId, company.owner.userId, {
      expiresIn: "10 hours",
      revoked: true,
    });
    expect((await getState(company.owner)).grant).toBeNull();
  });

  it("com duas vigentes (inseridas fora da rota), mostra a de maior validade", async () => {
    const company = await freshCompany();
    await insertGrant(company.tenantId, company.owner.userId, { expiresIn: "2 hours" });
    await insertGrant(company.tenantId, company.owner.userId, { expiresIn: "9 hours" });
    const [latest] = (await activeGrantsOf(company.tenantId)).sort(
      (x, y) => y.expires_at.getTime() - x.expires_at.getTime(),
    );
    const state = await getState(company.owner);
    expect(state.grant).toEqual({ expiresAt: latest?.expires_at.toISOString() });
  });

  it("views: nome da pessoa da equipe, motivo, mês e instante, do mais recente ao mais antigo", async () => {
    const company = await freshCompany();
    const grantId = await insertGrant(company.tenantId, company.owner.userId, {
      expiresIn: "10 hours",
    });
    const ana = await addStaff();
    const bia = await addStaff();
    await addView(company.tenantId, grantId, ana, {
      name: "Ana da Equipe",
      reason: "Cliente reclamou do total de outubro",
      month: "2026-10-01",
      viewedAgo: "50 minutes",
    });
    await addView(company.tenantId, grantId, bia, {
      name: "Bia do Suporte",
      reason: "Conferir a despesa de gás",
      month: "2026-09-01",
      viewedAgo: "5 minutes",
    });

    const response = await call(company.owner, "GET");
    const state = supportAccessStateSchema.parse(response.json());
    expect(state.views.map((view) => [view.staffName, view.reason, view.month])).toEqual([
      ["Bia do Suporte", "Conferir a despesa de gás", "2026-09"],
      ["Ana da Equipe", "Cliente reclamou do total de outubro", "2026-10"],
    ]);
    for (const view of state.views) {
      expect(Object.keys(view).sort()).toEqual(["month", "reason", "staffName", "viewedAt"]);
    }
    // Nada que identifique a pessoa além do nome: sem id nem e-mail.
    expect(response.body).not.toContain(ana.id);
    expect(response.body).not.toContain(bia.id);
    expect(response.body).not.toContain(ana.email);
    expect(response.body).not.toContain(bia.email);
  });

  it("views: no máximo 50, as mais recentes", async () => {
    const company = await freshCompany();
    const grantId = await insertGrant(company.tenantId, company.owner.userId, {
      expiresIn: "10 hours",
    });
    const staff = await addStaff();
    for (let i = 1; i <= 55; i++) {
      await addView(company.tenantId, grantId, staff, {
        name: "Equipe",
        reason: `motivo ${i}`,
        month: "2026-10-01",
        viewedAgo: `${i} minutes`,
      });
    }
    const { views } = await getState(company.owner);
    expect(views).toHaveLength(50);
    expect(views[0]?.reason).toBe("motivo 1");
    expect(views.at(-1)?.reason).toBe("motivo 50");
  });

  it("a trilha continua depois que a autorização vence ou é revogada", async () => {
    const company = await freshCompany();
    const grantId = await insertGrant(company.tenantId, company.owner.userId, {
      expiresIn: "-1 minute",
      createdAgo: "2 hours",
    });
    await addView(company.tenantId, grantId, await addStaff(), {
      name: "Ana da Equipe",
      reason: "Conferência",
      month: "2026-10-01",
      viewedAgo: "90 minutes",
    });
    const state = await getState(company.owner);
    expect(state.grant).toBeNull();
    expect(state.views).toHaveLength(1);
  });
});

describe("POST /api/settings/support-access", () => {
  it("autoriza por 24 h, em nome do dono autenticado, e a equipe passa a ler a empresa", async () => {
    const company = await freshCompany();
    expect(await internalReads(company.tenantId)).toBe(0);
    const before = await dbNow();
    const response = await post(company.owner);
    const after = await dbNow();
    expect(response.statusCode, response.body).toBe(200);
    const state = supportAccessStateSchema.parse(response.json());
    expect(state.views).toEqual([]);
    const expiresAt = Date.parse(state.grant?.expiresAt ?? "");
    expect(expiresAt).toBeGreaterThanOrEqual(before + DURATION_MS - 1000);
    expect(expiresAt).toBeLessThanOrEqual(after + DURATION_MS + 1000);

    const rows = await grantsOf(company.tenantId);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.granted_by).toBe(company.owner.userId);
    expect(rows[0]?.revoked_at).toBeNull();
    expect(rows[0]?.expires_at.toISOString()).toBe(state.grant?.expiresAt);
    expect(await internalReads(company.tenantId)).toBe(1);

    // O GET devolve o mesmo estado.
    expect(await getState(company.owner)).toEqual(state);
  });

  it("grava a auditoria da empresa: quem, o quê e qual autorização, sem dado pessoal", async () => {
    const company = await freshCompany();
    const state = supportAccessStateSchema.parse((await post(company.owner)).json());
    const [grant] = await grantsOf(company.tenantId);
    const audit = await auditOf(company.tenantId);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      actor_id: company.owner.userId,
      action: "support_access.grant",
      target: grant?.id,
    });
    expect(audit[0]?.metadata).toEqual({ expiresAt: state.grant?.expiresAt });
  });

  it("com autorização vigente, renova: mesma linha, nova validade de 24 h, uma só vigente", async () => {
    const company = await freshCompany();
    const id = await insertGrant(company.tenantId, company.owner.userId, { expiresIn: "1 hour" });
    const before = await dbNow();
    const response = await post(company.owner);
    const after = await dbNow();
    expect(response.statusCode, response.body).toBe(200);
    const state = supportAccessStateSchema.parse(response.json());
    const expiresAt = Date.parse(state.grant?.expiresAt ?? "");
    expect(expiresAt).toBeGreaterThanOrEqual(before + DURATION_MS - 1000);
    expect(expiresAt).toBeLessThanOrEqual(after + DURATION_MS + 1000);

    const rows = await grantsOf(company.tenantId);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe(id);
    expect(await activeGrantsOf(company.tenantId)).toHaveLength(1);
    expect((await auditOf(company.tenantId)).map((row) => row.action)).toEqual([
      "support_access.renew",
    ]);
  });

  it("autorizar e autorizar de novo: uma linha só, 'grant' e depois 'renew' na auditoria", async () => {
    const company = await freshCompany();
    expect((await post(company.owner)).statusCode).toBe(200);
    expect((await post(company.owner)).statusCode).toBe(200);
    expect(await grantsOf(company.tenantId)).toHaveLength(1);
    expect((await auditOf(company.tenantId)).map((row) => row.action)).toEqual([
      "support_access.grant",
      "support_access.renew",
    ]);
  });

  it("renovar nunca encurta: a validade não passa de 24 h e não diminui", async () => {
    const company = await freshCompany();
    // Já vale 24 h menos um instante; a renovação não pode passar de 25 h (gatilho) nem encurtar.
    const id = await insertGrant(company.tenantId, company.owner.userId, {
      expiresIn: "24 hours",
    });
    const [before] = await grantsOf(company.tenantId);
    expect((await post(company.owner)).statusCode).toBe(200);
    const [after] = await grantsOf(company.tenantId);
    expect(after?.id).toBe(id);
    expect(after?.expires_at.getTime()).toBeGreaterThanOrEqual(before?.expires_at.getTime() ?? 0);
    expect(after?.expires_at.getTime()).toBeLessThanOrEqual((await dbNow()) + DURATION_MS + 1000);
  });

  it("autorização vencida ou revogada não é renovada: nasce uma nova e a antiga fica como estava", async () => {
    const company = await freshCompany();
    const expired = await insertGrant(company.tenantId, company.owner.userId, {
      expiresIn: "-1 minute",
      createdAgo: "2 hours",
    });
    const revoked = await insertGrant(company.tenantId, company.owner.userId, {
      expiresIn: "10 hours",
      revoked: true,
    });
    const before = await grantsOf(company.tenantId);
    expect((await post(company.owner)).statusCode).toBe(200);
    const after = await grantsOf(company.tenantId);
    expect(after).toHaveLength(3);
    for (const id of [expired, revoked]) {
      expect(after.find((row) => row.id === id)).toEqual(before.find((row) => row.id === id));
    }
    expect(await activeGrantsOf(company.tenantId)).toHaveLength(1);
    expect((await auditOf(company.tenantId)).map((row) => row.action)).toEqual([
      "support_access.grant",
    ]);
  });

  it("o corpo não escolhe nada: validade, autor e empresa vindos do cliente são recusados", async () => {
    const company = await freshCompany();
    const other = await freshCompany();
    for (const body of [
      { expiresAt: "2030-01-01T00:00:00.000Z" },
      { grantedBy: other.owner.userId },
      { tenantId: other.tenantId },
    ]) {
      const response = await call(company.owner, "POST", { body });
      expect(response.statusCode, JSON.stringify(body)).toBe(400);
      expect(response.json()).toEqual({ code: "invalid_request" });
    }
    expect(await grantsOf(company.tenantId)).toEqual([]);
    expect(await grantsOf(other.tenantId)).toEqual([]);
  });

  it("Origin hostil: 403 origin_forbidden e nada é gravado", async () => {
    const company = await freshCompany();
    for (const method of ["POST", "DELETE"] as const) {
      const response = await call(company.owner, method, {
        body: {},
        origin: "https://evil.example",
      });
      expect(response.statusCode, method).toBe(403);
      expect(response.json(), method).toEqual({ code: "origin_forbidden" });
    }
    expect(await grantsOf(company.tenantId)).toEqual([]);
  });

  it("conta somente leitura: 403 account_read_only e nenhuma linha", async () => {
    const company = await freshCompany("read_only");
    const response = await post(company.owner);
    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({ code: "account_read_only" });
    expect(await grantsOf(company.tenantId)).toEqual([]);
    expect(await internalReads(company.tenantId)).toBe(0);
  });
});

describe("autorizações simultâneas (serializadas por empresa)", () => {
  it("dois POST ao mesmo tempo: uma só autorização vigente, uma linha, 'grant' e 'renew'", async () => {
    const company = await freshCompany();
    const responses = await Promise.all([post(company.owner), post(company.owner)]);
    for (const response of responses) expect(response.statusCode, response.body).toBe(200);
    expect(await grantsOf(company.tenantId)).toHaveLength(1);
    expect(await activeGrantsOf(company.tenantId)).toHaveLength(1);
    expect((await auditOf(company.tenantId)).map((row) => row.action).sort()).toEqual([
      "support_access.grant",
      "support_access.renew",
    ]);
  });

  it("determinístico: com o cadeado da empresa tomado, os dois POST esperam; ao soltar, uma só linha", async () => {
    const company = await freshCompany();
    const holder = await h.db.admin.connect();
    let posts: Array<ReturnType<typeof post>> = [];
    try {
      await holder.query("begin");
      // O primeiro pedido espera a trava do suporte e o segundo espera a assinatura, já travada pelo primeiro.
      await holder.query("select pg_advisory_xact_lock(hashtext($1))", [
        `support-access:${company.tenantId}`,
      ]);
      posts = [post(company.owner), post(company.owner)];
      let waiting = 0;
      for (let i = 0; i < 200 && waiting < 2; i++) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        const { rows } = await holder.query<{ n: number }>(
          `with first_waiter as (
             select pid from pg_locks where locktype='advisory' and not granted
               and pg_backend_pid()=any(pg_blocking_pids(pid))
           ) select count(distinct a.pid)::int as n from pg_locks a
           join first_waiter w on a.pid=w.pid or w.pid=any(pg_blocking_pids(a.pid)) where not a.granted`,
        );
        waiting = rows[0]?.n ?? 0;
      }
      expect(waiting).toBe(2);
      // Enquanto o cadeado está tomado, nada foi gravado.
      expect(await grantsOf(company.tenantId)).toEqual([]);
    } finally {
      await holder.query("commit").catch(() => undefined);
      holder.release();
    }
    for (const response of await Promise.all(posts)) {
      expect(response.statusCode, response.body).toBe(200);
    }
    expect(await grantsOf(company.tenantId)).toHaveLength(1);
    expect(await activeGrantsOf(company.tenantId)).toHaveLength(1);
    expect((await auditOf(company.tenantId)).map((row) => row.action).sort()).toEqual([
      "support_access.grant",
      "support_access.renew",
    ]);
  });
});

describe("DELETE /api/settings/support-access", () => {
  it("revoga: revoked_at e revoked_by gravados, grant nulo na resposta e a equipe perde a leitura", async () => {
    const company = await freshCompany();
    expect((await post(company.owner)).statusCode).toBe(200);
    expect(await internalReads(company.tenantId)).toBe(1);

    const response = await del(company.owner);
    expect(response.statusCode, response.body).toBe(200);
    expect(supportAccessStateSchema.parse(response.json()).grant).toBeNull();
    const [row] = await grantsOf(company.tenantId);
    expect(row?.revoked_at).not.toBeNull();
    expect(row?.revoked_by).toBe(company.owner.userId);
    expect(await activeGrantsOf(company.tenantId)).toEqual([]);
    expect(await internalReads(company.tenantId)).toBe(0);
    expect((await getState(company.owner)).grant).toBeNull();

    const audit = await auditOf(company.tenantId);
    expect(audit.map((entry) => entry.action)).toEqual([
      "support_access.grant",
      "support_access.revoke",
    ]);
    expect(audit[1]).toMatchObject({ actor_id: company.owner.userId, target: row?.id });
  });

  it("revoga TODAS as vigentes, sem filtrar por id: duas linhas vigentes, uma revogação, 0 leituras (I1)", async () => {
    const company = await freshCompany();
    await insertGrant(company.tenantId, company.owner.userId, { expiresIn: "3 hours" });
    await insertGrant(company.tenantId, company.owner.userId, { expiresIn: "20 hours" });
    expect(await activeGrantsOf(company.tenantId)).toHaveLength(2);
    expect(await internalReads(company.tenantId)).toBe(1);

    const response = await del(company.owner);
    expect(response.statusCode, response.body).toBe(200);
    expect(await activeGrantsOf(company.tenantId)).toEqual([]);
    expect((await grantsOf(company.tenantId)).every((row) => row.revoked_at !== null)).toBe(true);
    expect(await internalReads(company.tenantId)).toBe(0);
  });

  it("não mexe nas já revogadas nem nas vencidas (o gatilho recusaria reescrever a revogação)", async () => {
    const company = await freshCompany();
    const revoked = await insertGrant(company.tenantId, company.owner.userId, {
      expiresIn: "10 hours",
      revoked: true,
    });
    const expired = await insertGrant(company.tenantId, company.owner.userId, {
      expiresIn: "-1 minute",
      createdAgo: "2 hours",
    });
    await insertGrant(company.tenantId, company.owner.userId, { expiresIn: "5 hours" });
    const before = await grantsOf(company.tenantId);
    const response = await del(company.owner);
    expect(response.statusCode, response.body).toBe(200);
    const after = await grantsOf(company.tenantId);
    for (const id of [revoked, expired]) {
      expect(after.find((row) => row.id === id)).toEqual(before.find((row) => row.id === id));
    }
    expect(await activeGrantsOf(company.tenantId)).toEqual([]);
  });

  it("sem autorização vigente: 200 com o estado atual, sem trilha (idempotente)", async () => {
    const company = await freshCompany();
    const empty = await del(company.owner);
    expect(empty.statusCode, empty.body).toBe(200);
    expect(empty.json()).toEqual({ grant: null, views: [] });
    expect(await auditOf(company.tenantId)).toEqual([]);

    expect((await post(company.owner)).statusCode).toBe(200);
    expect((await del(company.owner)).statusCode).toBe(200);
    const again = await del(company.owner);
    expect(again.statusCode, again.body).toBe(200);
    expect(supportAccessStateSchema.parse(again.json()).grant).toBeNull();
    expect((await auditOf(company.tenantId)).map((row) => row.action)).toEqual([
      "support_access.grant",
      "support_access.revoke",
    ]);
  });

  it("revogar vale em conta somente leitura: a leitura da equipe fecha", async () => {
    const company = await freshCompany("read_only");
    await insertGrant(company.tenantId, company.owner.userId, { expiresIn: "10 hours" });
    expect(await internalReads(company.tenantId)).toBe(1);
    const response = await del(company.owner);
    expect(response.statusCode, response.body).toBe(200);
    expect(supportAccessStateSchema.parse(response.json()).grant).toBeNull();
    expect(await internalReads(company.tenantId)).toBe(0);
    expect((await auditOf(company.tenantId)).map((row) => row.action)).toEqual([
      "support_access.revoke",
    ]);
  });

  it("depois de revogar, autorizar de novo abre uma autorização nova", async () => {
    const company = await freshCompany();
    await post(company.owner);
    await del(company.owner);
    expect(await internalReads(company.tenantId)).toBe(0);
    expect((await post(company.owner)).statusCode).toBe(200);
    expect(await grantsOf(company.tenantId)).toHaveLength(2);
    expect(await activeGrantsOf(company.tenantId)).toHaveLength(1);
    expect(await internalReads(company.tenantId)).toBe(1);
  });
});

describe("duas empresas: o dono de B nunca vê nem altera a de A", () => {
  it("GET de B não mostra a autorização nem a trilha de A", async () => {
    const a = await freshCompany();
    const b = await freshCompany();
    const grantId = await insertGrant(a.tenantId, a.owner.userId, { expiresIn: "10 hours" });
    await addView(a.tenantId, grantId, await addStaff(), {
      name: "Ana da Equipe",
      reason: "Segredo da empresa A",
      month: "2026-10-01",
      viewedAgo: "5 minutes",
    });
    expect((await getState(a.owner)).views).toHaveLength(1);
    const response = await call(b.owner, "GET");
    expect(response.json()).toEqual({ grant: null, views: [] });
    expect(response.body).not.toContain("Segredo da empresa A");
  });

  it("DELETE de B não revoga a de A (e não deixa trilha em A nem em B)", async () => {
    const a = await freshCompany();
    const b = await freshCompany();
    await post(a.owner);
    const before = await grantsOf(a.tenantId);
    const response = await del(b.owner);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ grant: null, views: [] });
    expect(await grantsOf(a.tenantId)).toEqual(before);
    expect(await internalReads(a.tenantId)).toBe(1);
    expect((await auditOf(a.tenantId)).map((row) => row.action)).toEqual(["support_access.grant"]);
    expect(await auditOf(b.tenantId)).toEqual([]);
  });

  it("POST de B não renova a de A: cada empresa tem a sua linha, com o seu dono", async () => {
    const a = await freshCompany();
    const b = await freshCompany();
    await insertGrant(a.tenantId, a.owner.userId, { expiresIn: "1 hour" });
    const before = await grantsOf(a.tenantId);
    expect((await post(b.owner)).statusCode).toBe(200);
    expect(await grantsOf(a.tenantId)).toEqual(before);
    const [row] = await grantsOf(b.tenantId);
    expect(row?.granted_by).toBe(b.owner.userId);
    expect(await internalReads(b.tenantId)).toBe(1);
  });

  it("a empresa vem do contexto da sessão: X-Context de outra empresa dá 409 e não grava", async () => {
    const a = await freshCompany();
    const b = await freshCompany();
    for (const method of ["GET", "POST", "DELETE"] as const) {
      const response = await call(b.owner, method, {
        xContext: `${a.tenantId}.all`,
        ...(method === "GET" ? {} : { body: {} }),
      });
      expect(response.statusCode, method).toBe(409);
      expect(response.json(), method).toEqual({ code: "context_changed" });
    }
    expect(await grantsOf(a.tenantId)).toEqual([]);
    expect(await grantsOf(b.tenantId)).toEqual([]);
  });
});

describe("privacidade dos logs (regra 9)", () => {
  it("nenhuma ação registra nome da equipe, motivo, e-mail nem id interno", async () => {
    const company = await freshCompany();
    const grantId = await insertGrant(company.tenantId, company.owner.userId, {
      expiresIn: "10 hours",
    });
    const staff = await addStaff();
    await addView(company.tenantId, grantId, staff, {
      name: "Nome Sigiloso da Equipe",
      reason: "Motivo sigiloso do atendimento",
      month: "2026-10-01",
      viewedAgo: "5 minutes",
    });
    await getState(company.owner);
    await post(company.owner);
    await del(company.owner);
    const logs = h.logLines.join("\n");
    for (const secret of [
      "Nome Sigiloso da Equipe",
      "Motivo sigiloso do atendimento",
      staff.email,
      staff.id,
    ]) {
      expect(logs).not.toContain(secret);
    }
  });
});
