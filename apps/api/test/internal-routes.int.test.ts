import {
  internalAccountDetailSchema,
  internalAccountListSchema,
  internalAlertListSchema,
  internalExtendTrialSchema,
  internalHealthSchema,
  internalLimitsSchema,
  internalMeSchema,
  internalUsageSchema,
} from "@app/core/contracts";
import { uuidv7 } from "@app/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app";
import {
  type AuthHarness,
  HOUR,
  MINUTE,
  ORIGIN,
  SECOND,
  startAuthHarness,
} from "./support/auth-harness";
import { cookieJar, totp } from "./support/second-factor";

/**
 * Painel interno (RF38): a porta que enxerga todas as empresas. Só passa quem é da lista, com
 * sessão que passou pelo segundo fator há menos de 12 h; e só sai metadado.
 */
const PASSWORD = "senhaForte1";
const CNPJ = "11222333000181";
const SECRET_TEXT = "almoço fiado do seu Zé";
const FAILED_MESSAGE_ID = uuidv7();
const SECRET_TRANSCRIPTION = "paguei o gás do restaurante";
const SECRET_MEDIA = "media/nota-do-cliente.jpg";

let h: AuthHarness;
let counter = 0;
let ipCounter = 0;
const nextIp = () => `10.30.${Math.floor(ipCounter / 250)}.${++ipCounter % 250}`;

/** Duas empresas; a primeira com custo, falha de processamento, falha de envio e alerta. */
let a: { tenantId: string; userId: string; email: string };
let b: { tenantId: string; userId: string; email: string };

const run = async (sql: string, params: unknown[] = []) =>
  (await h.db.admin.query(sql, params)).rows;

async function createCompany(name: string) {
  const user = await h.createUser({ password: PASSWORD });
  const [row] = await run("select tenant_id from memberships where user_id = $1", [user.userId]);
  const tenantId = row.tenant_id as string;
  await run("update tenants set name = $2 where id = $1", [tenantId, name]);
  return { ...user, tenantId };
}

beforeAll(async () => {
  h = await startAuthHarness();
  a = await createCompany("Cantina");
  b = await createCompany("Boteco");
  await run("update tenants set cnpj = $2 where id = $1", [a.tenantId, CNPJ]);
  await run(
    `insert into inbound_messages
       (id, tenant_id, wa_message_id, type, text, transcription, media_key, raw, status, error,
        received_at, updated_at)
     values ($1, $2, 'wamid.falha', 'audio', $3, $4, $5, $6, 'failed', 'MediaUnavailable',
        '2026-11-09T10:00:00Z', '2026-11-09T10:00:05Z')`,
    [
      FAILED_MESSAGE_ID,
      a.tenantId,
      SECRET_TEXT,
      SECRET_TRANSCRIPTION,
      SECRET_MEDIA,
      JSON.stringify({ text: SECRET_TEXT }),
    ],
  );
  await run(
    `insert into whatsapp_status_events
       (id, tenant_id, wa_message_id, status, recipient_id, error_code, error_title, error_detail,
        raw, occurred_at)
     values ($1, $2, 'wamid.envio', 'failed', '5511988887777', 131047, 'Re-engagement message',
        $3, '{}', '2026-11-09T11:00:00Z')`,
    [uuidv7(), a.tenantId, SECRET_TEXT],
  );
  await run(
    `insert into ai_usage (id, tenant_id, provider, model, cost_usd_micros, created_at)
     values ($1, $2, 'anthropic', 'modelo', 1500, '2026-11-09T10:00:00Z')`,
    [uuidv7(), a.tenantId],
  );
  await run(
    `insert into internal_alerts
       (id, tenant_id, kind, month, value_usd_micros, threshold_usd_micros)
     values ($1, $2, 'monthly_cost', '2026-11-01', 6000000, 5000000)`,
    [uuidv7(), a.tenantId],
  );
}, 180_000);

afterAll(async () => {
  await h?.stop();
});

beforeEach(async () => {
  await h.reset();
  h.internalStaff.clear();
  await run("delete from internal_audit");
});

