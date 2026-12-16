import { createHmac } from "node:crypto";
import { uuidv7 } from "@app/db";
import { hashPassword } from "better-auth/crypto";
import type { LightMyRequestResponse } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { toWebHeaders } from "../src/http/auth/require-session";
import {
  type AuthHarness,
  HOUR,
  MINUTE,
  SECOND,
  setCookies,
  startAuthHarness,
} from "./support/auth-harness";

/**
 * Segundo fator da equipe interna (RF38.Obs1; desenho da F10, §6.1, C6, C7, C20, C22). A marca
 * `second_factor_at` é o que abre o painel interno: só o login em dois passos pode dá-la.
 */
const PASSWORD = "senhaForte1";
const OTHER_PASSWORD = "outraSenha22";
const ENABLE = "/api/auth/two-factor/enable";
const VERIFY_TOTP = "/api/auth/two-factor/verify-totp";
const VERIFY_BACKUP = "/api/auth/two-factor/verify-backup-code";
const SESSION = "__Secure-better-auth.session_token";
const CHALLENGE = "__Secure-better-auth.two_factor";
const TRUST = "__Secure-better-auth.trust_device";

let h: AuthHarness;
let counter = 0;
let ipCounter = 0;
const nextIp = () => `10.20.${Math.floor(ipCounter / 250)}.${++ipCounter % 250}`;

beforeAll(async () => {
  h = await startAuthHarness();
}, 180_000);

afterAll(async () => {
  await h?.stop();
});

beforeEach(async () => {
  await h.reset();
  h.internalStaff.clear();
});

const rows = async (sql: string, params: unknown[] = []) =>
  (await h.db.admin.query(sql, params)).rows;

function staffEmail(): string {
  const email = `equipe${++counter}@produto.test`;
  h.internalStaff.add(email);
  return email;
}

/** Cookies que o navegador guardaria depois da resposta, por cima dos que já tinha. */
function jar(response: LightMyRequestResponse, previous = ""): string {
  const kept = new Map<string, string>();
  const put = (pair: string) => {
    const at = pair.indexOf("=");
    kept.set(pair.slice(0, at), pair.slice(at + 1));
  };
  for (const pair of previous.split("; ").filter(Boolean)) put(pair);
  for (const cookie of setCookies(response)) {
    const [pair = ""] = cookie.split(";");
    if (/max-age=0(;|$)/i.test(cookie)) kept.delete(pair.slice(0, pair.indexOf("=")));
    else put(pair);
  }
  return [...kept].map(([name, value]) => `${name}=${value}`).join("; ");
}

const post = (url: string, body: unknown, cookie?: string) => h.post(url, body, cookie, nextIp());

const passwordLogin = (email: string, password = PASSWORD, rememberMe?: boolean) =>
  post("/api/auth/sign-in/email", { email, password, rememberMe });

/** Login por código, respeitando os 60 s entre envios (RF02.R4). */
async function codeLogin(email: string): Promise<LightMyRequestResponse> {
  h.clock.advance(2 * MINUTE);
  await h.requestCode(email, nextIp());
  return post("/api/auth/sign-in/email-otp", { email, otp: h.lastCode() });
}

