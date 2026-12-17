import { supportEntriesSchema } from "@app/core/contracts";
import { createDatabase, createSupportEntriesReader, uuidv7 } from "@app/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type AuthHarness, ORIGIN, SECOND, startAuthHarness } from "./support/auth-harness";
import { cookieJar, totp } from "./support/second-factor";

/**
 * Leitura de lançamentos pela equipe (RF38.R3, desenho F10 C14): só com autorização vigente do
 * dono, sem categoria sensível, com a visualização e a trilha gravadas na mesma transação e ANTES
 * da leitura. O banco também barra (política de `entries`); aqui o código é provado sozinho.
 */
const PASSWORD = "senhaForte1";
const STAFF_NAME = "Ana da Equipe";
const REASON = "chamado MOTIVOSECRETO7731: dúvida do dono sobre o caixa";
const MONTH = "2026-11";
const SECRET_ORIGIN = "paguei o gás do seu Zé em dinheiro";

let h: AuthHarness;
let counter = 0;
let ipCounter = 0;
const nextIp = () => `10.50.${Math.floor(ipCounter / 250)}.${++ipCounter % 250}`;

interface Company {
  tenantId: string;
  userId: string;
  unitId: string;
  secondUnitId: string;
  channelId: string;
  /** Lançamentos que a equipe PODE ver em novembro, da mais nova para a mais antiga. */
  visible: string[];
  /** Folha, filho de pai sensível, lixeira, outros meses. */
  hidden: string[];
}

let a: Company;
let b: Company;
let session: string;
let staffUserId: string;

const run = async (sql: string, params: unknown[] = []) =>
  (await h.db.admin.query(sql, params)).rows;

const UNIT_NAMES = { first: "Matriz", second: "Filial Centro" };

async function addEntry(
  c: Company,
  e: {
    type: "revenue" | "expense";
    on: string;
    description: string;
    cents: number;
    categoryId?: string | null;
    paymentMethodId?: string | null;
    unitId?: string;
    deletedAt?: string | null;
    inboundMessageId?: string | null;
  },
): Promise<string> {
  const id = uuidv7();
  await run(
    `insert into entries (id, tenant_id, unit_id, type, occurred_on, paid_on, description,
       amount_cents, net_cents, category_id, payment_method_id, created_by, deleted_at,
       inbound_message_id, sales_channel_id)
     values ($1, $2, $3, $4, $5, $5, $6, $7, $7, $8, $9, $10, $11, $12, $13)`,
    [
      id,
      c.tenantId,
      e.unitId ?? c.unitId,
      e.type,
      e.on,
      e.description,
      e.cents,
      e.categoryId ?? null,
      e.paymentMethodId ?? null,
      c.userId,
      e.deletedAt ?? null,
      e.inboundMessageId ?? null,
      e.type === "revenue" ? c.channelId : null,
    ],
  );
  return id;
}

async function addCategory(
  tenantId: string,
  name: string,
  kind: "revenue" | "expense",
  opts: { sensitive?: boolean; parentId?: string | null } = {},
): Promise<string> {
  const id = uuidv7();
  await run(
    `insert into categories (id, tenant_id, parent_id, name, kind, dre_group, is_sensitive)
     values ($1, $2, $3, $4, $5, 'outras', $6)`,
    [id, tenantId, opts.parentId ?? null, name, kind, opts.sensitive ?? false],
  );
  return id;
}