const post = (url: string, body: unknown, cookie?: string) => h.post(url, body, cookie, nextIp());
const get = (url: string, cookie?: string, headers: Record<string, string> = {}) =>
  h.app.inject({
    method: "GET",
    url,
    remoteAddress: nextIp(),
    headers: { ...headers, ...(cookie ? { cookie } : {}) },
  });

const passwordLogin = (email: string, rememberMe?: boolean) =>
  post("/api/auth/sign-in/email", { email, password: PASSWORD, rememberMe });

/** Pessoa da equipe sem empresa nenhuma, como a convidada por script. */
async function createLoneStaff(): Promise<{ userId: string; email: string }> {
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
  return { userId, email };
}

/** Ativa o segundo fator e faz o login em dois passos, como a tela. */
async function enroll(email: string) {
  const session = cookieJar(await passwordLogin(email));
  const enabled = await post("/api/auth/two-factor/enable", { password: PASSWORD }, session);
  expect(enabled.statusCode, enabled.body).toBe(200);
  const uri = (enabled.json() as { totpURI: string }).totpURI;
  const activated = await post("/api/auth/two-factor/verify-totp", { code: totp(uri) }, session);
  expect(activated.statusCode, activated.body).toBe(200);
  const activationSession = cookieJar(activated, session);
  h.clock.advance(31 * SECOND);
  const challenge = cookieJar(await passwordLogin(email));
  const verified = await post("/api/auth/two-factor/verify-totp", { code: totp(uri) }, challenge);
  expect(verified.statusCode, verified.body).toBe(200);
  return { uri, activationSession, session: h.sessionCookie(verified) };
}

async function staffWithSecondFactor() {
  const staff = await createLoneStaff();
  return { ...staff, ...(await enroll(staff.email)) };
}

const ROUTES = () => [
  "/api/internal/me",
  "/api/internal/accounts",
  `/api/internal/accounts/${a.tenantId}`,
  "/api/internal/usage?month=2026-11",
  "/api/internal/health",
  "/api/internal/alerts?month=2026-11",
];

async function expectRefused(cookie: string | undefined, status: number, code: string) {
  for (const url of ROUTES()) {
    const response = await get(url, cookie);
    expect(response.statusCode, url).toBe(status);
    expect(response.json().code, url).toBe(code);
    if (status === 403) expect(response.json(), url).toEqual({ code });
    expect(response.headers["cache-control"], url).toBe("no-store");
  }
  expect(await run("select id from internal_audit")).toEqual([]);
}

describe("guarda do painel interno", () => {
  it("sem sessão: 401 em todas as rotas, mesmo com parâmetro inválido", async () => {
    await expectRefused(undefined, 401, "UNAUTHORIZED");
    expect((await get("/api/internal/usage?month=13")).statusCode).toBe(401);
  });

  it("fora da lista: 403 `forbidden`, sem pista sobre a lista", async () => {
    await createLoneStaff();
    const owner = cookieJar(await passwordLogin(a.email));
    await expectRefused(owner, 403, "forbidden");
  });

  it("saiu da lista: a sessão com segundo fator deixa de valer", async () => {
    const staff = await staffWithSecondFactor();
    h.internalStaff.delete(staff.email);
    await expectRefused(staff.session, 403, "forbidden");
  });

  it("da lista sem segundo fator ativado: 403 `internal_second_factor_required`", async () => {
    const staff = await createLoneStaff();
    const session = cookieJar(await passwordLogin(staff.email));
    await expectRefused(session, 403, "internal_second_factor_required");
  });

  it("da lista que entrou por código no e-mail: 403, mesmo com 2FA ativado", async () => {
    const staff = await staffWithSecondFactor();
    h.clock.advance(2 * MINUTE);
    await h.requestCode(staff.email, nextIp());
    const byCode = await post("/api/auth/sign-in/email-otp", {
      email: staff.email,
      otp: h.lastCode(),
    });
    expect(byCode.statusCode, byCode.body).toBe(200);
    await expectRefused(cookieJar(byCode), 403, "internal_second_factor_required");
  });

  it("a sessão da ativação não abre o painel", async () => {
    const staff = await staffWithSecondFactor();
    await expectRefused(staff.activationSession, 403, "internal_second_factor_required");
  });

  it("segundo fator há 12 h ou mais não vale; há menos de 12 h vale", async () => {
    const staff = await staffWithSecondFactor();
    const mark = async (age: number) => {
      await run("update sessions set second_factor_at = $2 where user_id = $1", [
        staff.userId,
        new Date(Date.now() - age),
      ]);
    };
    await mark(13 * HOUR);
    await expectRefused(staff.session, 403, "internal_second_factor_required");
    await mark(12 * HOUR);
    await expectRefused(staff.session, 403, "internal_second_factor_required");
    await mark(12 * HOUR - MINUTE);
    expect((await get("/api/internal/me", staff.session)).statusCode).toBe(200);
  });

  it("marca na sessão com o 2FA da conta desligado não vale", async () => {
    const staff = await staffWithSecondFactor();
    await run("update users set two_factor_enabled = false where id = $1", [staff.userId]);
    await expectRefused(staff.session, 403, "internal_second_factor_required");
  });

  it("não depende de `fr_ctx` nem de `X-Context`", async () => {
    const staff = await staffWithSecondFactor();
    const plain = await get("/api/internal/accounts", staff.session);
    const withContext = await get(
      "/api/internal/accounts",
      `${staff.session}; __Secure-fr_ctx=${a.tenantId}.all`,
      { "x-context": `${a.tenantId}.all` },
    );
    expect(plain.statusCode).toBe(200);
    expect(withContext.json()).toEqual(plain.json());
  });
});