/** TOTP (RFC 6238) do segredo que vem na URI, no passo atual mais `offset`. */
function totp(uri: string, offset = 0): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const secret = new URL(uri).searchParams.get("secret") ?? "";
  const bits = [...secret.replace(/=+$/, "")]
    .map((char) => alphabet.indexOf(char).toString(2).padStart(5, "0"))
    .join("");
  const key = Buffer.from(bits.match(/.{8}/g)?.map((byte) => Number.parseInt(byte, 2)) ?? []);
  const step = Buffer.alloc(8);
  step.writeBigUInt64BE(BigInt(Math.floor(Date.now() / (30 * SECOND)) + offset));
  const digest = createHmac("sha1", key).update(step).digest();
  const at = (digest[digest.length - 1] as number) & 0x0f;
  return String((digest.readUInt32BE(at) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

/** Um código de 6 dígitos que não vale em nenhum passo aceito. */
function wrongCode(uri: string): string {
  const valid = new Set([-2, -1, 0, 1, 2].map((offset) => totp(uri, offset)));
  let code = 0;
  while (valid.has(String(code).padStart(6, "0"))) code += 1;
  return String(code).padStart(6, "0");
}

async function createStaff(options: { membership?: boolean } = {}) {
  const email = staffEmail();
  if (options.membership !== false) {
    const user = await h.createUser({ email, password: PASSWORD });
    return { ...user, email };
  }
  return { userId: await createLoneUser(email, PASSWORD), email };
}

/** Usuário sem vínculo nenhum (equipe convidada por script, ou estranho). */
async function createLoneUser(email: string, password?: string): Promise<string> {
  const userId = uuidv7();
  await rows(
    "insert into users (id, name, email, email_verified) values ($1, 'Equipe', $2, true)",
    [userId, email],
  );
  if (password !== undefined) {
    await rows(
      `insert into accounts (id, account_id, provider_id, user_id, password)
       values ($1, $2::text, 'credential', $2::uuid, $3)`,
      [uuidv7(), userId, await hashPassword(password)],
    );
  }
  return userId;
}

interface Secret {
  uri: string;
  backupCodes: string[];
}

/** Ativa o segundo fator como a tela faz: senha, `enable`, primeiro código. */
async function activate(email: string, password = PASSWORD) {
  const login = await passwordLogin(email, password);
  expect(login.statusCode, login.body).toBe(200);
  const session = jar(login);
  const enabled = await post(ENABLE, { password }, session);
  expect(enabled.statusCode, enabled.body).toBe(200);
  const body = enabled.json() as { totpURI: string; backupCodes: string[] };
  const secret: Secret = { uri: body.totpURI, backupCodes: body.backupCodes };
  const verified = await post(VERIFY_TOTP, { code: totp(secret.uri) }, session);
  expect(verified.statusCode, verified.body).toBe(200);
  return { secret, login, verified, before: session, after: jar(verified, session) };
}

async function enrolledStaff(options: { membership?: boolean } = {}) {
  const staff = await createStaff(options);
  const { secret } = await activate(staff.email);
  await rows("delete from sessions");
  await rows("delete from auth_audit");
  return { ...staff, secret };
}

/** Primeiro passo do login de quem tem segundo fator. */
async function challenge(email: string, password = PASSWORD, rememberMe?: boolean) {
  const response = await passwordLogin(email, password, rememberMe);
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json()).toEqual({ twoFactorRedirect: true, twoFactorMethods: ["totp"] });
  return jar(response);
}

const sessionsOf = (userId: string) =>
  rows(
    `select id, second_factor_at, keep_connected, expires_at from sessions
     where user_id = $1 order by created_at`,
    [userId],
  );

const auditOf = async (userId: string) =>
  (await rows("select event from auth_audit where user_id = $1 order by created_at", [userId])).map(
    (row) => row.event as string,
  );

const factorOf = async (userId: string) =>
  (
    await rows("select secret, backup_codes, verified from two_factors where user_id = $1", [
      userId,
    ])
  ).at(0);

/** O que a guarda do painel interno lê da sessão. */
const read = (cookie: string) =>
  h.gateway.readSession(toWebHeaders({ headers: { cookie } } as never));

describe("ativação do segundo fator", () => {
  it("quem é da lista ativa com senha e código; a sessão da ativação não recebe a marca", async () => {
    const staff = await createStaff();
    const { secret, verified, after } = await activate(staff.email);

    expect(secret.uri).toMatch(/^otpauth:\/\/totp\/Financeiro%20Restaurantes:/);
    expect(secret.backupCodes).toHaveLength(10);
    expect(verified.statusCode).toBe(200);
    const [user] = await rows("select two_factor_enabled from users where id = $1", [staff.userId]);
    expect(user.two_factor_enabled).toBe(true);
    expect((await factorOf(staff.userId))?.verified).toBe(true);
    const sessions = await sessionsOf(staff.userId);
    expect(sessions).toHaveLength(1);
    expect(sessions[0].second_factor_at).toBeNull();
    expect(await read(after)).toMatchObject({ twoFactorEnabled: true, secondFactorAt: null });
  });

  it("o segredo e os códigos de reserva ficam cifrados no banco", async () => {
    const staff = await createStaff();
    const { secret } = await activate(staff.email);
    const factor = await factorOf(staff.userId);
    expect(factor?.backup_codes).not.toContain(secret.backupCodes[0]);
    expect(factor?.secret.length).toBeGreaterThan(32);
  });

  it("quem não é da lista recebe 403 e nada é gravado; sem sessão, 401", async () => {
    const owner = await h.createUser({ password: PASSWORD });
    const session = jar(await passwordLogin(owner.email));
    const refused = await post(ENABLE, { password: PASSWORD }, session);
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toEqual({
      code: "TWO_FACTOR_NOT_ALLOWED",
      message: "O segundo fator não pode ser ativado nem conferido nesta conta agora.",
    });
    expect(await factorOf(owner.userId)).toBeUndefined();

    const anonymous = await post(ENABLE, { password: PASSWORD });
    expect(anonymous.statusCode).toBe(401);
  });

  it("senha errada não ativa", async () => {
    const staff = await createStaff();
    const session = jar(await passwordLogin(staff.email));
    const response = await post(ENABLE, { password: OTHER_PASSWORD }, session);
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: "INVALID_PASSWORD" });
    expect(await factorOf(staff.userId)).toBeUndefined();
  });

  it("o método por código enviado (`otp`) não existe", async () => {
    const staff = await createStaff();
    const session = jar(await passwordLogin(staff.email));
    const response = await post(ENABLE, { password: PASSWORD, method: "otp" }, session);
    expect(response.statusCode).toBe(400);
    const [user] = await rows("select two_factor_enabled from users where id = $1", [staff.userId]);
    expect(user.two_factor_enabled).toBe(false);
  });

  it("ativação começada e não concluída pode ser refeita", async () => {
    const staff = await createStaff();
    const session = jar(await passwordLogin(staff.email));
    const first = (await post(ENABLE, { password: PASSWORD }, session)).json();
    const second = await post(ENABLE, { password: PASSWORD }, session);
    expect(second.statusCode, second.body).toBe(200);
    expect(second.json().totpURI).not.toBe(first.totpURI);
    const verified = await post(VERIFY_TOTP, { code: totp(second.json().totpURI) }, session);
    expect(verified.statusCode, verified.body).toBe(200);
  });
});