async function buildCompany(name: string, label: string): Promise<Company> {
  const owner = await h.createUser({ password: PASSWORD, withUnit: false });
  const [row] = await run("select tenant_id from memberships where user_id = $1", [owner.userId]);
  const tenantId = row.tenant_id as string;
  await run("update tenants set name = $2 where id = $1", [tenantId, name]);
  const unitId = uuidv7();
  const secondUnitId = uuidv7();
  await run("insert into units (id, tenant_id, name) values ($1, $2, $3), ($4, $2, $5)", [
    unitId,
    tenantId,
    UNIT_NAMES.first,
    secondUnitId,
    UNIT_NAMES.second,
  ]);
  const c: Company = {
    tenantId,
    userId: owner.userId,
    unitId,
    secondUnitId,
    channelId: uuidv7(),
    visible: [],
    hidden: [],
  };
  await run("insert into sales_channels (id, tenant_id, name) values ($1, $2, 'Salão')", [
    c.channelId,
    tenantId,
  ]);
  const pix = uuidv7();
  await run("insert into payment_methods (id, tenant_id, name) values ($1, $2, 'Pix')", [
    pix,
    tenantId,
  ]);
  const sales = await addCategory(tenantId, "Vendas do salão", "revenue");
  const gas = await addCategory(tenantId, "Gás e energia", "expense");
  const payroll = await addCategory(tenantId, "Folha de pagamento", "expense", {
    sensitive: true,
  });
  const staffParent = await addCategory(tenantId, "Pessoal (pai)", "expense", { sensitive: true });
  const staffChild = await addCategory(tenantId, "Extras de pessoal", "expense", {
    sensitive: false,
    parentId: staffParent,
  });
  const origin = uuidv7();
  await run(
    `insert into inbound_messages (id, tenant_id, user_id, wa_message_id, type, text, raw, status)
     values ($1, $2, $3, $4, 'text', $5, '{}', 'processed')`,
    [origin, tenantId, owner.userId, `wamid.${origin}`, SECRET_ORIGIN],
  );
  const v = (id: string) => c.visible.push(id);
  const hide = (id: string) => c.hidden.push(id);
  v(
    await addEntry(c, {
      type: "revenue",
      on: "2026-11-30",
      description: `${label} venda salão`,
      cents: 100_000,
      categoryId: sales,
      paymentMethodId: pix,
      inboundMessageId: origin,
    }),
  );
  v(
    await addEntry(c, {
      type: "revenue",
      on: "2026-11-30",
      description: `${label} venda delivery`,
      cents: 25_050,
      categoryId: sales,
      unitId: secondUnitId,
    }),
  );
  v(
    await addEntry(c, {
      type: "expense",
      on: "2026-11-20",
      description: `${label} gás`,
      cents: 30_000,
      categoryId: gas,
    }),
  );
  v(
    await addEntry(c, {
      type: "expense",
      on: "2026-11-20",
      description: `${label} sem categoria`,
      cents: 1_200,
    }),
  );
  for (const n of [1, 2, 3, 4]) {
    v(
      await addEntry(c, {
        type: "expense",
        on: "2026-11-20",
        description: `${label} extra ${n}`,
        cents: 100,
        categoryId: gas,
      }),
    );
  }
  hide(
    await addEntry(c, {
      type: "expense",
      on: "2026-11-10",
      description: `${label} folha de novembro`,
      cents: 900_000_00,
      categoryId: payroll,
    }),
  );
  hide(
    await addEntry(c, {
      type: "expense",
      on: "2026-11-05",
      description: `${label} extra sob pai sensível`,
      cents: 4_444,
      categoryId: staffChild,
    }),
  );
  hide(
    await addEntry(c, {
      type: "expense",
      on: "2026-11-15",
      description: `${label} na lixeira`,
      cents: 777,
      categoryId: gas,
      deletedAt: "2026-11-16T10:00:00Z",
    }),
  );
  hide(
    await addEntry(c, {
      type: "revenue",
      on: "2026-10-31",
      description: `${label} outubro`,
      cents: 5_555,
      categoryId: sales,
    }),
  );
  hide(
    await addEntry(c, {
      type: "revenue",
      on: "2026-12-01",
      description: `${label} dezembro`,
      cents: 6_666,
      categoryId: sales,
    }),
  );
  return c;
}

/** Da mais nova para a mais antiga, desempate por id (a ordem do leitor). */
async function byReaderOrder(ids: string[]): Promise<string[]> {
  const rows = await run(
    "select id from entries where id = any($1::uuid[]) order by occurred_on desc, id desc",
    [ids],
  );
  return rows.map((r) => r.id as string);
}

beforeAll(async () => {
  h = await startAuthHarness();
  a = await buildCompany("Cantina", "A");
  b = await buildCompany("Boteco", "B");
  const staff = await staffWithSecondFactor();
  session = staff.session;
  staffUserId = staff.userId;
  await run("update users set name = $2 where id = $1", [staffUserId, STAFF_NAME]);
  a.visible = await byReaderOrder(a.visible);
  b.visible = await byReaderOrder(b.visible);
}, 180_000);

afterAll(async () => {
  await h?.stop();
});

beforeEach(async () => {
  await clearGrants(a.tenantId);
  await clearGrants(b.tenantId);
  await run("delete from internal_audit");
  await dropTestObjects();
});

async function dropTestObjects() {
  await run("drop trigger if exists test_refuse_view on support_access_views");
  await run("drop function if exists test_refuse_view()");
  await run("grant insert on internal_audit to app_internal");
}

const post = (url: string, body: unknown, cookie?: string) => h.post(url, body, cookie, nextIp());

async function staffWithSecondFactor() {
  const email = `equipe${++counter}@produto.test`;
  h.internalStaff.add(email);
  const userId = uuidv7();
  await run("insert into users (id, name, email, email_verified) values ($1, 'Equipe', $2, true)", [
    userId,
    email,
  ]);
  const { hashPassword } = await import("better-auth/crypto");
  await run(
    `insert into accounts (id, account_id, provider_id, user_id, password)
     values ($1, $2::text, 'credential', $2::uuid, $3)`,
    [uuidv7(), userId, await hashPassword(PASSWORD)],
  );
  const login = () => post("/api/auth/sign-in/email", { email, password: PASSWORD });
  const first = cookieJar(await login());
  const enabled = await post("/api/auth/two-factor/enable", { password: PASSWORD }, first);
  expect(enabled.statusCode, enabled.body).toBe(200);
  const uri = (enabled.json() as { totpURI: string }).totpURI;
  const activated = await post("/api/auth/two-factor/verify-totp", { code: totp(uri) }, first);
  expect(activated.statusCode, activated.body).toBe(200);
  h.clock.advance(31 * SECOND);
  const challenge = cookieJar(await login());
  const verified = await post("/api/auth/two-factor/verify-totp", { code: totp(uri) }, challenge);
  expect(verified.statusCode, verified.body).toBe(200);
  return { userId, email, session: h.sessionCookie(verified) };
}

