import { taxSettingsResponseSchema } from "@app/core/contracts";
import { uuidv7 } from "@app/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type AuthHarness, seedTrial, startAuthHarness } from "./support/auth-harness";
import { PERSONAS, type Persona, TAX_ROUTE_MATRIX } from "./support/route-matrix";

const PASSWORD = "senhaForte1";
const CTX = "__Secure-fr_ctx";
const TAX_URL = "/api/settings/tax";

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
  const channelId = uuidv7();
  await admin(
    "insert into sales_channels (id, tenant_id, name, type, status) values ($1, $2, 'Salão', 'other', 'active')",
    [channelId, tenantId],
  );
  return { tenantId, unitId, channelId };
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
  method: "GET" | "PUT",
  url: string,
  extra: {
    ctx?: string;
    xContext?: string | null;
    body?: unknown;
    origin?: string;
  } = {},
) {
  const ctx = extra.ctx ?? user.ctx;
  const xContext = extra.xContext === undefined ? ctx : extra.xContext;
  const cookie = [user.session, ctx !== undefined ? `${CTX}=${ctx}` : ""]
    .filter(Boolean)
    .join("; ");
  return h.app.inject({
    method,
    url,
    remoteAddress: nextIp(),
    headers: {
      origin: extra.origin ?? h.origin,
      "user-agent": "vitest",
      cookie,
      ...(xContext != null ? { "x-context": xContext } : {}),
      ...(extra.body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(extra.body !== undefined ? { payload: JSON.stringify(extra.body) } : {}),
  });
}

/** Empresa nova com o dono dela: cada cenário começa sem configuração nem lançamento. */
async function freshCompany(status = "active") {
  const company = await addTenant(`Empresa ${uuidv7()}`, status);
  const owner = await member(company.tenantId, { role: "owner" }, `${company.tenantId}.all`);
  return { ...company, owner };
}

async function insertRevenue(
  company: { tenantId: string; unitId: string; channelId: string; owner: Who },
  on: string,
  amountCents: number,
): Promise<void> {
  await admin(
    `insert into entries (id, tenant_id, unit_id, type, occurred_on, paid_on, description,
       amount_cents, net_cents, sales_channel_id, created_by)
     values ($1, $2, $3, 'revenue', $4, $4, 'Venda', $5, $5, $6, $7)`,
    [
      uuidv7(),
      company.tenantId,
      company.unitId,
      on,
      amountCents,
      company.channelId,
      company.owner.userId,
    ],
  );
}

/**
 * Dia `day` do mês corrente (`offset` = 0) ou de outro mês, no relógio do harness (só `Date` é
 * falso, parado em `START`) e no fuso padrão do produto: os testes não dependem do calendário real.
 */
function monthDate(offset: number, day = 1): string {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(
    new Date(),
  );
  const total = Number(today.slice(0, 4)) * 12 + (Number(today.slice(5, 7)) - 1) + offset;
  const month = String((total % 12) + 1).padStart(2, "0");
  return `${Math.floor(total / 12)}-${month}-${String(day).padStart(2, "0")}`;
}

const auditOf = async (tenantId: string) =>
  (
    await admin(
      "select metadata from audit_log where tenant_id = $1 and action = 'tax_settings_changed' order by created_at",
      [tenantId],
    )
  ).rows as Array<{ metadata: Record<string, unknown> }>;

const putTax = (user: Who, body: unknown, extra: { origin?: string } = {}) =>
  call(user, "PUT", TAX_URL, { body, ...extra });

const getTax = async (user: Who) => {
  const response = await call(user, "GET", TAX_URL);
  expect(response.statusCode, response.body).toBe(200);
  return taxSettingsResponseSchema.parse(response.json());
};

const meiFrom = (validFrom: string, enabled = true) => ({
  enabled,
  regime: "mei",
  validFrom,
  params: {},
});

const taxRowsOf = async (tenantId: string) =>
  (
    await admin(
      "select valid_from::text as valid_from, enabled, regime, params from tax_settings where tenant_id = $1 order by valid_from",
      [tenantId],
    )
  ).rows;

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

describe("matriz papel × rota do imposto estimado (RF39.R1, RF06.CA06)", () => {
  for (const route of TAX_ROUTE_MATRIX) {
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

  it("a matriz não gravou nada na empresa A", async () => {
    expect(await taxRowsOf(tenantA)).toEqual([]);
  });

  it("gerente com VER_FOLHA, lançador e contador recebem 403 mesmo com corpo inválido", async () => {
    for (const persona of ["manager", "managerNoPayroll", "staff", "accountant"] as const) {
      const response = await putTax(who[persona], { lixo: true });
      expect(response.statusCode, persona).toBe(403);
      expect(response.json(), persona).toEqual({ code: "forbidden" });
    }
  });

  it("sem X-Context: 409 context_changed", async () => {
    for (const route of TAX_ROUTE_MATRIX) {
      const response = await call(who.owner, route.method, route.url(), {
        xContext: null,
        body: route.body?.(),
      });
      expect(response.statusCode, route.name).toBe(409);
      expect(response.json(), route.name).toEqual({ code: "context_changed" });
    }
  });
});

describe("GET /api/settings/tax", () => {
  it("empresa sem configuração: desligado, sem período e com os parâmetros exigidos", async () => {
    const company = await freshCompany();
    const settings = await getTax(company.owner);
    expect(settings).toEqual({
      enabled: false,
      current: null,
      periods: [],
      requiredParams: {
        mei: [],
        simples_nacional: ["rbt12Cents"],
        lucro_presumido: [],
        lucro_real: ["creditsCents"],
      },
      historyComplete: false,
    });
  });

  it("historyComplete vem do histórico de receita da empresa inteira", async () => {
    const company = await freshCompany();
    // A receita mais antiga é anterior ao 1º dia do mês M-12 do mês corrente.
    await insertRevenue(company, monthDate(-20, 10), 100_000);
    expect((await getTax(company.owner)).historyComplete).toBe(true);
    const recent = await freshCompany();
    await insertRevenue(recent, monthDate(-2, 10), 100_000);
    expect((await getTax(recent.owner)).historyComplete).toBe(false);
  });

  it("lançamento na lixeira não completa o histórico", async () => {
    const company = await freshCompany();
    await insertRevenue(company, monthDate(-20, 10), 100_000);
    await admin("update entries set deleted_at = now() where tenant_id = $1", [company.tenantId]);
    expect((await getTax(company.owner)).historyComplete).toBe(false);
  });
});

describe("PUT /api/settings/tax", () => {
  it("CA04: ativar Simples sem rbt12 com histórico incompleto → 422 missing ['rbt12Cents']", async () => {
    const company = await freshCompany();
    const response = await putTax(company.owner, {
      enabled: true,
      regime: "simples_nacional",
      validFrom: "2026-01-01",
      params: {},
    });
    expect(response.statusCode, response.body).toBe(422);
    expect(response.json()).toEqual({
      code: "tax_settings_invalid",
      reason: "params_missing",
      missing: ["rbt12Cents"],
    });
    expect(await taxRowsOf(company.tenantId)).toEqual([]);
    expect(await auditOf(company.tenantId)).toEqual([]);
  });

  it("ativar Simples sem rbt12 com histórico completo é aceito", async () => {
    const company = await freshCompany();
    await insertRevenue(company, "2024-12-10", 100_000);
    const response = await putTax(company.owner, {
      enabled: true,
      regime: "simples_nacional",
      validFrom: "2026-01-01",
      params: {},
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(taxSettingsResponseSchema.parse(response.json())).toMatchObject({
      enabled: true,
      current: { validFrom: "2026-01-01", regime: "simples_nacional" },
    });
  });

  it("histórico avaliado no mês de validFrom: a receita mais antiga completa os 12 meses de um mês mais novo, não de um mais velho", async () => {
    const company = await freshCompany();
    // Receita 20 meses atrás: completa quem começa 6 meses atrás, não quem começa 9 meses atrás.
    await insertRevenue(company, monthDate(-20, 10), 100_000);
    const body = (validFrom: string) => ({
      enabled: true,
      regime: "simples_nacional",
      validFrom,
      params: {},
    });
    const early = await putTax(company.owner, body(monthDate(-9)));
    expect(early.statusCode, early.body).toBe(422);
    const late = await putTax(company.owner, body(monthDate(-6)));
    expect(late.statusCode, late.body).toBe(200);
  });

  it("Lucro Real sem créditos: 422 missing ['creditsCents']; com 0 é aceito", async () => {
    const company = await freshCompany();
    const body = (params: Record<string, number>) => ({
      enabled: true,
      regime: "lucro_real",
      validFrom: "2026-01-01",
      params,
    });
    const missing = await putTax(company.owner, body({}));
    expect(missing.statusCode).toBe(422);
    expect(missing.json()).toEqual({
      code: "tax_settings_invalid",
      reason: "params_missing",
      missing: ["creditsCents"],
    });
    const zero = await putTax(company.owner, body({ creditsCents: 0 }));
    expect(zero.statusCode, zero.body).toBe(200);
  });

  it("ativar com 'não sei': 422 regime_required, sem missing e sem gravar", async () => {
    const company = await freshCompany();
    const response = await putTax(company.owner, {
      enabled: true,
      regime: "not_sure",
      validFrom: "2026-01-01",
      params: {},
    });
    expect(response.statusCode).toBe(422);
    expect(response.json()).toEqual({ code: "tax_settings_invalid", reason: "regime_required" });
    expect(await taxRowsOf(company.tenantId)).toEqual([]);
  });

  it("corpo fora do contrato: 400 invalid_request (dia que não é 1, campo a mais, tenantId, parâmetro estranho)", async () => {
    const company = await freshCompany();
    const bad = [
      { ...meiFrom("2026-01-15") },
      { ...meiFrom("2026-01-01"), tenantId: tenantA },
      { ...meiFrom("2026-01-01"), clientRequestId: crypto.randomUUID() },
      { ...meiFrom("2026-01-01"), params: { other: 1 } },
      { ...meiFrom("2026-01-01"), params: { rbt12Cents: -1 } },
      { ...meiFrom("2026-01-01"), params: { rbt12Cents: 1.5 } },
      { ...meiFrom("2026-01-01"), regime: "outro" },
      { enabled: true },
    ];
    for (const body of bad) {
      const response = await putTax(company.owner, body);
      expect(response.statusCode, JSON.stringify(body)).toBe(400);
      expect(response.json()).toEqual({ code: "invalid_request" });
    }
    expect(await taxRowsOf(company.tenantId)).toEqual([]);
  });

  it("responde com o mesmo corpo do GET relido, pelo contrato", async () => {
    const company = await freshCompany();
    const put = await putTax(company.owner, meiFrom("2026-01-01"));
    expect(put.statusCode, put.body).toBe(200);
    const parsed = taxSettingsResponseSchema.parse(put.json());
    expect(parsed).toEqual(await getTax(company.owner));
    expect(parsed).toMatchObject({
      enabled: true,
      current: { validFrom: "2026-01-01", regime: "mei", params: {} },
      periods: [{ validFrom: "2026-01-01", regime: "mei", params: {} }],
    });
  });

  it("PUT repetido é idempotente: uma linha só e o mesmo resultado", async () => {
    const company = await freshCompany();
    const first = await putTax(company.owner, meiFrom("2026-01-01"));
    const second = await putTax(company.owner, meiFrom("2026-01-01"));
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual(first.json());
    expect(await taxRowsOf(company.tenantId)).toHaveLength(1);
  });

  it("RF39.R8: grava auditoria tax_settings_changed com antes/depois e o autor", async () => {
    const company = await freshCompany();
    await putTax(company.owner, {
      enabled: true,
      regime: "lucro_real",
      validFrom: "2026-01-01",
      params: { creditsCents: 5000 },
    });
    await putTax(company.owner, {
      enabled: true,
      regime: "lucro_real",
      validFrom: "2026-01-01",
      params: { creditsCents: 9000 },
    });
    const audit = await admin(
      `select actor_id, target, metadata from audit_log
       where tenant_id = $1 and action = 'tax_settings_changed' order by created_at`,
      [company.tenantId],
    );
    expect(audit.rows).toHaveLength(2);
    expect(audit.rows[0]).toMatchObject({
      actor_id: company.owner.userId,
      target: "2026-01-01",
      metadata: {
        validFrom: "2026-01-01",
        before: null,
        after: { enabled: true, regime: "lucro_real", params: { creditsCents: 5000 } },
      },
    });
    expect(audit.rows[1].metadata).toEqual({
      validFrom: "2026-01-01",
      before: { enabled: true, regime: "lucro_real", params: { creditsCents: 5000 } },
      after: { enabled: true, regime: "lucro_real", params: { creditsCents: 9000 } },
    });
  });

  it("o RBT12 informado nunca vai para o log", async () => {
    const company = await freshCompany();
    const response = await putTax(company.owner, {
      enabled: true,
      regime: "simples_nacional",
      validFrom: "2026-01-01",
      params: { rbt12Cents: 987_654_321 },
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(h.logLines.join("\n")).not.toContain("987654321");
  });

  it("o RBT12 informado também não vai para o log quando o PUT é recusado (422)", async () => {
    const company = await freshCompany();
    for (const body of [
      // Parâmetro que falta (Lucro Real pede créditos) e vigência fora do limite.
      {
        enabled: true,
        regime: "lucro_real",
        validFrom: "2026-01-01",
        params: { rbt12Cents: 987_654_322 },
      },
      {
        enabled: true,
        regime: "simples_nacional",
        validFrom: "2099-01-01",
        params: { rbt12Cents: 987_654_322 },
      },
    ]) {
      const response = await putTax(company.owner, body);
      expect(response.statusCode, response.body).toBe(422);
      expect(response.body).not.toContain("987654322");
    }
    expect(h.logLines.join("\n")).not.toContain("987654322");
    expect(await auditOf(company.tenantId)).toEqual([]);
  });

  it("desligar grava auditoria com antes (ligado) e depois (desligado)", async () => {
    const company = await freshCompany();
    const start = monthDate(0);
    expect((await putTax(company.owner, meiFrom(start))).statusCode).toBe(200);
    expect((await putTax(company.owner, meiFrom(start, false))).statusCode).toBe(200);
    const audit = await auditOf(company.tenantId);
    expect(audit).toHaveLength(2);
    expect(audit[1]?.metadata).toEqual({
      validFrom: start,
      before: { enabled: true, regime: "mei", params: {} },
      after: { enabled: false, regime: "mei", params: {} },
    });
  });

  it("desligar some a estimativa no summary; ligar a traz de volta", async () => {
    const company = await freshCompany();
    await insertRevenue(company, "2026-11-05", 1_000_000);
    const summary = async () => {
      const response = await call(
        company.owner,
        "GET",
        "/api/reports/summary?from=2026-11-01&to=2026-11-30&compare=none",
      );
      expect(response.statusCode, response.body).toBe(200);
      return response;
    };
    expect((await putTax(company.owner, meiFrom("2026-01-01"))).statusCode).toBe(200);
    const on = await summary();
    expect("estimatedTax" in (on.json() as object)).toBe(true);
    expect((on.json() as { estimatedTax: { amountCents: number } }).estimatedTax.amountCents).toBe(
      8205,
    );

    // Desligar grava enabled = false na linha do mês escolhido, que vira a mais recente.
    const off = await putTax(company.owner, meiFrom("2026-11-01", false));
    expect(off.statusCode, off.body).toBe(200);
    expect(taxSettingsResponseSchema.parse(off.json()).enabled).toBe(false);
    const hidden = await summary();
    expect("estimatedTax" in (hidden.json() as object)).toBe(false);
    expect(hidden.body).not.toContain("estimatedTax");

    expect((await putTax(company.owner, meiFrom("2026-11-01", true))).statusCode).toBe(200);
    expect("estimatedTax" in ((await summary()).json() as object)).toBe(true);
  });

  it("RF39.R2: troca de regime a partir de mês novo cria período novo; o mês anterior mantém o antigo", async () => {
    const company = await freshCompany();
    await insertRevenue(company, "2026-10-05", 1_000_000);
    await insertRevenue(company, "2026-11-05", 1_000_000);
    expect((await putTax(company.owner, meiFrom("2026-01-01"))).statusCode).toBe(200);
    const swap = await putTax(company.owner, {
      enabled: true,
      regime: "lucro_presumido",
      validFrom: "2026-11-01",
      params: {},
    });
    expect(swap.statusCode, swap.body).toBe(200);

    const settings = taxSettingsResponseSchema.parse(swap.json());
    expect(settings.periods.map((p) => [p.validFrom, p.regime])).toEqual([
      ["2026-01-01", "mei"],
      ["2026-11-01", "lucro_presumido"],
    ]);
    expect(settings.current).toMatchObject({ validFrom: "2026-11-01", regime: "lucro_presumido" });
    expect((await taxRowsOf(company.tenantId)).map((row) => row.regime)).toEqual([
      "mei",
      "lucro_presumido",
    ]);

    const monthTax = async (month: string, last: string) => {
      const response = await call(
        company.owner,
        "GET",
        `/api/reports/summary?from=${month}-01&to=${month}-${last}&compare=none`,
      );
      expect(response.statusCode, response.body).toBe(200);
      return (
        response.json() as {
          estimatedTax: { regime: string; amountCents: number; months: { regime: string }[] };
        }
      ).estimatedTax;
    };
    const october = await monthTax("2026-10", "31");
    expect(october).toMatchObject({ regime: "mei", amountCents: 8205 });
    const november = await monthTax("2026-11", "30");
    expect(november).toMatchObject({ regime: "lucro_presumido" });
    expect(november.amountCents).toBe(59_300);
  });

  it("'não sei' desligado é aceito e o GET seguinte responde 200 com as cinco escolhas no contrato", async () => {
    const company = await freshCompany();
    const put = await putTax(company.owner, {
      enabled: false,
      regime: "not_sure",
      validFrom: "2026-01-01",
      params: {},
    });
    expect(put.statusCode, put.body).toBe(200);
    const settings = await getTax(company.owner);
    expect(settings).toMatchObject({
      enabled: false,
      current: { validFrom: "2026-01-01", regime: "not_sure", params: {} },
      periods: [{ validFrom: "2026-01-01", regime: "not_sure", params: {} }],
    });
  });

  it("conta somente leitura: PUT recusa 403 account_read_only e não grava; o GET lê", async () => {
    const company = await freshCompany("read_only");
    const put = await putTax(company.owner, meiFrom("2026-01-01"));
    expect(put.statusCode).toBe(403);
    expect(put.json()).toEqual({ code: "account_read_only" });
    expect(await taxRowsOf(company.tenantId)).toEqual([]);
    expect((await getTax(company.owner)).enabled).toBe(false);
  });

  it("Origin hostil: 403 origin_forbidden e nada é gravado", async () => {
    const company = await freshCompany();
    const response = await putTax(company.owner, meiFrom("2026-01-01"), {
      origin: "https://evil.example",
    });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({ code: "origin_forbidden" });
    expect(await taxRowsOf(company.tenantId)).toEqual([]);
  });

  it("duas empresas: cada dono só vê e altera a própria configuração", async () => {
    const one = await freshCompany();
    const two = await freshCompany();
    expect((await putTax(one.owner, meiFrom("2026-01-01"))).statusCode).toBe(200);
    expect((await getTax(two.owner)).current).toBeNull();

    const other = await putTax(two.owner, {
      enabled: true,
      regime: "lucro_real",
      validFrom: "2026-01-01",
      params: { creditsCents: 100 },
    });
    expect(other.statusCode, other.body).toBe(200);
    expect((await getTax(one.owner)).current).toMatchObject({ regime: "mei" });
    expect((await getTax(two.owner)).current).toMatchObject({
      regime: "lucro_real",
      params: { creditsCents: 100 },
    });

    // Cookie de contexto da outra empresa: recusado, sem dado.
    const forged = await call(one.owner, "GET", TAX_URL, { ctx: `${two.tenantId}.all` });
    expect(forged.statusCode).toBe(403);
    expect(forged.json()).toEqual({ code: "context_invalid" });
    // O histórico de receita de uma não completa a outra.
    await insertRevenue(one, "2024-01-10", 100_000);
    expect((await getTax(one.owner)).historyComplete).toBe(true);
    expect((await getTax(two.owner)).historyComplete).toBe(false);
  });
});

describe("PUT /api/settings/tax: vigência (C1, I1)", () => {
  const presumido = (validFrom: string, enabled = true) => ({
    enabled,
    regime: "lucro_presumido",
    validFrom,
    params: {},
  });
  const summaryOf = (user: Who) => {
    const month = monthDate(0).slice(0, 7);
    return call(user, "GET", `/api/reports/summary?from=${month}-01&to=${month}-28&compare=none`);
  };

  it("C1: linha legada do cadastro (dia 14, desligada) + PUT ligando no dia 1 do mês: o GET vem ligado no dia 1", async () => {
    const company = await freshCompany();
    await admin(
      `insert into tax_settings (id, tenant_id, valid_from, enabled, regime, params, created_by)
       values ($1, $2, $3, false, 'simples_nacional', '{}'::jsonb, $4)`,
      [uuidv7(), company.tenantId, monthDate(0, 14), company.owner.userId],
    );
    const put = await putTax(company.owner, {
      enabled: true,
      regime: "simples_nacional",
      validFrom: monthDate(0),
      params: { rbt12Cents: 24_000_000 },
    });
    expect(put.statusCode, put.body).toBe(200);
    const settings = await getTax(company.owner);
    expect(settings.enabled).toBe(true);
    expect(settings.current).toMatchObject({ validFrom: monthDate(0), regime: "simples_nacional" });
    expect(settings.periods).toHaveLength(1);
    expect(await taxRowsOf(company.tenantId)).toHaveLength(1);
    expect((await auditOf(company.tenantId))[0]?.metadata).toMatchObject({
      previousValidFrom: monthDate(0, 14),
      before: { enabled: false, regime: "simples_nacional", params: {} },
      after: { enabled: true },
    });
    expect("estimatedTax" in ((await summaryOf(company.owner)).json() as object)).toBe(true);
  });

  it("I1: com Presumido agendado para daqui a 2 meses, desligar com o mês corrente é 422 e nada é gravado nem auditado", async () => {
    const company = await freshCompany();
    expect((await putTax(company.owner, presumido(monthDate(0)))).statusCode).toBe(200);
    expect((await putTax(company.owner, presumido(monthDate(2)))).statusCode).toBe(200);
    expect((await getTax(company.owner)).current?.validFrom).toBe(monthDate(2));
    const rows = await taxRowsOf(company.tenantId);
    const audits = (await auditOf(company.tenantId)).length;

    const refused = await putTax(company.owner, presumido(monthDate(0), false));
    expect(refused.statusCode, refused.body).toBe(422);
    expect(refused.json()).toEqual({ code: "tax_settings_invalid", reason: "valid_from_invalid" });
    expect(await taxRowsOf(company.tenantId)).toEqual(rows);
    expect((await auditOf(company.tenantId)).length).toBe(audits);
    expect((await getTax(company.owner)).enabled).toBe(true);

    // Estimativa ligada hoje (a linha do mês corrente vale); desligar pelo mês da linha mais recente.
    expect("estimatedTax" in ((await summaryOf(company.owner)).json() as object)).toBe(true);
    const off = await putTax(company.owner, presumido(monthDate(2), false));
    expect(off.statusCode, off.body).toBe(200);
    expect(taxSettingsResponseSchema.parse(off.json()).enabled).toBe(false);
    const hidden = await summaryOf(company.owner);
    expect("estimatedTax" in (hidden.json() as object)).toBe(false);
  });

  it("I1: corrigir regime e parâmetros de um período antigo, sem mudar o liga/desliga, passa e altera só aquela linha", async () => {
    const company = await freshCompany();
    expect((await putTax(company.owner, meiFrom(monthDate(-10)))).statusCode).toBe(200);
    expect((await putTax(company.owner, presumido(monthDate(0)))).statusCode).toBe(200);
    const fix = await putTax(company.owner, {
      enabled: true,
      regime: "lucro_real",
      validFrom: monthDate(-10),
      params: { creditsCents: 700 },
    });
    expect(fix.statusCode, fix.body).toBe(200);
    expect(taxSettingsResponseSchema.parse(fix.json())).toMatchObject({
      enabled: true,
      current: { validFrom: monthDate(0), regime: "lucro_presumido" },
      periods: [
        { validFrom: monthDate(-10), regime: "lucro_real", params: { creditsCents: 700 } },
        { validFrom: monthDate(0), regime: "lucro_presumido" },
      ],
    });
    expect((await auditOf(company.tenantId)).at(-1)?.metadata).toEqual({
      validFrom: monthDate(-10),
      before: { enabled: true, regime: "mei", params: {} },
      after: { enabled: true, regime: "lucro_real", params: { creditsCents: 700 } },
    });
  });

  it("I1: vigência além de 12 meses à frente é 422 (2099 incluído); 12 meses à frente é aceito", async () => {
    const company = await freshCompany();
    const far = await putTax(company.owner, presumido("2099-01-01"));
    expect(far.statusCode, far.body).toBe(422);
    expect(far.json()).toEqual({ code: "tax_settings_invalid", reason: "valid_from_invalid" });
    const tooFar = await putTax(company.owner, presumido(monthDate(13)));
    expect(tooFar.statusCode, tooFar.body).toBe(422);
    expect(await taxRowsOf(company.tenantId)).toEqual([]);
    expect(await auditOf(company.tenantId)).toEqual([]);
    const edge = await putTax(company.owner, presumido(monthDate(12)));
    expect(edge.statusCode, edge.body).toBe(200);
  });
});