describe("leituras", () => {
  let session: string;
  let staffUserId: string;

  beforeEach(async () => {
    const staff = await staffWithSecondFactor();
    session = staff.session;
    staffUserId = staff.userId;
  });

  const ok = async (url: string) => {
    const response = await get(url, session);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    return response;
  };

  const audit = () => run("select actor_user_id, action, tenant_id from internal_audit");

  it("/me devolve só o e-mail", async () => {
    const [user] = await run("select email from users where id = $1", [staffUserId]);
    expect(internalMeSchema.parse((await ok("/api/internal/me")).json())).toEqual({
      email: user.email,
    });
  });

  it("/accounts lista as duas empresas, busca, pagina e não grava trilha", async () => {
    const list = internalAccountListSchema.parse((await ok("/api/internal/accounts")).json());
    expect(list.items.map((item) => item.name)).toEqual(
      expect.arrayContaining(["Cantina", "Boteco"]),
    );
    expect(list.items.find((item) => item.id === a.tenantId)?.hasAlert).toBe(true);

    const found = internalAccountListSchema.parse(
      (await ok(`/api/internal/accounts?q=${CNPJ}`)).json(),
    );
    expect(found.items.map((item) => item.id)).toEqual([a.tenantId]);

    const first = internalAccountListSchema.parse(
      (await ok("/api/internal/accounts?limit=1")).json(),
    );
    const second = internalAccountListSchema.parse(
      (await ok(`/api/internal/accounts?limit=1&cursor=${first.nextCursor}`)).json(),
    );
    expect(second.items[0]?.id).not.toBe(first.items[0]?.id);
    expect(await audit()).toEqual([]);
  });

  it("/accounts/:id devolve o detalhe e grava `account.view` com quem está na sessão", async () => {
    const detail = internalAccountDetailSchema.parse(
      (await ok(`/api/internal/accounts/${a.tenantId}?actorUserId=${b.userId}`)).json(),
    );
    expect(detail).toMatchObject({ id: a.tenantId, name: "Cantina", cnpj: CNPJ });
    expect(await audit()).toEqual([
      { actor_user_id: staffUserId, action: "account.view", tenant_id: a.tenantId },
    ]);
  });

  it("sem conseguir gravar a trilha, o detalhe não sai", async () => {
    await run("revoke insert on internal_audit from app_internal");
    try {
      const response = await get(`/api/internal/accounts/${a.tenantId}`, session);
      expect(response.statusCode).toBe(500);
      expect(response.json()).toEqual({ code: "internal" });
    } finally {
      await run("grant insert on internal_audit to app_internal");
    }
  });

  it("conta que não existe ou id malformado: 404, sem trilha", async () => {
    for (const id of [uuidv7(), "abc"]) {
      const response = await get(`/api/internal/accounts/${id}`, session);
      expect(response.statusCode, id).toBe(404);
      expect(response.json(), id).toEqual({ code: "not_found" });
    }
    expect(await audit()).toEqual([]);
  });

  it("consulta inválida: 400 `invalid_request`", async () => {
    for (const url of [
      "/api/internal/accounts?q=",
      "/api/internal/accounts?limit=0",
      "/api/internal/accounts?cursor=lixo",
      "/api/internal/accounts?tenantId=x",
      "/api/internal/usage",
      "/api/internal/usage?month=2026-13",
      "/api/internal/alerts",
      "/api/internal/alerts?month=2026-11-01",
    ]) {
      const response = await get(url, session);
      expect(response.statusCode, url).toBe(400);
      expect(response.json(), url).toEqual({ code: "invalid_request" });
    }
  });

  it("/usage soma o custo do mês por empresa", async () => {
    const usage = internalUsageSchema.parse((await ok("/api/internal/usage?month=2026-11")).json());
    expect(usage.items.find((item) => item.tenant.id === a.tenantId)?.totalCostUsdMicros).toBe(
      1500,
    );
    expect(usage.totals.totalCostUsdMicros).toBe(1500);
  });

  it("/health mostra horário, tipo, empresa e código da falha, nunca o conteúdo (CA01)", async () => {
    const response = await ok("/api/internal/health");
    const health = internalHealthSchema.parse(response.json());

    expect(health.failures).toEqual([
      {
        id: FAILED_MESSAGE_ID,
        receivedAt: "2026-11-09T10:00:00.000000Z",
        type: "audio",
        tenant: { id: a.tenantId, name: "Cantina" },
        errorCode: "MediaUnavailable",
      },
    ]);
    expect(health.sendFailures).toEqual([
      {
        occurredAt: "2026-11-09T11:00:00.000000Z",
        tenant: { id: a.tenantId, name: "Cantina" },
        errorCode: 131047,
        errorTitle: "Re-engagement message",
      },
    ]);
    for (const forbidden of [
      SECRET_TEXT,
      SECRET_TRANSCRIPTION,
      SECRET_MEDIA,
      '"text"',
      '"transcription"',
      '"mediaKey"',
      "5511988887777",
    ]) {
      expect(response.body, forbidden).not.toContain(forbidden);
    }
  });

  it("/alerts lista os alertas do mês", async () => {
    const alerts = internalAlertListSchema.parse(
      (await ok("/api/internal/alerts?month=2026-11")).json(),
    );
    expect(alerts.items.map((item) => [item.tenant.id, item.kind])).toEqual([
      [a.tenantId, "monthly_cost"],
    ]);
  });
});

