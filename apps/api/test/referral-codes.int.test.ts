import {
  internalAccountListSchema,
  internalReferralCodeListSchema,
  internalReferralCodeSchema,
} from "@app/core/contracts";
import { uuidv7 } from "@app/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type AuthHarness, ORIGIN, SECOND, startAuthHarness } from "./support/auth-harness";
import { cookieJar, totp } from "./support/second-factor";

/**
 * Cadastro dos códigos de indicação pela equipe no `/interno` (F10c, RF01.R14, C16): lista com a
 * contagem de contas do servidor, criação, alteração só de nome e situação, filtro de contas e
 * trilha `internal_audit` em toda escrita.
 */
const PASSWORD = "senhaForte1";
const URL = "/api/internal/referral-codes";

let h: AuthHarness;
let counter = 0;
let ipCounter = 0;
const nextIp = () => `10.40.${Math.floor(ipCounter / 250)}.${++ipCounter % 250}`;
let session: string;
let staffUserId: string;

const run = async (sql: string, params: unknown[] = []) =>
  (await h.db.admin.query(sql, params)).rows;

beforeAll(async () => {
  h = await startAuthHarness();
}, 180_000);

afterAll(async () => {
  await h?.stop();
});

const post = (url: string, body: unknown, cookie?: string) => h.post(url, body, cookie, nextIp());
const get = (url: string, cookie?: string) =>
  h.app.inject({
    method: "GET",
    url,
    remoteAddress: nextIp(),
    headers: cookie ? { cookie } : {},
  });
const patch = (url: string, body: unknown, cookie?: string) =>
  h.app.inject({
    method: "PATCH",
    url,
    remoteAddress: nextIp(),
    headers: {
      "content-type": "application/json",
      origin: ORIGIN,
      ...(cookie ? { cookie } : {}),
    },
    payload: JSON.stringify(body),
  });

const passwordLogin = (email: string) =>
  post("/api/auth/sign-in/email", { email, password: PASSWORD });

/** Pessoa da equipe com o segundo fator ativado e a sessão do login em dois passos. */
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
  const first = cookieJar(await passwordLogin(email));
  const enabled = await post("/api/auth/two-factor/enable", { password: PASSWORD }, first);
  expect(enabled.statusCode, enabled.body).toBe(200);
  const uri = (enabled.json() as { totpURI: string }).totpURI;
  const activated = await post("/api/auth/two-factor/verify-totp", { code: totp(uri) }, first);
  expect(activated.statusCode, activated.body).toBe(200);
  h.clock.advance(31 * SECOND);
  const challenge = cookieJar(await passwordLogin(email));
  const verified = await post("/api/auth/two-factor/verify-totp", { code: totp(uri) }, challenge);
  expect(verified.statusCode, verified.body).toBe(200);
  return { userId, email, session: h.sessionCookie(verified) };
}

beforeEach(async () => {
  await h.reset();
  h.internalStaff.clear();
  await run("update tenants set referral_code_id = null");
  await run("delete from referral_codes");
  await run("delete from internal_audit");
  const staff = await staffWithSecondFactor();
  session = staff.session;
  staffUserId = staff.userId;
});

const audit = () =>
  run(
    "select actor_user_id, action, tenant_id, target, metadata from internal_audit order by created_at, id",
  );

const create = (code: string, extra: Record<string, unknown> = {}) =>
  post(URL, { code, partnerName: "Contabilidade X", partnerKind: "accountant", ...extra }, session);

async function seedCode(code: string, partnerName = "Parceiro", active = true) {
  const id = uuidv7();
  await run(
    `insert into referral_codes (id, code, partner_name, partner_kind, active)
     values ($1, $2, $3, 'other', $4)`,
    [id, code, partnerName, active],
  );
  return id;
}

async function seedTenant(referralCodeId: string | null, name = "Empresa") {
  const id = uuidv7();
  await run("insert into tenants (id, name, referral_code_id) values ($1, $2, $3)", [
    id,
    name,
    referralCodeId,
  ]);
  return id;
}

describe("guarda das rotas de código de indicação", () => {
  it("sem sessão: 401; fora da lista: 403 `forbidden`; sem escrever nada", async () => {
    const id = await seedCode("EXISTENTE");
    const owner = await h.createUser({ password: PASSWORD });
    const ownerCookie = cookieJar(await passwordLogin(owner.email));
    const body = { code: "NOVO", partnerName: "X", partnerKind: "other" };
    for (const [cookie, status] of [
      [undefined, 401],
      [ownerCookie, 403],
    ] as const) {
      const responses = [
        await get(URL, cookie),
        await post(URL, body, cookie),
        await patch(`${URL}/${id}`, { active: false }, cookie),
        await get(`/api/internal/accounts?referralCodeId=${id}`, cookie),
      ];
      for (const response of responses) expect(response.statusCode, response.body).toBe(status);
    }
    expect(await run("select code, active from referral_codes")).toEqual([
      { code: "EXISTENTE", active: true },
    ]);
    expect(await audit()).toEqual([]);
  });
});