type GrantKind = "none" | "active" | "expired" | "revoked";

async function clearGrants(tenantId: string) {
  await run("delete from support_access_views where tenant_id = $1", [tenantId]);
  await run("delete from support_access_grants where tenant_id = $1", [tenantId]);
}

/** Troca a autorização da empresa pela situação pedida e devolve o id (ou `null`). */
async function setGrant(c: Company, kind: GrantKind): Promise<string | null> {
  await clearGrants(c.tenantId);
  if (kind === "none") return null;
  const id = uuidv7();
  const times = {
    active: ["1 hour", "23 hours", null],
    expired: ["25 hours", "-1 hour", null],
    revoked: ["1 hour", "23 hours", "1 minute"],
  }[kind];
  await run(
    `insert into support_access_grants (id, tenant_id, granted_by, created_at, expires_at, revoked_at, revoked_by)
     values ($1, $2, $3, now() - $4::interval, now() + $5::interval,
             case when $6::text is null then null else now() - $6::interval end,
             case when $6::text is null then null else $3::uuid end)`,
    [id, c.tenantId, c.userId, times[0], times[1], times[2]],
  );
  return id;
}

const views = (tenantId: string) =>
  run(
    `select id, tenant_id, grant_id, staff_user_id, staff_name, reason, month::text as month
       from support_access_views where tenant_id = $1 order by viewed_at, id`,
    [tenantId],
  );
const audits = () =>
  run(
    `select actor_user_id, action, tenant_id, target, metadata from internal_audit
      where action = 'support.entries.view' order by created_at, id`,
  );

interface Query {
  month?: string;
  reason?: string | string[];
  cursor?: string;
  limit?: number | string;
  [extra: string]: string | string[] | number | undefined;
}

/** Ler grava a visualização: é POST, com o pedido (e o motivo) no corpo, nunca na URL. */
const entriesPath = (tenantId: string) => `/api/internal/accounts/${tenantId}/entries`;

const send = (
  url: string,
  payload: string | undefined,
  cookie: string | null = session,
  origin: string | null = ORIGIN,
) =>
  h.app.inject({
    method: "POST",
    url,
    remoteAddress: nextIp(),
    headers: {
      ...(payload === undefined ? {} : { "content-type": "application/json" }),
      ...(origin === null ? {} : { origin }),
      ...(cookie ? { cookie } : {}),
    },
    ...(payload === undefined ? {} : { payload }),
  });

const read = (
  c: Company | string,
  query: Query = {},
  cookie: string | null = session,
  origin: string | null = ORIGIN,
) =>
  send(
    entriesPath(typeof c === "string" ? c : c.tenantId),
    JSON.stringify({ month: MONTH, reason: REASON, ...query }),
    cookie,
    origin,
  );

async function expectNothingRecorded(tenantIds: string[]) {
  for (const tenantId of tenantIds) expect(await views(tenantId), tenantId).toEqual([]);
  expect(await audits()).toEqual([]);
}

describe("é uma escrita: POST com Origin do painel", () => {
  it("GET na mesma URL não existe (404) e não grava nada, nem com o motivo na query", async () => {
    await setGrant(a, "active");
    const response = await h.app.inject({
      method: "GET",
      url: `${entriesPath(a.tenantId)}?month=${MONTH}&reason=forjado`,
      remoteAddress: nextIp(),
      headers: { cookie: session },
    });
    expect(response.statusCode).toBe(404);
    await expectNothingRecorded([a.tenantId]);
  });

  it("sem Origin ou com Origin de outro site: 403 origin_forbidden e nada gravado", async () => {
    await setGrant(a, "active");
    for (const origin of [null, "https://evil.example", `${ORIGIN}.evil.example`]) {
      const response = await read(a, {}, session, origin);
      expect(response.statusCode, String(origin)).toBe(403);
      expect(response.json(), String(origin)).toEqual({ code: "origin_forbidden" });
    }
    await expectNothingRecorded([a.tenantId]);
  });

  it("a guarda da equipe segue antes do corpo: sem sessão 401, mesmo com corpo inválido", async () => {
    expect((await send(entriesPath(a.tenantId), "{", null)).statusCode).toBe(401);
  });
});

describe("sem autorização vigente do dono", () => {
  for (const kind of ["none", "expired", "revoked"] as const) {
    it(`${kind}: 403 support_access_required, nenhuma visualização e nenhuma trilha`, async () => {
      await setGrant(a, kind);
      const response = await read(a);
      expect(response.statusCode, response.body).toBe(403);
      expect(response.json()).toEqual({ code: "support_access_required" });
      expect(response.headers["cache-control"]).toBe("no-store");
      await expectNothingRecorded([a.tenantId]);
    });
  }

  it("empresa B autorizada não deixa ler a A", async () => {
    await setGrant(a, "none");
    await setGrant(b, "active");
    const denied = await read(a);
    expect(denied.statusCode).toBe(403);
    expect(denied.json()).toEqual({ code: "support_access_required" });
    expect(await views(a.tenantId)).toEqual([]);

    // A da B só devolve lançamentos da B.
    const own = await read(b);
    expect(own.statusCode, own.body).toBe(200);
    const body = supportEntriesSchema.parse(own.json());
    expect(body.items.map((item) => item.id)).toEqual(b.visible);
    expect(await audits()).toHaveLength(1);
    expect((await audits())[0]?.tenant_id).toBe(b.tenantId);
  });

  it("as duas autorizadas: cada resposta traz só a própria empresa", async () => {
    await setGrant(a, "active");
    await setGrant(b, "active");
    const fromA = supportEntriesSchema.parse((await read(a)).json());
    const fromB = supportEntriesSchema.parse((await read(b)).json());
    expect(fromA.items.map((item) => item.id)).toEqual(a.visible);
    expect(fromB.items.map((item) => item.id)).toEqual(b.visible);
    expect(JSON.stringify(fromA)).not.toContain("B venda");
  });
});

