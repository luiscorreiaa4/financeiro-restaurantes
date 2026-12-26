import { queryQuotaSchema } from "@app/core/contracts";
import { uuidv7 } from "@app/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type AuthHarness, seedTrial, startAuthHarness } from "./support/auth-harness";
import { PERSONAS, type Persona } from "./support/route-matrix";

/**
 * Cota de consultas pelo WhatsApp que o dono vê (RF21.R3, RF21.Obs1, desenho F10 C17):
 * `GET /api/usage/queries`. Só o dono (`usage:view`); a cota efetiva é a mesma do canal
 * (sobreposição da empresa ou 300) e o mês é o de `America/Sao_Paulo`, só com o que foi
 * cobrado (a reserva do canal não aparece).
 */
const PASSWORD = "senhaForte1";
const CTX = "__Secure-fr_ctx";
const URL = "/api/usage/queries";

let h: AuthHarness;
let ipCounter = 0;
const nextIp = () => `10.9.${Math.floor(ipCounter / 250)}.${++ipCounter % 250}`;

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
  extra: { xContext?: string | null; method?: "GET" | "POST" | "DELETE"; query?: string } = {},
) {
  const xContext = extra.xContext === undefined ? user.ctx : extra.xContext;
  const cookie = [user.session, user.ctx !== undefined ? `${CTX}=${user.ctx}` : ""]
    .filter(Boolean)
    .join("; ");
  return h.app.inject({
    method: extra.method ?? "GET",
    url: `${URL}${extra.query ?? ""}`,
    remoteAddress: nextIp(),
    headers: {
      origin: h.origin,
      "user-agent": "vitest",
      cookie,
      ...(xContext != null ? { "x-context": xContext } : {}),
    },
  });
}

const quotaOf = async (user: Who) => {
  const response = await call(user);
  expect(response.statusCode, response.body).toBe(200);
  return queryQuotaSchema.parse(response.json());
};

/** Empresa nova com o dono dela. */
async function freshCompany(status = "active") {
  const company = await addTenant(`Empresa ${uuidv7()}`, status);
  const owner = await member(company.tenantId, { role: "owner" }, `${company.tenantId}.all`);
  return { ...company, owner };
}

/** `count` consultas da empresa, todas criadas em `createdAt` (cada uma com a sua mensagem de origem). */
async function seedQueries(
  tenantId: string,
  userId: string,
  count: number,
  createdAt: string,
): Promise<void> {
  await admin(
    `with m as (select gen_random_uuid() as id from generate_series(1, $3::int)),
          i as (
            insert into inbound_messages (id, tenant_id, user_id, wa_message_id, type, raw, received_at)
            select id, $1, $2, 'wamid.' || id, 'text', '{}', $4::timestamptz from m
          )
     insert into whatsapp_queries (id, tenant_id, user_id, inbound_message_id, query_kind, created_at)
     select gen_random_uuid(), $1, $2, id, 'summary', $4::timestamptz from m`,
    [tenantId, userId, count, createdAt],
  );
}

/** Sobreposição de cota da empresa (a mesma tabela que a equipe edita, F10b). */
async function setQuota(tenantId: string, queries: number | null): Promise<void> {
  const staff = await h.createUser();
  await admin(
    `insert into tenant_limit_overrides (id, tenant_id, whatsapp_queries_per_month, updated_by)
     values ($1, $2, $3, $4)`,
    [uuidv7(), tenantId, queries, staff.userId],
  );
}

/** Dentro de novembro de 2026 em São Paulo (o relógio do teste está em 09/11/2026). */
const IN_MONTH = "2026-11-05T15:00:00Z";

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
 * Matriz papel × ação (RF06.CA06, RF21.Obs1): só o dono vê a cota (`usage:view`). É leitura:
 * a conta somente leitura também vê. A sessão restrita e o lançador sem painel não entram em
 * rota de empresa (401, como nas outras rotas).
 */
const EXPECTED: Readonly<Record<Persona, number>> = {
  owner: 200,
  readOnly: 200,
  manager: 403,
  managerNoPayroll: 403,
  staff: 403,
  accountant: 403,
  restricted: 401,
  staffNoPanel: 401,
};