describe("troca do segredo por quem controla o e-mail", () => {
  it("código no e-mail, senha redefinida e `enable`: 403 e o segredo não muda", async () => {
    const staff = await enrolledStaff();
    const original = await factorOf(staff.userId);

    h.clock.advance(2 * MINUTE);
    await post("/api/recovery/request", { email: staff.email });
    await h.tasks.drain();
    const token = new URL(h.email.sentLinks.at(-1)?.url ?? "").hash.slice("#token=".length);
    const reset = await post("/api/recovery/reset", { token, password: OTHER_PASSWORD });
    expect(reset.statusCode, reset.body).toBe(200);

    const byCode = await codeLogin(staff.email);
    expect(byCode.statusCode, byCode.body).toBe(200);
    const response = await post(ENABLE, { password: OTHER_PASSWORD }, jar(byCode));

    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ code: "TWO_FACTOR_NOT_ALLOWED" });
    expect(await factorOf(staff.userId)).toEqual(original);
  });

  it("com sessão aberta não se confere código: nem certo, nem errado, nem de reserva", async () => {
    const staff = await enrolledStaff();
    const original = await factorOf(staff.userId);
    const session = jar(await codeLogin(staff.email));

    for (const [url, code] of [
      [VERIFY_TOTP, totp(staff.secret.uri)],
      [VERIFY_TOTP, wrongCode(staff.secret.uri)],
      [VERIFY_BACKUP, staff.secret.backupCodes[0]],
      [VERIFY_BACKUP, "AAAAA-BBBBB"],
    ] as const) {
      const response = await post(url, { code }, session);
      expect(response.statusCode, url).toBe(403);
      expect(response.json(), url).toMatchObject({ code: "TWO_FACTOR_NOT_ALLOWED" });
    }

    expect(await factorOf(staff.userId)).toEqual(original);
    const sessions = await sessionsOf(staff.userId);
    expect(sessions.map((s) => s.second_factor_at)).toEqual([null]);
  });

  it("sessão aberta junto do desafio também é recusada", async () => {
    const staff = await enrolledStaff();
    const session = jar(await codeLogin(staff.email));
    const both = `${session}; ${await challenge(staff.email)}`;
    const response = await post(VERIFY_TOTP, { code: totp(staff.secret.uri) }, both);
    expect(response.statusCode).toBe(403);
    expect((await sessionsOf(staff.userId)).map((s) => s.second_factor_at)).toEqual([null]);
  });
});