describe("com autorização vigente", () => {
  it("devolve só o permitido: sem folha, sem filho de pai sensível, sem lixeira, só o mês", async () => {
    const grantId = await setGrant(a, "active");
    const response = await read(a);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    const body = supportEntriesSchema.parse(response.json());
    expect(body.items.map((item) => item.id)).toEqual(a.visible);
    for (const id of a.hidden) expect(body.items.map((item) => item.id)).not.toContain(id);
    expect(body.nextCursor).toBeNull();
    // Totais saem do banco, sem a folha (R$ 900 mil), a lixeira nem os outros meses.
    expect(body.totals).toEqual({ revenueCents: 125_050, expenseCents: 31_600 });

    const text = response.body;
    for (const secret of ["folha de novembro", "sob pai sensível", "na lixeira", "outubro"]) {
      expect(text, secret).not.toContain(secret);
    }

    // A trilha do dono e a trilha interna ficam, com o motivo só na primeira.
    const [view, ...rest] = await views(a.tenantId);
    expect(rest).toEqual([]);
    expect(view).toMatchObject({
      tenant_id: a.tenantId,
      grant_id: grantId,
      staff_user_id: staffUserId,
      staff_name: STAFF_NAME,
      reason: REASON,
      month: "2026-11-01",
    });
    expect(await audits()).toEqual([
      {
        actor_user_id: staffUserId,
        action: "support.entries.view",
        tenant_id: a.tenantId,
        target: view?.id,
        metadata: { month: MONTH },
      },
    ]);
  });

  it("o recorte de cada item é o do contrato: categoria nula e forma nula aparecem", async () => {
    await setGrant(a, "active");
    const body = supportEntriesSchema.parse((await read(a)).json());
    const salon = body.items.find((item) => item.description === "A venda salão");
    expect(salon).toEqual({
      id: expect.any(String),
      occurredOn: "2026-11-30",
      type: "revenue",
      description: "A venda salão",
      categoryName: "Vendas do salão",
      unitName: UNIT_NAMES.first,
      paymentMethodName: "Pix",
      amountCents: 100_000,
    });
    const bySuffix = (suffix: string) =>
      body.items.find((item) => item.description === `A ${suffix}`);
    expect(bySuffix("venda salão")).toMatchObject({
      unitName: UNIT_NAMES.first,
      paymentMethodName: "Pix",
      amountCents: 100_000,
    });
    expect(bySuffix("venda delivery")).toMatchObject({
      unitName: UNIT_NAMES.second,
      paymentMethodName: null,
    });
    // Sem categoria não é sensível (sensivel-falha-fechado): aparece.
    expect(bySuffix("sem categoria")).toMatchObject({ categoryName: null, amountCents: 1_200 });
    for (const item of body.items) {
      expect(Object.keys(item).sort()).toEqual(
        [
          "amountCents",
          "categoryName",
          "description",
          "id",
          "occurredOn",
          "paymentMethodName",
          "type",
          "unitName",
        ].sort(),
      );
    }
    expect(Object.keys(body).sort()).toEqual(["items", "nextCursor", "totals"]);
    expect(Object.keys(body.totals).sort()).toEqual(["expenseCents", "revenueCents"]);
    // Origem da mensagem, quem lançou e fornecedor não saem.
    const text = JSON.stringify(body);
    expect(text).not.toContain(SECRET_ORIGIN);
    expect(text).not.toContain(a.userId);
  });

  it("o motivo é aparado antes de gravar; 200 caracteres passam", async () => {
    await setGrant(a, "active");
    const reason200 = "m".repeat(200);
    const response = await read(a, { reason: `   ${reason200}   ` });
    expect(response.statusCode, response.body).toBe(200);
    expect((await views(a.tenantId))[0]?.reason).toBe(reason200);
  });

  it("limite e páginas: totais do mês inteiro em toda página e uma visualização por página", async () => {
    await setGrant(a, "active");
    const seen: string[] = [];
    let cursor: string | null | undefined;
    let pages = 0;
    do {
      const response = await read(a, { limit: 3, ...(cursor ? { cursor } : {}) });
      expect(response.statusCode, response.body).toBe(200);
      const body = supportEntriesSchema.parse(response.json());
      expect(body.items.length).toBeLessThanOrEqual(3);
      expect(body.totals).toEqual({ revenueCents: 125_050, expenseCents: 31_600 });
      seen.push(...body.items.map((item) => item.id));
      cursor = body.nextCursor;
      pages += 1;
      expect(await views(a.tenantId), `depois da página ${pages}`).toHaveLength(pages);
    } while (cursor);
    expect(pages).toBe(3);
    expect(seen).toEqual(a.visible);
    expect(new Set(seen).size).toBe(a.visible.length);
    const rows = await views(a.tenantId);
    for (const row of rows) expect(row).toMatchObject({ staff_name: STAFF_NAME, reason: REASON });
    expect(await audits()).toHaveLength(3);
  });

  it("mês vazio: lista vazia, totais zero e a visualização fica", async () => {
    await setGrant(a, "active");
    const response = await read(a, { month: "2025-01" });
    expect(supportEntriesSchema.parse(response.json())).toEqual({
      items: [],
      totals: { revenueCents: 0, expenseCents: 0 },
      nextCursor: null,
    });
    expect((await views(a.tenantId))[0]?.month).toBe("2025-01-01");
  });
});