describe("matriz papel × ação da cota de consultas (RF06.CA06)", () => {
  for (const persona of PERSONAS) {
    const status = EXPECTED[persona];
    it(`GET: ${persona} recebe ${status}`, async () => {
      const response = await call(who[persona]);
      expect(response.statusCode, response.body).toBe(status);
      // 401 vem do guard de sessão (`code` e `message`, como nas outras rotas); o resto, só `code`.
      if (status === 401) expect(response.json()).toHaveProperty("code");
      else if (status >= 400) expect(Object.keys(response.json())).toEqual(["code"]);
      else expect(queryQuotaSchema.safeParse(response.json()).success).toBe(true);
    });
  }

  it("gerente, lançador e contador recebem 403 forbidden, sem número nenhum no corpo", async () => {
    for (const persona of ["manager", "managerNoPayroll", "staff", "accountant"] as const) {
      const response = await call(who[persona]);
      expect(response.statusCode, persona).toBe(403);
      expect(response.json(), persona).toEqual({ code: "forbidden" });
    }
  });

  it("sem X-Context: 409 context_changed", async () => {
    const response = await call(who.owner, { xContext: null });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({ code: "context_changed" });
  });

  it("a rota só existe para GET: escrita não chega nela", async () => {
    for (const method of ["POST", "DELETE"] as const) {
      const response = await call(who.owner, { method });
      expect(response.statusCode, method).toBe(404);
    }
  });
});

describe("GET /api/usage/queries", () => {
  it("empresa sem consulta no mês: 0 de 300 (cota padrão do canal), sem aviso", async () => {
    const company = await freshCompany();
    expect(await quotaOf(company.owner)).toEqual({
      used: 0,
      quota: 300,
      ratioPermille: 0,
      warn: false,
    });
  });

  it("239 de 300: sem aviso; 240 de 300: aviso (RF21.R3, 80%); 300 de 300: 1000 por mil", async () => {
    const at239 = await freshCompany();
    await seedQueries(at239.tenantId, at239.owner.userId, 239, IN_MONTH);
    expect(await quotaOf(at239.owner)).toEqual({
      used: 239,
      quota: 300,
      ratioPermille: 796,
      warn: false,
    });

    const at240 = await freshCompany();
    await seedQueries(at240.tenantId, at240.owner.userId, 240, IN_MONTH);
    expect(await quotaOf(at240.owner)).toEqual({
      used: 240,
      quota: 300,
      ratioPermille: 800,
      warn: true,
    });

    const at300 = await freshCompany();
    await seedQueries(at300.tenantId, at300.owner.userId, 300, IN_MONTH);
    expect(await quotaOf(at300.owner)).toMatchObject({
      used: 300,
      quota: 300,
      ratioPermille: 1000,
      warn: true,
    });
  });

  it("a cota efetiva é a da sobreposição da empresa, a mesma que o canal usa", async () => {
    const company = await freshCompany();
    await setQuota(company.tenantId, 10);
    await seedQueries(company.tenantId, company.owner.userId, 8, IN_MONTH);
    expect(await quotaOf(company.owner)).toEqual({
      used: 8,
      quota: 10,
      ratioPermille: 800,
      warn: true,
    });
  });

  it("sobreposição sem cota própria (nula) cai no padrão de 300", async () => {
    const company = await freshCompany();
    await setQuota(company.tenantId, null);
    await seedQueries(company.tenantId, company.owner.userId, 3, IN_MONTH);
    expect(await quotaOf(company.owner)).toMatchObject({ used: 3, quota: 300, warn: false });
  });

  it("cota zerada pela equipe: esgotada, sem divisão por zero", async () => {
    const company = await freshCompany();
    await setQuota(company.tenantId, 0);
    expect(await quotaOf(company.owner)).toEqual({
      used: 0,
      quota: 0,
      ratioPermille: 1000,
      warn: true,
    });
  });

  it("o mês é o de São Paulo: 02h30 UTC de 1º/11 ainda é outubro; 03h30 UTC já é novembro", async () => {
    const company = await freshCompany();
    await seedQueries(company.tenantId, company.owner.userId, 4, "2026-11-01T02:30:00Z");
    await seedQueries(company.tenantId, company.owner.userId, 2, "2026-10-15T12:00:00Z");
    expect((await quotaOf(company.owner)).used).toBe(0);
    await seedQueries(company.tenantId, company.owner.userId, 3, "2026-11-01T03:30:00Z");
    expect((await quotaOf(company.owner)).used).toBe(3);
  });

  it("R18 L3 o primeiro instante do mês conta; o último do anterior e o primeiro do seguinte, não", async () => {
    const company = await freshCompany();
    for (const [at, used] of [
      ["2026-11-01T02:59:59.999Z", 0],
      ["2026-11-01T03:00:00.000Z", 1],
      ["2026-12-01T02:59:59.999Z", 2],
      ["2026-12-01T03:00:00.000Z", 2],
    ] as const) {
      await seedQueries(company.tenantId, company.owner.userId, 1, at);
      expect((await quotaOf(company.owner)).used, at).toBe(used);
    }
  });

  it("a virada do mês zera a contagem (30/11 às 22h em São Paulo e depois 01/12 à 00h30)", async () => {
    const company = await freshCompany();
    await seedQueries(company.tenantId, company.owner.userId, 5, "2026-11-20T12:00:00Z");
    try {
      // 1º/12 às 01h UTC ainda é 30/11 em São Paulo: continua novembro. A sessão de antes já
      // venceu com o relógio andando, então o dono entra de novo (o contexto é o mesmo).
      h.clock.advance(Date.parse("2026-12-01T01:00:00Z") - Date.now());
      const lateNovember = await member(
        company.tenantId,
        { role: "owner" },
        `${company.tenantId}.all`,
      );
      expect((await quotaOf(lateNovember)).used).toBe(5);
      // 1º/12 às 03h30 UTC já é dezembro em São Paulo: a contagem começa de novo.
      h.clock.advance(Date.parse("2026-12-01T03:30:00Z") - Date.now());
      const december = await member(company.tenantId, { role: "owner" }, `${company.tenantId}.all`);
      expect((await quotaOf(december)).used).toBe(0);
    } finally {
      h.clock.reset();
    }
  });

  it("devolve só a cota: nenhum custo, id nem dado de outra empresa no corpo", async () => {
    const company = await freshCompany();
    await seedQueries(company.tenantId, company.owner.userId, 1, IN_MONTH);
    const response = await call(company.owner);
    expect(Object.keys(response.json()).sort()).toEqual(["quota", "ratioPermille", "used", "warn"]);
    expect(response.body).not.toContain(company.tenantId);
    expect(response.body).not.toContain(company.owner.userId);
  });

  it("conta somente leitura: o dono vê a cota (leitura)", async () => {
    const company = await freshCompany("read_only");
    await seedQueries(company.tenantId, company.owner.userId, 2, IN_MONTH);
    expect(await quotaOf(company.owner)).toMatchObject({ used: 2, quota: 300 });
  });
});