/** A próxima leitura de sessão falha uma vez, como num tropeço do banco; as seguintes passam. */
function failNextSessionRead() {
  const real = h.authPool.query.bind(h.authPool) as (...args: unknown[]) => unknown;
  let failed = false;
  const spy = vi.spyOn(h.authPool, "query").mockImplementation(((...args: unknown[]) => {
    const query = args[0] as string | { text: string };
    const text = typeof query === "string" ? query : query.text;
    if (!failed && /^select .+ from "sessions"/i.test(text)) {
      failed = true;
      return Promise.reject(new Error("banco fora do ar"));
    }
    return real(...args);
  }) as never);
  return { happened: () => failed, restore: () => spy.mockRestore() };
}

describe("leitura da sessão que falha no gancho: recusa (falha fechado)", () => {
  it("`enable` responde 401 e quem não é da lista não ativa", async () => {
    const owner = await h.createUser({ password: PASSWORD });
    const session = jar(await passwordLogin(owner.email));
    const read = failNextSessionRead();
    try {
      const response = await post(ENABLE, { password: PASSWORD }, session);
      expect(read.happened()).toBe(true);
      expect(response.statusCode, response.body).toBe(401);
      expect(response.json()).toMatchObject({ code: "UNAUTHORIZED" });
    } finally {
      read.restore();
    }
    expect(await factorOf(owner.userId)).toBeUndefined();
  });

  it("conferência com cookie de sessão é recusada: não cai no caminho sem limite", async () => {
    const staff = await enrolledStaff();
    const original = await factorOf(staff.userId);
    const session = jar(await codeLogin(staff.email));

    for (const [url, code] of [
      [VERIFY_TOTP, totp(staff.secret.uri)],
      [VERIFY_TOTP, wrongCode(staff.secret.uri)],
      [VERIFY_BACKUP, staff.secret.backupCodes[0]],
    ] as const) {
      const read = failNextSessionRead();
      try {
        const response = await post(url, { code }, session);
        expect(read.happened(), url).toBe(true);
        expect(response.statusCode, `${url} ${response.body}`).toBe(403);
        expect(response.json(), url).toMatchObject({ code: "TWO_FACTOR_NOT_ALLOWED" });
      } finally {
        read.restore();
      }
    }
    expect(await factorOf(staff.userId)).toEqual(original);
  });
});