describe("o código não depende só do banco", () => {
  // O superusuário ignora a RLS: o que filtra aqui é o próprio código do leitor.
  const unprotected = () => createSupportEntriesReader(createDatabase(h.db.admin));
  const params = { month: MONTH, limit: 100, reason: REASON };

  it("sem a política: folha, pai sensível, lixeira e outros meses seguem fora, inclusive dos totais", async () => {
    await setGrant(a, "active");
    const result = await unprotected().list(a.tenantId, { ...params, staffUserId });
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") return;
    expect(result.entries.items.map((item) => item.id)).toEqual(a.visible);
    expect(result.entries.totals).toEqual({ revenueCents: 125_050, expenseCents: 31_600 });
  });

  /** Insere por conexão admin com os gatilhos desligados só nela (como em support-access.int.test). */
  async function addForged(categoryId: string, description: string): Promise<string> {
    const id = uuidv7();
    const admin = await h.db.admin.connect();
    try {
      await admin.query("set session_replication_role = replica");
      await admin.query(
        `insert into entries (id, tenant_id, unit_id, type, occurred_on, paid_on, description,
           amount_cents, net_cents, category_id, created_by)
         values ($1, $2, $3, 'expense', '2026-11-12', '2026-11-12', $4, 777000, 777000, $5, $6)`,
        [id, a.tenantId, a.unitId, description, categoryId, a.userId],
      );
      await admin.query("set session_replication_role = origin");
    } finally {
      admin.release();
    }
    return id;
  }

  it("sem a política: categoria de OUTRA empresa (mesmo não sensível) ou sensível do sistema ficam fora, inclusive dos totais", async () => {
    await setGrant(a, "active");
    const foreign = await addCategory(b.tenantId, "Categoria da B", "expense");
    const system = uuidv7();
    await run(
      `insert into categories (id, tenant_id, name, kind, dre_group, is_sensitive)
       values ($1, null, 'Folha do sistema', 'expense', 'outras', true)`,
      [system],
    );
    // Subcategoria da A sob um pai de OUTRA empresa (cadastro adulterado): o pai não conta como seu.
    const orphan = uuidv7();
    const admin = await h.db.admin.connect();
    try {
      await admin.query("set session_replication_role = replica");
      await admin.query(
        `insert into categories (id, tenant_id, parent_id, name, kind, dre_group, is_sensitive)
         values ($1, $2, $3, 'Filha com pai da B', 'expense', 'outras', false)`,
        [orphan, a.tenantId, foreign],
      );
      await admin.query("set session_replication_role = origin");
    } finally {
      admin.release();
    }
    const ids = [
      await addForged(foreign, "A com categoria da B"),
      await addForged(system, "A com folha do sistema"),
      await addForged(orphan, "A com pai da B"),
    ];
    try {
      const result = await unprotected().list(a.tenantId, { ...params, staffUserId });
      expect(result.kind).toBe("ok");
      if (result.kind !== "ok") return;
      const listed = result.entries.items.map((item) => item.id);
      for (const id of ids) expect(listed).not.toContain(id);
      expect(listed).toEqual(a.visible);
      expect(result.entries.totals).toEqual({ revenueCents: 125_050, expenseCents: 31_600 });
    } finally {
      await run("delete from entries where id = any($1::uuid[])", [ids]);
      await run("delete from categories where id = any($1::uuid[])", [[system, orphan]]);
    }
  });

  it("o limite nunca passa do teto do projeto nem fica abaixo de 1", async () => {
    await setGrant(a, "active");
    const huge = await unprotected().list(a.tenantId, { ...params, limit: 10_000, staffUserId });
    expect(huge.kind === "ok" && huge.entries.items.length).toBe(a.visible.length);
    const zero = await unprotected().list(a.tenantId, { ...params, limit: 0, staffUserId });
    expect(zero.kind === "ok" && zero.entries.items.length).toBe(1);
    const nan = await unprotected().list(a.tenantId, { ...params, limit: Number.NaN, staffUserId });
    expect(nan.kind === "ok" && nan.entries.items.length).toBe(a.visible.length);
  });

  it("sem a política: sem autorização vigente, nada é lido nem gravado", async () => {
    for (const kind of ["none", "expired", "revoked"] as const) {
      await setGrant(a, kind);
      const result = await unprotected().list(a.tenantId, { ...params, staffUserId });
      expect(result, kind).toEqual({ kind: "access_required" });
      await expectNothingRecorded([a.tenantId]);
    }
  });
});