describe("GET /api/internal/referral-codes", () => {
  it("lista os códigos, ativos e inativos, com a contagem de contas feita no servidor", async () => {
    const x = await seedCode("CODIGO-X", "Parceiro X");
    const y = await seedCode("CODIGO-Y", "Parceiro Y", false);
    const z = await seedCode("CODIGO-Z", "Parceiro Z");
    await seedTenant(x);
    await seedTenant(x);
    await seedTenant(x);
    await seedTenant(y);
    await seedTenant(null);
    const response = await get(URL, session);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    const list = internalReferralCodeListSchema.parse(response.json());
    const byCode = Object.fromEntries(list.items.map((item) => [item.code, item]));
    expect(byCode["CODIGO-X"]).toMatchObject({
      id: x,
      partnerName: "Parceiro X",
      partnerKind: "other",
      active: true,
      accountCount: 3,
    });
    expect(byCode["CODIGO-Y"]).toMatchObject({ id: y, active: false, accountCount: 1 });
    expect(byCode["CODIGO-Z"]).toMatchObject({ id: z, accountCount: 0 });
    expect(list.items).toHaveLength(3);
    expect(await audit()).toEqual([]);
  });

  it("sem códigos, a lista vem vazia", async () => {
    expect((await get(URL, session)).json()).toEqual({ items: [] });
  });
});