describe("login em dois passos", () => {
  it("a senha só abre o desafio: sem sessão, sem cookie de sessão e sem `login` no histórico", async () => {
    const staff = await enrolledStaff();
    const response = await passwordLogin(staff.email);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ twoFactorRedirect: true, twoFactorMethods: ["totp"] });
    const cookies = jar(response);
    expect(cookies).toContain(`${CHALLENGE}=`);
    expect(cookies).not.toContain(`${SESSION}=`);
    expect(await sessionsOf(staff.userId)).toEqual([]);
    expect(await auditOf(staff.userId)).toEqual([]);
    const [user] = await rows(
      "select failed_password_attempts, password_locked_until from users where id = $1",
      [staff.userId],
    );
    expect(user).toEqual({ failed_password_attempts: 0, password_locked_until: null });
  });

  it("o código do app abre a sessão com a marca, registra o login e apaga o contexto", async () => {
    const staff = await enrolledStaff();
    const pending = await challenge(staff.email);
    h.clock.advance(MINUTE);
    const now = new Date();

    const response = await post(VERIFY_TOTP, { code: totp(staff.secret.uri) }, pending);

    expect(response.statusCode, response.body).toBe(200);
    expect(setCookies(response).some((c) => c.startsWith("__Secure-fr_ctx=;"))).toBe(true);
    const [session] = await sessionsOf(staff.userId);
    expect(session.second_factor_at).toEqual(now);
    expect(session.keep_connected).toBe(false);
    expect(session.expires_at).toEqual(new Date(now.getTime() + 12 * HOUR));
    expect(await read(jar(response, pending))).toMatchObject({
      userId: staff.userId,
      twoFactorEnabled: true,
      secondFactorAt: now,
    });
    expect(await auditOf(staff.userId)).toEqual(["login"]);
    const [user] = await rows("select last_login_at from users where id = $1", [staff.userId]);
    expect(user.last_login_at).toEqual(now);
  });

  it("`manter conectado` marcado no passo da senha vale na sessão", async () => {
    const staff = await enrolledStaff();
    const pending = await challenge(staff.email, PASSWORD, true);
    const response = await post(VERIFY_TOTP, { code: totp(staff.secret.uri) }, pending);
    expect(response.statusCode, response.body).toBe(200);
    const [session] = await sessionsOf(staff.userId);
    expect(session.keep_connected).toBe(true);
    expect(session.second_factor_at).not.toBeNull();
  });

  it("código de reserva também marca e vale uma vez só", async () => {
    const staff = await enrolledStaff();
    const code = staff.secret.backupCodes[0] as string;

    const first = await post(VERIFY_BACKUP, { code }, await challenge(staff.email));
    expect(first.statusCode, first.body).toBe(200);
    expect((await sessionsOf(staff.userId))[0].second_factor_at).not.toBeNull();
    expect(await auditOf(staff.userId)).toEqual(["login"]);

    const again = await post(VERIFY_BACKUP, { code }, await challenge(staff.email));
    expect(again.statusCode).toBe(401);
    expect(again.json()).toEqual({
      code: "INVALID_BACKUP_CODE",
      message: "Código de reserva incorreto ou já usado.",
    });
    expect(await sessionsOf(staff.userId)).toHaveLength(1);
  });

  it("código errado não abre sessão; o certo, depois, abre", async () => {
    const staff = await enrolledStaff();
    const pending = await challenge(staff.email);
    const wrong = await post(VERIFY_TOTP, { code: wrongCode(staff.secret.uri) }, pending);
    expect(wrong.statusCode).toBe(401);
    expect(wrong.json()).toEqual({
      code: "INVALID_CODE",
      message: "Código incorreto. Confira o app autenticador e tente de novo.",
    });
    expect(await sessionsOf(staff.userId)).toEqual([]);
    const right = await post(VERIFY_TOTP, { code: totp(staff.secret.uri) }, pending);
    expect(right.statusCode, right.body).toBe(200);
  });

  it("o desafio vale uma vez, vence em 10 minutos e sem ele não há o que conferir", async () => {
    const staff = await enrolledStaff();
    const expired = { code: "INVALID_TWO_FACTOR_COOKIE" };

    const anonymous = await post(VERIFY_TOTP, { code: totp(staff.secret.uri) });
    expect(anonymous.statusCode).toBe(401);
    expect(anonymous.json()).toMatchObject(expired);

    const used = await challenge(staff.email);
    expect((await post(VERIFY_TOTP, { code: totp(staff.secret.uri) }, used)).statusCode).toBe(200);
    const replay = await post(VERIFY_TOTP, { code: totp(staff.secret.uri) }, used);
    expect(replay.statusCode).toBe(401);
    expect(replay.json()).toMatchObject(expired);

    const old = await challenge(staff.email);
    h.clock.advance(10 * MINUTE + SECOND);
    const late = await post(VERIFY_TOTP, { code: totp(staff.secret.uri) }, old);
    expect(late.statusCode).toBe(401);
    expect(late.json()).toMatchObject(expired);
    expect(await sessionsOf(staff.userId)).toHaveLength(1);
  });

  it("5 erros matam o desafio; 10 seguidos bloqueiam a conta por 15 minutos", async () => {
    const staff = await enrolledStaff();
    const wrong = () => wrongCode(staff.secret.uri);

    for (let round = 0; round < 2; round += 1) {
      const pending = await challenge(staff.email);
      for (let i = 0; i < 5; i += 1) {
        expect((await post(VERIFY_TOTP, { code: wrong() }, pending)).statusCode).toBe(401);
      }
      if (round === 0) {
        const dead = await post(VERIFY_TOTP, { code: totp(staff.secret.uri) }, pending);
        expect(dead.statusCode).toBe(400);
        expect(dead.json()).toEqual({
          code: "TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE",
          message: "Muitos códigos errados. Entre de novo com a senha.",
        });
      }
    }

    const locked = await challenge(staff.email);
    for (const [url, code] of [
      [VERIFY_TOTP, totp(staff.secret.uri)],
      [VERIFY_BACKUP, staff.secret.backupCodes[0]],
    ] as const) {
      const response = await post(url, { code }, locked);
      expect(response.statusCode, url).toBe(429);
      expect(response.json(), url).toEqual({
        code: "ACCOUNT_TEMPORARILY_LOCKED",
        message: "Muitos códigos errados. Aguarde 15 minutos e entre de novo.",
      });
    }
    expect(await sessionsOf(staff.userId)).toEqual([]);

    h.clock.advance(15 * MINUTE + SECOND);
    const later = await post(
      VERIFY_TOTP,
      { code: totp(staff.secret.uri) },
      await challenge(staff.email),
    );
    expect(later.statusCode, later.body).toBe(200);
  });

  it("`trustDevice` é ignorado: sem cookie de aparelho e o próximo login pede o código de novo", async () => {
    const staff = await enrolledStaff();
    for (const [url, code] of [
      [VERIFY_TOTP, () => totp(staff.secret.uri)],
      [VERIFY_BACKUP, () => staff.secret.backupCodes[1] as string],
    ] as const) {
      const pending = await challenge(staff.email);
      const response = await post(url, { code: code(), trustDevice: true }, pending);
      expect(response.statusCode, response.body).toBe(200);
      expect(setCookies(response).some((c) => c.startsWith(`${TRUST}=`))).toBe(false);
    }
    await challenge(staff.email);
    const trusted = await rows(
      "select 1 from verifications where identifier like 'trust-device-%'",
    );
    expect(trusted).toEqual([]);
  });

  it("login por código no e-mail abre sessão sem a marca, mesmo com o segundo fator ativo", async () => {
    const staff = await enrolledStaff();
    const response = await codeLogin(staff.email);
    expect(response.statusCode, response.body).toBe(200);
    const [session] = await sessionsOf(staff.userId);
    expect(session.second_factor_at).toBeNull();
    expect(await read(jar(response))).toMatchObject({
      twoFactorEnabled: true,
      secondFactorAt: null,
    });
  });

  it("o cliente não manda nem altera a marca", async () => {
    const staff = await enrolledStaff();
    h.clock.advance(2 * MINUTE);
    await h.requestCode(staff.email, nextIp());
    const byCode = await post("/api/auth/sign-in/email-otp", {
      email: staff.email,
      otp: h.lastCode(),
      secondFactorAt: new Date().toISOString(),
    });
    expect(byCode.statusCode, byCode.body).toBe(200);
    const update = await post(
      "/api/auth/update-session",
      { secondFactorAt: new Date().toISOString() },
      jar(byCode),
    );
    expect(update.statusCode).toBe(404);
    expect((await sessionsOf(staff.userId)).map((s) => s.second_factor_at)).toEqual([null]);
  });

  it("as demais rotas do segundo fator não existem", async () => {
    const staff = await enrolledStaff();
    const session = jar(await codeLogin(staff.email));
    for (const url of [
      "/api/auth/two-factor/disable",
      "/api/auth/two-factor/generate-backup-codes",
      "/api/auth/two-factor/get-totp-uri",
      "/api/auth/two-factor/send-otp",
      "/api/auth/two-factor/verify-otp",
    ]) {
      const response = await post(url, { password: PASSWORD, code: "000000" }, session);
      expect(response.statusCode, url).toBe(404);
    }
    expect((await factorOf(staff.userId))?.verified).toBe(true);
  });
});