describe("pedido inválido", () => {
  it("motivo, mês e limite inválidos: 422, nenhuma visualização", async () => {
    await setGrant(a, "active");
    const bad: Query[] = [
      { reason: "" },
      { reason: "   " },
      { reason: "x".repeat(201) },
      { reason: `  ${"x".repeat(201)}  ` },
      { reason: "\u0000x" },
      { reason: "a\u0007b" },
      { month: "2026-13" },
      { month: "2026-1" },
      { month: "novembro" },
      { limit: 0 },
      { limit: 101 },
      { limit: "abc" },
      { limit: 1.5 },
      { actor: staffUserId },
    ];
    for (const query of bad) {
      const response = await read(a, query);
      expect(response.statusCode, JSON.stringify(query)).toBe(422);
      expect(response.json(), JSON.stringify(query)).toEqual({ code: "invalid_request" });
    }
    // Sem motivo nenhum, motivo repetido (lista), corpo ausente, JSON malformado e vazio.
    const url = entriesPath(a.tenantId);
    expect((await read(a, { reason: undefined })).statusCode).toBe(422);
    expect((await read(a, { reason: ["a", "b"] })).statusCode).toBe(422);
    expect((await send(url, undefined)).statusCode).toBe(422);
    expect((await send(url, "{")).statusCode).toBe(422);
    expect((await send(url, "")).statusCode).toBe(422);
    expect((await send(url, "null")).statusCode).toBe(422);
    // O motivo na URL não vale: o corpo manda.
    const inUrl = await send(`${url}?reason=${encodeURIComponent(REASON)}&month=${MONTH}`, "{}");
    expect(inUrl.statusCode).toBe(422);
    await expectNothingRecorded([a.tenantId]);
  });

  it("empresa inexistente ou id malformado: 404, nenhuma visualização", async () => {
    for (const id of [uuidv7(), "abc"]) {
      const response = await read(id);
      expect(response.statusCode, id).toBe(404);
      expect(response.json(), id).toEqual({ code: "not_found" });
    }
    await expectNothingRecorded([a.tenantId, b.tenantId]);
  });

  it("cursor ilegível, de outra empresa ou de outro mês: 400 e nada gravado", async () => {
    await setGrant(a, "active");
    await setGrant(b, "active");
    const first = supportEntriesSchema.parse((await read(a, { limit: 2 })).json());
    const firstB = supportEntriesSchema.parse((await read(b, { limit: 2 })).json());
    expect(first.nextCursor).not.toBeNull();
    const recorded = (await views(a.tenantId)).length + (await views(b.tenantId)).length;
    const auditsBefore = (await audits()).length;

    const encode = (payload: unknown) =>
      Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
    const decoded = JSON.parse(Buffer.from(first.nextCursor ?? "", "base64url").toString("utf8"));
    const refused: Array<[string, Company, Query]> = [
      ["de outra empresa", a, { cursor: firstB.nextCursor ?? "" }],
      ["de outro mês", a, { month: "2026-10", cursor: first.nextCursor ?? "" }],
      ["lixo", a, { cursor: "lixo" }],
      ["não é base64", a, { cursor: "%%%" }],
      ["sem objeto", a, { cursor: encode("texto") }],
      ["id inválido", a, { cursor: encode({ ...decoded, id: "x'; drop table entries;--" }) }],
      ["data inválida", a, { cursor: encode({ ...decoded, d: "2026-02-30" }) }],
      ["data de outro mês", a, { cursor: encode({ ...decoded, d: "2026-10-31" }) }],
      ["empresa adulterada", a, { cursor: encode({ ...decoded, t: b.tenantId }) }],
      ["outro leitor", a, { cursor: encode({ s: "accounts", v: "x", id: decoded.id }) }],
    ];
    for (const [label, company, query] of refused) {
      const response = await read(company, query);
      expect(response.statusCode, label).toBe(400);
      expect(response.json(), label).toEqual({ code: "invalid_request" });
    }
    expect((await views(a.tenantId)).length + (await views(b.tenantId)).length).toBe(recorded);
    expect(await audits()).toHaveLength(auditsBefore);
  });
});