describe("POST /api/internal/referral-codes", () => {
  it("cria com o código normalizado, o autor da sessão e a trilha na mesma gravação", async () => {
    const response = await create(" contabilx ", { partnerName: "  Contabilidade X " });
    expect(response.statusCode, response.body).toBe(201);
    const created = internalReferralCodeSchema.parse(response.json());
    expect(created).toMatchObject({
      code: "CONTABILX",
      partnerName: "Contabilidade X",
      partnerKind: "accountant",
      active: true,
      accountCount: 0,
    });
    const [row] = await run(
      "select id, code, active, created_by, created_at from referral_codes where id = $1",
      [created.id],
    );
    expect(row).toMatchObject({ code: "CONTABILX", active: true, created_by: staffUserId });
    expect(row.created_at).toBeInstanceOf(Date);
    expect(await audit()).toEqual([
      {
        actor_user_id: staffUserId,
        action: "referral_code.create",
        tenant_id: null,
        target: created.id,
        metadata: { partnerKind: "accountant" },
      },
    ]);
  });

  it("autor e data nunca vêm do corpo; campo extra, formato ruim e tipo desconhecido: 422 sem gravar", async () => {
    const other = await h.createUser();
    const bodies: Record<string, unknown>[] = [
      { createdBy: other.userId },
      { createdAt: "2020-01-01T00:00:00.000Z" },
      { active: false },
      { id: uuidv7() },
      { code: "ab" },
      { code: "com espaço" },
      { code: "x".repeat(33) },
      { code: 5 },
      { partnerName: "   " },
      { partnerName: "x".repeat(121) },
      { partnerKind: "estranho" },
    ];
    for (const extra of bodies) {
      const response = await create("VALIDO", extra);
      expect(response.statusCode, JSON.stringify(extra)).toBe(422);
      expect(response.json()).toEqual({ code: "invalid_request" });
    }
    expect(await run("select id from referral_codes")).toEqual([]);
    expect(await audit()).toEqual([]);
  });

  it("corpo malformado: 422", async () => {
    const response = await h.app.inject({
      method: "POST",
      url: URL,
      remoteAddress: nextIp(),
      headers: { "content-type": "application/json", origin: ORIGIN, cookie: session },
      payload: "{nao e json",
    });
    expect(response.statusCode).toBe(422);
    expect(response.json()).toEqual({ code: "invalid_request" });
  });

  it("código repetido (mesmo com espaço e minúsculas): 409 `referral_code_taken`, sem vazar o outro cadastro nem gravar trilha", async () => {
    const first = await create("DUPLICADO", { partnerName: "Parceiro Original" });
    expect(first.statusCode).toBe(201);
    const second = await create(" duplicado ", { partnerName: "Outro Nome" });
    expect(second.statusCode).toBe(409);
    expect(second.json()).toEqual({ code: "referral_code_taken" });
    expect(second.body).not.toContain("Original");
    expect(await run("select partner_name from referral_codes")).toEqual([
      { partner_name: "Parceiro Original" },
    ]);
    expect(await audit()).toHaveLength(1);
  });

  it("dois pedidos simultâneos do mesmo código: um 201, um 409, uma linha e uma trilha", async () => {
    const results = await Promise.all([create("CORRIDA"), create("CORRIDA")]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([201, 409]);
    expect(await run("select id from referral_codes")).toHaveLength(1);
    expect(await audit()).toHaveLength(1);
  });

  /**
   * Linha do mesmo código inserida e NÃO commitada noutra conexão: o POST concorrente fica
   * esperando o índice único e só decide depois do fim da outra transação.
   */
  async function raceAgainstUncommitted(finish: "commit" | "rollback") {
    const conn = await h.db.admin.connect();
    try {
      await conn.query("begin");
      await conn.query(
        "insert into referral_codes (id, code, partner_name, partner_kind) values ($1, 'CORRIDA-DET', 'Parceiro da Outra Conexão', 'other')",
        [uuidv7()],
      );
      const pending = create("corrida-det");
      const deadline = Date.now() + 10_000;
      for (;;) {
        const waiting = await run(
          "select 1 from pg_stat_activity where wait_event_type = 'Lock' and query ilike '%insert into \"referral_codes\"%'",
        );
        if (waiting.length > 0) break;
        if (Date.now() > deadline) throw new Error("a inserção não ficou esperando o índice");
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      await conn.query(finish);
      return await pending;
    } finally {
      await conn.query("rollback").catch(() => undefined);
      conn.release();
    }
  }

  it("corrida determinística: a outra conexão confirma o mesmo código, o POST espera e dá 409 (sem 500 e sem trilha)", async () => {
    const response = await raceAgainstUncommitted("commit");
    expect(response.statusCode, response.body).toBe(409);
    expect(response.json()).toEqual({ code: "referral_code_taken" });
    expect(response.body).not.toContain("Outra Conexão");
    expect(await run("select partner_name from referral_codes")).toEqual([
      { partner_name: "Parceiro da Outra Conexão" },
    ]);
    expect(await audit()).toEqual([]);
  });

  it("corrida determinística: a outra conexão desfaz, o POST espera e cria o código com a trilha", async () => {
    const response = await raceAgainstUncommitted("rollback");
    expect(response.statusCode, response.body).toBe(201);
    expect(await run("select code from referral_codes")).toEqual([{ code: "CORRIDA-DET" }]);
    expect(await audit()).toHaveLength(1);
  });

  it("sem conseguir gravar a trilha, o código não é criado", async () => {
    await run("revoke insert on internal_audit from app_internal");
    try {
      const response = await create("SEMTRILHA");
      expect(response.statusCode).toBe(500);
      expect(response.json()).toEqual({ code: "internal" });
    } finally {
      await run("grant insert on internal_audit to app_internal");
    }
    expect(await run("select id from referral_codes")).toEqual([]);
  });
});

describe("PATCH /api/internal/referral-codes/:id", () => {
  it("desativa e reativa; só a situação muda; a trilha guarda antes e depois", async () => {
    const id = await seedCode("MUDA", "Parceiro Original");
    const off = await patch(`${URL}/${id}`, { active: false }, session);
    expect(off.statusCode, off.body).toBe(200);
    expect(internalReferralCodeSchema.parse(off.json())).toMatchObject({
      id,
      code: "MUDA",
      partnerName: "Parceiro Original",
      active: false,
    });
    const on = await patch(`${URL}/${id}`, { active: true }, session);
    expect(on.json().active).toBe(true);
    expect(await audit()).toEqual([
      {
        actor_user_id: staffUserId,
        action: "referral_code.update",
        tenant_id: null,
        target: id,
        metadata: { changed: ["active"], active: { before: true, after: false } },
      },
      {
        actor_user_id: staffUserId,
        action: "referral_code.update",
        tenant_id: null,
        target: id,
        metadata: { changed: ["active"], active: { before: false, after: true } },
      },
    ]);
  });

  it("sem conseguir gravar a trilha, o PATCH dá 500 e o código não muda", async () => {
    const id = await seedCode("SEMTRILHA-PATCH", "Nome Velho");
    await run("revoke insert on internal_audit from app_internal");
    try {
      const response = await patch(
        `${URL}/${id}`,
        { active: false, partnerName: "Nome Novo" },
        session,
      );
      expect(response.statusCode).toBe(500);
      expect(response.json()).toEqual({ code: "internal" });
    } finally {
      await run("grant insert on internal_audit to app_internal");
    }
    expect(
      await run("select partner_name, active from referral_codes where id = $1", [id]),
    ).toEqual([{ partner_name: "Nome Velho", active: true }]);
    expect(await audit()).toEqual([]);
  });

  it("PATCH que não muda nada: 200 com o item atual, sem gravar e sem trilha", async () => {
    const id = await seedCode("IGUAL", "Mesmo Nome");
    await seedTenant(id);
    const same = await patch(`${URL}/${id}`, { partnerName: "Mesmo Nome", active: true }, session);
    expect(same.statusCode, same.body).toBe(200);
    expect(internalReferralCodeSchema.parse(same.json())).toMatchObject({
      id,
      code: "IGUAL",
      partnerName: "Mesmo Nome",
      active: true,
      accountCount: 1,
    });
    expect(await audit()).toEqual([]);
  });

  it("PATCH com um campo igual e outro diferente: a trilha lista só o que mudou", async () => {
    const id = await seedCode("MISTO", "Mesmo Nome");
    const response = await patch(
      `${URL}/${id}`,
      { partnerName: "Mesmo Nome", active: false },
      session,
    );
    expect(response.statusCode, response.body).toBe(200);
    const trail = await audit();
    expect(trail).toHaveLength(1);
    expect(trail[0]?.metadata).toEqual({
      changed: ["active"],
      active: { before: true, after: false },
    });
  });

  it("renomeia o parceiro sem gravar o nome na trilha; devolve a contagem de contas", async () => {
    const id = await seedCode("RENOME", "Nome Velho");
    await seedTenant(id);
    const response = await patch(`${URL}/${id}`, { partnerName: " Nome Novo " }, session);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({ partnerName: "Nome Novo", accountCount: 1 });
    const trail = await audit();
    expect(trail).toHaveLength(1);
    expect(trail[0]?.metadata).toEqual({ changed: ["partnerName"] });
    expect(JSON.stringify(trail)).not.toContain("Nome");
  });

  it("código, tipo, autor, data e corpo vazio: 422 sem mudar nada", async () => {
    const id = await seedCode("FIXO", "Parceiro");
    const bodies = [
      {},
      { code: "OUTRO" },
      { partnerKind: "accountant" },
      { createdBy: staffUserId },
      { createdAt: "2020-01-01T00:00:00.000Z" },
      { active: "sim" },
      { partnerName: "" },
    ];
    for (const body of bodies) {
      const response = await patch(`${URL}/${id}`, body, session);
      expect(response.statusCode, JSON.stringify(body)).toBe(422);
      expect(response.json()).toEqual({ code: "invalid_request" });
    }
    expect(await run("select code, partner_kind, active, created_by from referral_codes")).toEqual([
      { code: "FIXO", partner_kind: "other", active: true, created_by: null },
    ]);
    expect(await audit()).toEqual([]);
  });

  it("id que não existe ou malformado: 404 `not_found`, sem trilha", async () => {
    for (const id of [uuidv7(), "abc"]) {
      const response = await patch(`${URL}/${id}`, { active: false }, session);
      expect(response.statusCode, id).toBe(404);
      expect(response.json(), id).toEqual({ code: "not_found" });
    }
    expect(await audit()).toEqual([]);
  });
});

describe("GET /api/internal/accounts?referralCodeId=", () => {
  it("lista só as contas vindas do código; código sem contas ou desconhecido dá lista vazia", async () => {
    const x = await seedCode("FILTRO-X");
    const y = await seedCode("FILTRO-Y");
    const a1 = await seedTenant(x, "Veio do X 1");
    const a2 = await seedTenant(x, "Veio do X 2");
    await seedTenant(y, "Veio do Y");
    await seedTenant(null, "Sem código");
    const ask = async (id: string) => {
      const response = await get(`/api/internal/accounts?referralCodeId=${id}`, session);
      expect(response.statusCode, response.body).toBe(200);
      return internalAccountListSchema.parse(response.json());
    };
    expect((await ask(x)).items.map((item) => item.id).sort()).toEqual([a1, a2].sort());
    expect((await ask(uuidv7())).items).toEqual([]);
    const withSearch = internalAccountListSchema.parse(
      (await get(`/api/internal/accounts?referralCodeId=${x}&q=X 2`, session)).json(),
    );
    expect(withSearch.items.map((item) => item.id)).toEqual([a2]);
    const bad = await get("/api/internal/accounts?referralCodeId=abc", session);
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toEqual({ code: "invalid_request" });
  });
});

describe("log", () => {
  it("o código e o nome do parceiro nunca vão ao log", async () => {
    h.logLines.length = 0;
    const created = await create("SEGREDO-LOG", { partnerName: "Parceiro Reservado" });
    await create("SEGREDO-LOG", { partnerName: "Parceiro Reservado" });
    await patch(`${URL}/${created.json().id}`, { partnerName: "Reservado Novo" }, session);
    await get(URL, session);
    const logged = h.logLines.join("\n");
    expect(logged).not.toContain("SEGREDO-LOG");
    expect(logged).not.toContain("Reservado");
  });
});