describe("duas empresas: o dono de B nunca vê a cota nem o uso de A", () => {
  it("cada dono vê só o uso e a cota da própria empresa", async () => {
    const a = await freshCompany();
    const b = await freshCompany();
    await setQuota(a.tenantId, 20);
    await seedQueries(a.tenantId, a.owner.userId, 17, IN_MONTH);
    await seedQueries(b.tenantId, b.owner.userId, 4, IN_MONTH);
    expect(await quotaOf(a.owner)).toEqual({
      used: 17,
      quota: 20,
      ratioPermille: 850,
      warn: true,
    });
    expect(await quotaOf(b.owner)).toEqual({
      used: 4,
      quota: 300,
      ratioPermille: 13,
      warn: false,
    });
  });

  it("a empresa vem do contexto da sessão: X-Context de outra empresa dá 409 e nada vaza", async () => {
    const a = await freshCompany();
    const b = await freshCompany();
    await seedQueries(a.tenantId, a.owner.userId, 17, IN_MONTH);
    const response = await call(b.owner, { xContext: `${a.tenantId}.all` });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({ code: "context_changed" });
  });

  it("o dono de uma empresa não lê a cota de outra pela query string", async () => {
    const a = await freshCompany();
    const b = await freshCompany();
    await seedQueries(a.tenantId, a.owner.userId, 17, IN_MONTH);
    const response = await call(b.owner, { query: `?tenantId=${a.tenantId}` });
    expect(response.statusCode, response.body).toBe(200);
    expect(queryQuotaSchema.parse(response.json()).used).toBe(0);
  });
});