describe("a autorização vale a cada página", () => {
  it("vence entre a página 1 e a 2: a 2 dá 403 mesmo com cursor válido", async () => {
    const grantId = await setGrant(a, "active");
    const page1 = supportEntriesSchema.parse((await read(a, { limit: 2 })).json());
    expect(page1.nextCursor).not.toBeNull();
    // O vencimento é o do banco, que é quem as políticas consultam.
    await run(
      "update support_access_grants set expires_at = now() - interval '1 minute' where id = $1",
      [grantId],
    );
    const page2 = await read(a, { limit: 2, cursor: page1.nextCursor ?? "" });
    expect(page2.statusCode, page2.body).toBe(403);
    expect(page2.json()).toEqual({ code: "support_access_required" });
    expect(await views(a.tenantId)).toHaveLength(1);
    expect(await audits()).toHaveLength(1);
    // Direto no banco a equipe também não lê mais nada (Review Focus 3).
    const { rows } = await h.db.internal.query("select id from entries where tenant_id = $1", [
      a.tenantId,
    ]);
    expect(rows).toEqual([]);
  });

  it("revogada entre a página 1 e a 2: a 2 dá 403", async () => {
    const grantId = await setGrant(a, "active");
    const page1 = supportEntriesSchema.parse((await read(a, { limit: 2 })).json());
    await run(
      "update support_access_grants set revoked_at = now(), revoked_by = $2 where id = $1",
      [grantId, a.userId],
    );
    const page2 = await read(a, { limit: 2, cursor: page1.nextCursor ?? "" });
    expect(page2.statusCode, page2.body).toBe(403);
    expect(page2.json()).toEqual({ code: "support_access_required" });
    expect(await views(a.tenantId)).toHaveLength(1);
  });

  it("renovada: a página 2 volta a valer com o mesmo cursor", async () => {
    const grantId = await setGrant(a, "active");
    const page1 = supportEntriesSchema.parse((await read(a, { limit: 2 })).json());
    await run(
      "update support_access_grants set expires_at = now() - interval '1 minute' where id = $1",
      [grantId],
    );
    expect((await read(a, { limit: 2, cursor: page1.nextCursor ?? "" })).statusCode).toBe(403);
    await setGrant(a, "active");
    const page2 = await read(a, { limit: 2, cursor: page1.nextCursor ?? "" });
    expect(page2.statusCode, page2.body).toBe(200);
    expect(supportEntriesSchema.parse(page2.json()).items.map((i) => i.id)).toEqual(
      a.visible.slice(2, 4),
    );
  });
});