/** A única empresa da pessoa é encerrada: o vínculo passa a ser recusado (`no_access`). */
const closeCompany = (userId: string) =>
  rows(
    `update tenants set status = 'closed'
     where id in (select tenant_id from memberships where user_id = $1)`,
    [userId],
  );

describe("equipe sem vínculo que sirva ao painel (C7)", () => {
  /** Do convite ao painel interno: link, senha, ativação e login em dois passos. */
  async function inviteCycle(email: string, userId: string) {
    await post("/api/recovery/request", { email });
    await h.tasks.drain();
    expect(h.email.sentLinks.map((l) => l.to)).toEqual([email]);
    const token = new URL(h.email.sentLinks[0]?.url ?? "").hash.slice("#token=".length);
    const reset = await post("/api/recovery/reset", { token, password: PASSWORD });
    expect(reset.statusCode, reset.body).toBe(200);

    const { secret, after } = await activate(email);
    expect((await post("/api/auth/sign-out", {}, after)).statusCode).toBe(200);

    const done = await post(VERIFY_TOTP, { code: totp(secret.uri) }, await challenge(email));
    expect(done.statusCode, done.body).toBe(200);
    const sessions = await sessionsOf(userId);
    expect(sessions).toHaveLength(1);
    expect(sessions[0].second_factor_at).not.toBeNull();
  }

  it("sem vínculo nenhum (usuário do convite): o ciclo inteiro dá a marca", async () => {
    const email = staffEmail();
    await inviteCycle(email, await createLoneUser(email));
  });

  it("com vínculo recusado (empresa encerrada): o ciclo inteiro dá a marca", async () => {
    const email = staffEmail();
    const { userId } = await h.createUser({ email });
    await closeCompany(userId);
    await inviteCycle(email, userId);
  });

  it("com vínculo recusado: entra por código no e-mail, sem a marca", async () => {
    const email = staffEmail();
    const { userId } = await h.createUser({ email });
    await closeCompany(userId);
    const response = await codeLogin(email);
    expect(response.statusCode, response.body).toBe(200);
    expect((await sessionsOf(userId)).map((s) => s.second_factor_at)).toEqual([null]);
  });

  it("gerente da equipe sem unidade ativa: a sessão abre", async () => {
    const email = staffEmail();
    const { userId } = await h.createUser({
      email,
      password: PASSWORD,
      role: "manager",
      withUnit: false,
    });
    const response = await passwordLogin(email);
    expect(response.statusCode, response.body).toBe(200);
    expect(await sessionsOf(userId)).toHaveLength(1);
  });

  it("fora da lista o vínculo recusado continua recusado: sem código, sem link e sem senha", async () => {
    const email = `estranho${++counter}@ex.com`;
    const { userId } = await h.createUser({ email, password: PASSWORD });
    await closeCompany(userId);

    h.clock.advance(2 * MINUTE);
    await h.requestCode(email, nextIp());
    await post("/api/recovery/request", { email });
    await h.tasks.drain();
    expect(h.email.sent).toHaveLength(0);
    expect(h.email.sentLinks).toHaveLength(0);

    const byPassword = await passwordLogin(email);
    expect(byPassword.statusCode).toBe(401);
    expect(byPassword.json()).toMatchObject({ code: "INVALID_EMAIL_OR_PASSWORD" });
    const byCode = await post("/api/auth/sign-in/email-otp", { email, otp: "000000" });
    expect(byCode.statusCode).toBe(400);
    expect(await sessionsOf(userId)).toEqual([]);
  });

  it("saiu da lista antes de usar o link: a redefinição é recusada", async () => {
    const email = staffEmail();
    const { userId } = await h.createUser({ email });
    await closeCompany(userId);
    await post("/api/recovery/request", { email });
    await h.tasks.drain();
    const token = new URL(h.email.sentLinks[0]?.url ?? "").hash.slice("#token=".length);
    h.internalStaff.delete(email);
    const reset = await post("/api/recovery/reset", { token, password: PASSWORD });
    expect(reset.statusCode).toBe(400);
    expect(reset.json()).toMatchObject({ code: "INVALID_TOKEN" });
  });
});

describe("e-mail trocado no meio do login de quem tem segundo fator (DD-51 i)", () => {
  it("não cria desafio nem sessão", async () => {
    const staff = await enrolledStaff();
    // A troca entra entre a conferência da senha e a resposta: quando a sessão é criada.
    await rows(`create function swap_email() returns trigger language plpgsql as
      $$ begin update users set email = 'trocado.' || email where id = new.user_id; return new; end $$`);
    await rows(`create trigger swap_email after insert on sessions
      for each row execute function swap_email()`);
    try {
      const response = await passwordLogin(staff.email);
      expect(response.statusCode).toBe(401);
      expect(response.json()).toMatchObject({ code: "INVALID_EMAIL_OR_PASSWORD" });
      expect(jar(response)).not.toContain(`${CHALLENGE}=`);
      expect(await rows("select 1 from verifications where identifier like '2fa-%'")).toEqual([]);
      expect(await sessionsOf(staff.userId)).toEqual([]);
    } finally {
      await rows("drop trigger swap_email on sessions");
      await rows("drop function swap_email");
    }
  });
});