describe("limites e teste (F10b, RF21, C10, C11)", () => {
  const DAY = 24 * HOUR;
  let session: string;
  let staffUserId: string;

  beforeEach(async () => {
    await run("truncate tenant_limit_overrides");
    await run("update tenants set trial_started_at = null, trial_ends_at = null");
    const staff = await staffWithSecondFactor();
    session = staff.session;
    staffUserId = staff.userId;
  });

  const send = (method: "PUT" | "POST", url: string, body: unknown, cookie?: string) =>
    h.app.inject({
      method,
      url,
      remoteAddress: nextIp(),
      headers: {
        "content-type": "application/json",
        origin: ORIGIN,
        ...(cookie ? { cookie } : {}),
      },
      payload: JSON.stringify(body),
    });
  /** `cookie` omitido usa a sessão da equipe; `null` envia sem sessão. */
  const cookieOf = (cookie: string | null | undefined) =>
    cookie === null ? undefined : (cookie ?? session);
  const putLimits = (id: string, body: unknown, cookie?: string | null) =>
    send("PUT", `/api/internal/accounts/${id}/limits`, body, cookieOf(cookie));
  const extend = (id: string, body: unknown, cookie?: string | null) =>
    send("POST", `/api/internal/accounts/${id}/extend-trial`, body, cookieOf(cookie));

  const OWN = {
    monthlyLimitUsdMicros: 2_000_000,
    perMessageRefUsdMicros: null,
    queriesPerMonth: 10,
  };
  const overrides = async () =>
    (
      await run(
        "select tenant_id, ai_cost_limit_usd_micros, whatsapp_queries_per_month from tenant_limit_overrides",
      )
    ).length;
  const audit = () => run("select actor_user_id, action, tenant_id, metadata from internal_audit");

  it("sem sessão: 401; fora da lista: 403; sem segundo fator: 403; nada é gravado", async () => {
    expect((await putLimits(a.tenantId, OWN, null)).statusCode).toBe(401);
    expect((await extend(a.tenantId, { days: 5 }, null)).statusCode).toBe(401);

    const owner = cookieJar(await passwordLogin(a.email));
    for (const response of [
      await putLimits(a.tenantId, OWN, owner),
      await extend(a.tenantId, { days: 5 }, owner),
    ]) {
      expect(response.statusCode).toBe(403);
      expect(response.json()).toEqual({ code: "forbidden" });
    }

    const lone = await createLoneStaff();
    const noSecondFactor = cookieJar(await passwordLogin(lone.email));
    for (const response of [
      await putLimits(a.tenantId, OWN, noSecondFactor),
      await extend(a.tenantId, { days: 5 }, noSecondFactor),
    ]) {
      expect(response.statusCode).toBe(403);
      expect(response.json()).toEqual({ code: "internal_second_factor_required" });
    }
    expect(await overrides()).toBe(0);
    expect(
      (await run("select trial_ends_at from tenants where id = $1", [a.tenantId]))[0]
        ?.trial_ends_at,
    ).toBeNull();
    expect(await audit()).toEqual([]);
  });

  describe("PUT /accounts/:id/limits", () => {
    it("grava, devolve a sobreposição e o valor efetivo, e deixa a trilha com antes e depois", async () => {
      const response = await putLimits(a.tenantId, OWN);

      expect(response.statusCode, response.body).toBe(200);
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(internalLimitsSchema.parse(response.json())).toEqual({
        overrides: OWN,
        effective: {
          monthlyLimitUsdMicros: 2_000_000,
          perMessageRefUsdMicros: 15_000,
          perMessageMinMessages: 30,
          queriesPerMonth: 10,
        },
      });
      expect(await audit()).toEqual([
        {
          actor_user_id: staffUserId,
          action: "tenant.limits.set",
          tenant_id: a.tenantId,
          metadata: {
            before: {
              monthlyLimitUsdMicros: null,
              perMessageRefUsdMicros: null,
              queriesPerMonth: null,
            },
            after: OWN,
          },
        },
      ]);
      const detail = internalAccountDetailSchema.parse(
        (await get(`/api/internal/accounts/${a.tenantId}`, session)).json(),
      );
      expect(detail.limits.overrides).toEqual(OWN);
    });

    it("não afeta a outra empresa", async () => {
      await putLimits(a.tenantId, OWN);
      const other = internalAccountDetailSchema.parse(
        (await get(`/api/internal/accounts/${b.tenantId}`, session)).json(),
      );
      expect(other.limits.overrides).toEqual({
        monthlyLimitUsdMicros: null,
        perMessageRefUsdMicros: null,
        queriesPerMonth: null,
      });
    });

    it("duas vezes o mesmo corpo deixam uma linha só", async () => {
      expect((await putLimits(a.tenantId, OWN)).statusCode).toBe(200);
      expect((await putLimits(a.tenantId, OWN)).statusCode).toBe(200);
      expect(await overrides()).toBe(1);
    });

    it("`null` nas três chaves volta ao padrão", async () => {
      await putLimits(a.tenantId, OWN);
      const response = await putLimits(a.tenantId, {
        monthlyLimitUsdMicros: null,
        perMessageRefUsdMicros: null,
        queriesPerMonth: null,
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().effective).toMatchObject({
        monthlyLimitUsdMicros: 5_000_000,
        queriesPerMonth: 300,
      });
    });

    it("corpo inválido: 422 `invalid_request`, sem escrita nem trilha", async () => {
      const valid = {
        monthlyLimitUsdMicros: null,
        perMessageRefUsdMicros: null,
        queriesPerMonth: null,
      };
      for (const body of [
        { ...valid, queriesPerMonth: -1 },
        { ...valid, monthlyLimitUsdMicros: -5 },
        { ...valid, perMessageRefUsdMicros: 1.5 },
        { ...valid, queriesPerMonth: "10" },
        { ...valid, queriesPerMonth: 2_147_483_648 },
        { monthlyLimitUsdMicros: null },
        { ...valid, extra: 1 },
        [],
        null,
      ]) {
        const response = await putLimits(a.tenantId, body);
        expect(response.statusCode, JSON.stringify(body)).toBe(422);
        expect(response.json(), JSON.stringify(body)).toEqual({ code: "invalid_request" });
      }
      expect(await overrides()).toBe(0);
      expect(await audit()).toEqual([]);
    });

    it("empresa que não existe ou id malformado: 404 `not_found`", async () => {
      for (const id of [uuidv7(), "abc"]) {
        const response = await putLimits(id, OWN);
        expect(response.statusCode, id).toBe(404);
        expect(response.json(), id).toEqual({ code: "not_found" });
      }
      expect(await audit()).toEqual([]);
    });

    it("sem conseguir gravar a trilha, o limite também não fica", async () => {
      await run("revoke insert on internal_audit from app_internal");
      try {
        const response = await putLimits(a.tenantId, OWN);
        expect(response.statusCode).toBe(500);
        expect(response.json()).toEqual({ code: "internal" });
      } finally {
        await run("grant insert on internal_audit to app_internal");
      }
      expect(await overrides()).toBe(0);
    });
  });

  describe("POST /accounts/:id/extend-trial", () => {
    const status = async (id: string) =>
      (
        await run("select status, trial_started_at, trial_ends_at from tenants where id = $1", [id])
      )[0];

    it("estender 30 dias move `trial_ends_at` e não muda o status", async () => {
      const end = new Date(Date.now() + 2 * DAY);
      await run("update tenants set trial_ends_at = $2 where id = $1", [a.tenantId, end]);
      const before = await status(a.tenantId);

      const response = await extend(a.tenantId, { days: 30 });

      expect(response.statusCode, response.body).toBe(200);
      const body = internalExtendTrialSchema.parse(response.json());
      const expected = new Date(end.getTime() + 30 * DAY);
      expect(new Date(body.trialEndsAt)).toEqual(expected);
      expect(await status(a.tenantId)).toEqual({ ...before, trial_ends_at: expected });
      expect(await audit()).toEqual([
        {
          actor_user_id: staffUserId,
          action: "tenant.trial.extend",
          tenant_id: a.tenantId,
          metadata: { before: end.toISOString(), after: expected.toISOString(), days: 30 },
        },
      ]);
    });

    it("não afeta a outra empresa", async () => {
      await extend(a.tenantId, { days: 5 });
      expect((await status(b.tenantId))?.trial_ends_at).toBeNull();
    });

    it("dias fora de 1 a 90, não inteiros ou campo extra: 422, sem escrita nem trilha", async () => {
      for (const body of [
        { days: 0 },
        { days: -3 },
        { days: 91 },
        { days: 1.5 },
        { days: "5" },
        {},
        { days: 5, x: 1 },
        null,
      ]) {
        const response = await extend(a.tenantId, body);
        expect(response.statusCode, JSON.stringify(body)).toBe(422);
        expect(response.json(), JSON.stringify(body)).toEqual({ code: "invalid_request" });
      }
      expect((await status(a.tenantId))?.trial_ends_at).toBeNull();
      expect(await audit()).toEqual([]);
    });

    it("empresa que não existe ou id malformado: 404 `not_found`", async () => {
      for (const id of [uuidv7(), "abc"]) {
        const response = await extend(id, { days: 5 });
        expect(response.statusCode, id).toBe(404);
        expect(response.json(), id).toEqual({ code: "not_found" });
      }
      expect(await audit()).toEqual([]);
    });

    it("sem conseguir gravar a trilha, o prazo não muda", async () => {
      await run("revoke insert on internal_audit from app_internal");
      try {
        expect((await extend(a.tenantId, { days: 5 })).statusCode).toBe(500);
      } finally {
        await run("grant insert on internal_audit to app_internal");
      }
      expect((await status(a.tenantId))?.trial_ends_at).toBeNull();
    });
  });

  describe("corpo ilegível: a guarda vem antes de ler o corpo", () => {
    const LIMITS = () => `/api/internal/accounts/${a.tenantId}/limits`;
    const TRIAL = () => `/api/internal/accounts/${a.tenantId}/extend-trial`;
    const raw = (method: "PUT" | "POST", url: string, payload: string, cookie?: string) =>
      h.app.inject({
        method,
        url,
        remoteAddress: nextIp(),
        headers: {
          "content-type": "application/json",
          origin: ORIGIN,
          ...(cookie ? { cookie } : {}),
        },
        payload,
      });
    const cases = () =>
      [
        ["PUT", LIMITS()],
        ["POST", TRIAL()],
      ] as const;

    it("com a sessão da equipe: JSON malformado ou corpo vazio dão 422 `invalid_request`", async () => {
      for (const [method, url] of cases()) {
        for (const payload of ["{", ""]) {
          const response = await raw(method, url, payload, session);
          expect(response.statusCode, `${method} ${JSON.stringify(payload)}`).toBe(422);
          expect(response.json()).toEqual({ code: "invalid_request" });
        }
      }
      expect(await audit()).toEqual([]);
    });

    it("sem sessão: 401, mesmo com corpo ilegível", async () => {
      for (const [method, url] of cases()) {
        for (const payload of ["{", ""]) {
          expect((await raw(method, url, payload)).statusCode, `${method} ${payload}`).toBe(401);
        }
      }
    });

    it("fora da lista e sem segundo fator: 403, mesmo com corpo ilegível", async () => {
      const owner = cookieJar(await passwordLogin(a.email));
      const lone = await createLoneStaff();
      const noSecondFactor = cookieJar(await passwordLogin(lone.email));
      for (const [method, url] of cases()) {
        for (const payload of ["{", ""]) {
          const outside = await raw(method, url, payload, owner);
          expect(outside.statusCode, `${method} fora da lista`).toBe(403);
          expect(outside.json()).toEqual({ code: "forbidden" });
          const noFactor = await raw(method, url, payload, noSecondFactor);
          expect(noFactor.statusCode, `${method} sem 2FA`).toBe(403);
          expect(noFactor.json()).toEqual({ code: "internal_second_factor_required" });
        }
      }
    });

    it("o corpo enviado não vai para o log", async () => {
      h.logLines.length = 0;
      await raw("PUT", LIMITS(), '{"queriesPerMonth": "segredo-ilegivel"', session);
      await raw("PUT", LIMITS(), '{"queriesPerMonth": "segredo-sem-sessao"', undefined);
      const log = h.logLines.join("");
      expect(log).not.toContain("segredo-ilegivel");
      expect(log).not.toContain("segredo-sem-sessao");
    });
  });

  it("o corpo da requisição não vai para o log", async () => {
    h.logLines.length = 0;
    await putLimits(a.tenantId, { ...OWN, queriesPerMonth: 123_456_789 });
    await putLimits(a.tenantId, { queriesPerMonth: "segredo-no-corpo" });
    const log = h.logLines.join("");
    expect(log).not.toContain("123456789");
    expect(log).not.toContain("segredo-no-corpo");
  });
});

describe("log de requisição (RNF11)", () => {
  it("a busca (CNPJ, final do celular) não vai para o log, nem em endereço inexistente", async () => {
    const staff = await staffWithSecondFactor();
    h.logLines.length = 0;
    for (const url of [
      `/api/internal/accounts?q=${CNPJ}`,
      `/api/internal/accounts/?q=${CNPJ}`,
      `/api/internal/nada?q=${CNPJ}`,
      `/api/internal?q=${CNPJ}`,
    ]) {
      await get(url, staff.session);
    }
    expect((await get(`/api/internal/nada?q=${CNPJ}`)).json()).toEqual({ code: "not_found" });
    const log = h.logLines.join("");
    expect(log).toContain("/api/internal/accounts");
    expect(log).not.toContain(CNPJ);
    expect(log).not.toContain(staff.email);
  });

  it("sem o banco interno as rotas não existem, e a busca também não vai para o log", async () => {
    const lines: string[] = [];
    const app = buildApp(
      { LOG_LEVEL: "debug", APP_URL: ORIGIN },
      { logStream: { write: (line) => lines.push(line) } },
    );
    const response = await app.inject({ method: "GET", url: `/api/internal/accounts?q=${CNPJ}` });
    expect(response.statusCode).toBe(404);
    expect(lines.join("")).not.toContain(CNPJ);
    await app.close();
  });
});

describe("404 de toda a API (RNF11)", () => {
  it("caminho desconhecido não loga nem devolve a busca: caixa, barra dupla e prefixo parecido", async () => {
    h.logLines.length = 0;
    for (const url of [
      `/API/internal/accounts?q=${CNPJ}`,
      `//api/internal/accounts?q=${CNPJ}`,
      `/api//internal/accounts?q=${CNPJ}`,
      `/api/internalx?q=${CNPJ}`,
      `/qualquer?q=${CNPJ}`,
    ]) {
      const response = await get(url);
      expect(response.statusCode, url).toBe(404);
      expect(response.json(), url).toEqual({ code: "not_found" });
    }
    const log = h.logLines.join("");
    expect(log).toContain("/api/internalx");
    expect(log).not.toContain(CNPJ);
  });
});

describe("HEAD /api/internal/accounts/:id", () => {
  const head = (cookie?: string) =>
    h.app.inject({
      method: "HEAD",
      url: `/api/internal/accounts/${a.tenantId}`,
      remoteAddress: nextIp(),
      headers: cookie ? { cookie } : {},
    });

  it("sem sessão: 401 e nada na trilha", async () => {
    expect((await head()).statusCode).toBe(401);
    expect(await run("select id from internal_audit")).toEqual([]);
  });

  it("com sessão válida: passa pela guarda e grava `account.view`", async () => {
    const staff = await staffWithSecondFactor();
    const response = await head(staff.session);
    expect(response.statusCode).toBe(200);
    expect(response.body).toBe("");
    expect(await run("select actor_user_id, action, tenant_id from internal_audit")).toEqual([
      { actor_user_id: staff.userId, action: "account.view", tenant_id: a.tenantId },
    ]);
  });
});

describe("GET /api/me e a equipe", () => {
  const me = async (cookie: string) => {
    const response = await h.me(cookie);
    expect(response.statusCode, response.body).toBe(200);
    return response.json();
  };
  const login = async (email: string) => cookieJar(await passwordLogin(email));

  it("quem tem empresa vê `internalStaff` conforme a lista", async () => {
    const session = await login(a.email);
    expect(await me(session)).toMatchObject({ access: "full", internalStaff: false });
    h.internalStaff.add(a.email);
    expect(await me(session)).toMatchObject({ access: "full", internalStaff: true });
  });

  it("da lista sem empresa: estado `internal`, sem empresa nem contexto", async () => {
    const staff = await createLoneStaff();
    const response = await h.me(await login(staff.email));
    expect(response.json()).toEqual({
      access: "internal",
      userId: staff.userId,
      name: "Equipe",
      email: staff.email,
      internalStaff: true,
    });
    expect(String(response.headers["set-cookie"] ?? "")).not.toContain("fr_ctx");
  });

  it("da lista cujo vínculo não serve ao painel (empresa encerrada): `internal`, não 401", async () => {
    const closed = await createCompany("Fechada");
    const session = await login(closed.email);
    await run("update tenants set status = 'closed' where id = $1", [closed.tenantId]);
    expect((await h.me(session)).statusCode).toBe(401);
    h.internalStaff.add(closed.email);
    expect(await me(session)).toMatchObject({ access: "internal", internalStaff: true });
  });

  it("fora da lista sem empresa continua restrito", async () => {
    const staff = await createLoneStaff();
    const session = await login(staff.email);
    h.internalStaff.delete(staff.email);
    expect(await me(session)).toMatchObject({ access: "restricted", internalStaff: false });
  });

  it("sem sessão continua 401", async () => {
    expect((await h.me()).statusCode).toBe(401);
  });
});