describe("a ordem dentro da transação", () => {
  /** Segura um bloqueio na tabela e devolve como soltar. A requisição espera no INSERT que a usa. */
  async function holdLock(table: string) {
    const holder = await h.db.admin.connect();
    await holder.query("begin");
    await holder.query(`lock table ${table} in share mode`);
    return {
      holder,
      async release() {
        await holder.query("commit").catch(() => undefined);
        holder.release();
      },
    };
  }

  /** Espera a conexão do `app_internal` parar no bloqueio e devolve o que ela já travou. */
  async function lockedByWaiter(): Promise<{ pid: number; relations: string[] }> {
    for (let i = 0; i < 400; i++) {
      const { rows } = await h.db.admin.query<{ pid: number }>(
        `select pid from pg_stat_activity
          where usename = 'app_internal' and wait_event_type = 'Lock'`,
      );
      const pid = rows[0]?.pid;
      if (pid !== undefined) {
        const locks = await h.db.admin.query<{ relname: string }>(
          `select distinct c.relname from pg_locks l join pg_class c on c.oid = l.relation
            where l.pid = $1 and l.granted and c.relkind = 'r'`,
          [pid],
        );
        return { pid, relations: locks.rows.map((r) => r.relname) };
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error("a requisição não parou no bloqueio");
  }

  it("a visualização entra ANTES de qualquer leitura de lançamentos", async () => {
    await setGrant(a, "active");
    const lock = await holdLock("support_access_views");
    let pending: ReturnType<typeof read> | undefined;
    try {
      pending = read(a);
      const waiter = await lockedByWaiter();
      expect(waiter.relations).toContain("support_access_grants");
      expect(waiter.relations).not.toContain("entries");
      expect(waiter.relations).not.toContain("internal_audit");
    } finally {
      await lock.release();
    }
    const response = await (pending as ReturnType<typeof read>);
    expect(response.statusCode, response.body).toBe(200);
    expect(await views(a.tenantId)).toHaveLength(1);
  });

  it("a trilha interna entra depois da visualização e ANTES da leitura, na mesma transação", async () => {
    await setGrant(a, "active");
    const lock = await holdLock("internal_audit");
    let pending: ReturnType<typeof read> | undefined;
    try {
      pending = read(a);
      const waiter = await lockedByWaiter();
      // Já gravou a visualização (mesma transação) e ainda não tocou em `entries`.
      expect(waiter.relations).toContain("support_access_views");
      expect(waiter.relations).not.toContain("entries");
      // E ainda não confirmou: de fora, a visualização não existe.
      expect(await views(a.tenantId)).toEqual([]);
    } finally {
      await lock.release();
    }
    const response = await (pending as ReturnType<typeof read>);
    expect(response.statusCode, response.body).toBe(200);
    expect(await views(a.tenantId)).toHaveLength(1);
    expect(await audits()).toHaveLength(1);
  });

  it("revogação concorrente entre a conferência e o INSERT: 403 e nenhuma visualização", async () => {
    const grantId = await setGrant(a, "active");
    const lock = await holdLock("support_access_views");
    let pending: ReturnType<typeof read> | undefined;
    try {
      pending = read(a);
      await lockedByWaiter();
      // A autorização cai enquanto a requisição já conferiu e espera para gravar a visualização.
      await run(
        "update support_access_grants set revoked_at = now(), revoked_by = $2 where id = $1",
        [grantId, a.userId],
      );
    } finally {
      await lock.release();
    }
    const response = await (pending as ReturnType<typeof read>);
    expect(response.statusCode, response.body).toBe(403);
    expect(response.json()).toEqual({ code: "support_access_required" });
    await expectNothingRecorded([a.tenantId]);
  });

  it("revogada depois da visualização e antes da leitura: 403, a visualização e a trilha são desfeitas", async () => {
    const grantId = await setGrant(a, "active");
    const lock = await holdLock("internal_audit");
    let pending: ReturnType<typeof read> | undefined;
    try {
      pending = read(a);
      await lockedByWaiter();
      await run(
        "update support_access_grants set revoked_at = now(), revoked_by = $2 where id = $1",
        [grantId, a.userId],
      );
    } finally {
      await lock.release();
    }
    const response = await (pending as ReturnType<typeof read>);
    expect(response.statusCode, response.body).toBe(403);
    expect(response.json()).toEqual({ code: "support_access_required" });
    expect(response.body).not.toContain(`${a.visible[0]}`);
    await expectNothingRecorded([a.tenantId]);
  });

  it("o banco recusa a visualização (42501): 403, nada lido, nada gravado", async () => {
    await setGrant(a, "active");
    // Simula a política recusando o INSERT (revogada no meio): erro 42501 do próprio banco.
    await run(`create function test_refuse_view() returns trigger language plpgsql as $$
      begin raise exception 'recusado' using errcode = '42501'; end $$`);
    await run(
      `create trigger test_refuse_view before insert on support_access_views
         for each row execute function test_refuse_view()`,
    );
    h.logLines.length = 0;
    const response = await read(a);
    expect(response.statusCode, response.body).toBe(403);
    expect(response.json()).toEqual({ code: "support_access_required" });
    await expectNothingRecorded([a.tenantId]);
    // Um GRANT ausente não pode passar por revogação: o aviso fica, só com o código.
    const warned = h.logLines.filter((line) => line.includes("recusada pelo banco"));
    expect(warned).toHaveLength(1);
    expect(JSON.parse(warned[0] as string)).toMatchObject({ errorCode: "42501" });
    expect(h.logLines.join("\n")).not.toContain("MOTIVOSECRETO7731");
  });

  it("qualquer outra falha na gravação da trilha: 500 `internal` e nada gravado nem entregue", async () => {
    await setGrant(a, "active");
    await run("revoke insert on internal_audit from app_internal");
    const response = await read(a);
    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({ code: "internal" });
    expect(response.body).not.toContain(a.visible[0] as string);
    expect(await views(a.tenantId)).toEqual([]);
  });
});

describe("guarda do painel interno", () => {
  it("sem sessão: 401; fora da lista: 403; sem segundo fator: 403; nada gravado", async () => {
    await setGrant(a, "active");
    expect((await read(a, {}, null)).statusCode).toBe(401);

    const owner = await h.signInPassword(
      (await run("select email from users where id = $1", [a.userId]))[0]?.email as string,
      PASSWORD,
    );
    const ownerCookie = cookieJar(owner);
    const outside = await read(a, {}, ownerCookie);
    expect(outside.statusCode).toBe(403);
    expect(outside.json()).toEqual({ code: "forbidden" });

    const email = `semfator${++counter}@produto.test`;
    h.internalStaff.add(email);
    const userId = uuidv7();
    await run("insert into users (id, name, email, email_verified) values ($1, 'Sem', $2, true)", [
      userId,
      email,
    ]);
    const { hashPassword } = await import("better-auth/crypto");
    await run(
      `insert into accounts (id, account_id, provider_id, user_id, password)
       values ($1, $2::text, 'credential', $2::uuid, $3)`,
      [uuidv7(), userId, await hashPassword(PASSWORD)],
    );
    const login = cookieJar(await post("/api/auth/sign-in/email", { email, password: PASSWORD }));
    const noFactor = await read(a, {}, login);
    expect(noFactor.statusCode).toBe(403);
    expect(noFactor.json()).toEqual({ code: "internal_second_factor_required" });
    await expectNothingRecorded([a.tenantId]);
  });
});

describe("log (RNF11)", () => {
  it("o motivo, a query string e o texto dos lançamentos nunca vão para o log", async () => {
    h.logLines.length = 0;
    await setGrant(a, "active");
    await read(a, {}); // 200
    await read(a, { limit: 2 });
    await setGrant(a, "none");
    await read(a, {}); // 403
    await read(a, { reason: "" }); // 422
    await read(a, { cursor: "lixo" }); // 400
    await read(uuidv7(), {}); // 404
    await setGrant(a, "active");
    await run("revoke insert on internal_audit from app_internal");
    const failed = await read(a, {}); // 500
    expect(failed.statusCode).toBe(500);
    await run("grant insert on internal_audit to app_internal");

    const logs = h.logLines.join("\n");
    expect(logs.length).toBeGreaterThan(0);
    for (const forbidden of [
      "MOTIVOSECRETO7731",
      encodeURIComponent(REASON),
      "reason=",
      "chamado",
      "venda salão",
      "A gás",
      SECRET_ORIGIN,
      `month=${MONTH}`,
    ]) {
      expect(logs, forbidden).not.toContain(forbidden);
    }
  });
});
