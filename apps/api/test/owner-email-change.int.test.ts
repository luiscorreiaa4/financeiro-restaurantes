import {
  internalOwnerEmailConfirmSchema,
  internalOwnerEmailRequestSchema,
} from "@app/core/contracts";
import { uuidv7 } from "@app/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type AuthHarness, ORIGIN, SECOND, startAuthHarness } from "./support/auth-harness";
import { cookieJar, totp } from "./support/second-factor";

/**
 * Troca do e-mail do dono pelo suporte (RF03.Obs2 e Obs3, C12, C19): código de 6 dígitos ao e-mail
 * novo (15 min, 3 tentativas), todas as sessões do usuário caem, a senha continua valendo e os
 * dois endereços recebem aviso. Nada do que é segredo (código, hash, nota, e-mail) vai à trilha,
 * à resposta ou ao log.
 */
const PASSWORD = "senhaForte1";
const NOTE = "NOTA-SECRETA-77: conferi RG e selfie na chamada com a dona";

let h: AuthHarness;
let counter = 0;
let ipCounter = 0;
const nextIp = () => `10.50.${Math.floor(ipCounter / 250)}.${++ipCounter % 250}`;
let session: string;
let staffUserId: string;

const run = async (sql: string, params: unknown[] = []) =>
  (await h.db.admin.query(sql, params)).rows;

beforeAll(async () => {
  h = await startAuthHarness();
  const staff = await staffWithSecondFactor();
  session = staff.session;
  staffUserId = staff.userId;
}, 180_000);

afterAll(async () => {
  await h?.stop();
});

beforeEach(async () => {
  await run("delete from internal_audit");
  await run("delete from owner_email_changes");
  (h.email.sent as unknown[]).length = 0;
  (h.email.sentNotices as unknown[]).length = 0;
  h.logLines.length = 0;
});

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
  const login = () =>
    h.post("/api/auth/sign-in/email", { email, password: PASSWORD }, undefined, nextIp());
  const first = cookieJar(await login());
  const enabled = await h.post(
    "/api/auth/two-factor/enable",
    { password: PASSWORD },
    first,
    nextIp(),
  );
  expect(enabled.statusCode, enabled.body).toBe(200);
  const uri = (enabled.json() as { totpURI: string }).totpURI;
  const activated = await h.post(
    "/api/auth/two-factor/verify-totp",
    { code: totp(uri) },
    first,
    nextIp(),
  );
  expect(activated.statusCode, activated.body).toBe(200);
  h.clock.advance(31 * SECOND);
  const challenge = cookieJar(await login());
  const verified = await h.post(
    "/api/auth/two-factor/verify-totp",
    { code: totp(uri) },
    challenge,
    nextIp(),
  );
  expect(verified.statusCode, verified.body).toBe(200);
  return { userId, email, session: h.sessionCookie(verified) };
}

interface Owner {
  userId: string;
  email: string;
  tenantId: string;
}

async function newOwner(
  options: { role?: "owner" | "manager"; membership?: "active" | "deactivated" } = {},
) {
  const user = await h.createUser({ password: PASSWORD, withUnit: true, ...options });
  const [row] = await run("select tenant_id from memberships where user_id = $1", [user.userId]);
  return {
    userId: user.userId,
    email: user.email,
    tenantId: row.tenant_id as string,
  } satisfies Owner;
}

const call = (
  tenantId: string,
  path: "owner-email" | "owner-email/confirm",
  body: unknown,
  cookie: string | null = session,
) => h.post(`/api/internal/accounts/${tenantId}/${path}`, body, cookie ?? undefined, nextIp());

const newAddress = () => `novo${++counter}.${uuidv7().slice(-6)}@ex.com`;

function requestBody(owner: Owner, over: Record<string, unknown> = {}) {
  return {
    userId: owner.userId,
    newEmail: newAddress(),
    identityMethod: "video_call_document",
    identityNote: NOTE,
    ...over,
  };
}

/** Pede a troca e devolve o código que saiu para o e-mail novo (a única cópia dele). */
async function ask(owner: Owner, over: Record<string, unknown> = {}) {
  const body = requestBody(owner, over);
  const response = await call(owner.tenantId, "owner-email", body);
  expect(response.statusCode, response.body).toBe(200);
  const changeId = (response.json() as { changeId: string }).changeId;
  const target = String(body.newEmail).trim().toLowerCase();
  return { changeId, newEmail: target, code: codeSentTo(target), response };
}

function codeSentTo(address: string): string {
  const found = [...h.email.sent].reverse().find((m) => m.to === address && "code" in m);
  if (!found || !("code" in found)) throw new Error("nenhum código enviado para esse endereço");
  return found.code;
}

const confirm = (owner: Owner, changeId: string, code: string, cookie: string | null = session) =>
  call(owner.tenantId, "owner-email/confirm", { changeId, code }, cookie);

const wrongCode = (code: string) => (code === "000000" ? "111111" : "000000");

const changeRow = async (id: string) =>
  (await run("select * from owner_email_changes where id = $1", [id]))[0];
/** O relógio do banco é o real; só `Date` do Node é falso nos testes. */
const isDead = async (id: string) =>
  (
    await run(
      "select expires_at <= clock_timestamp() as dead from owner_email_changes where id = $1",
      [id],
    )
  )[0].dead as boolean;
const emailOf = async (userId: string) =>
  (await run("select email from users where id = $1", [userId]))[0].email as string;
const sessionCount = async (userId: string) =>
  Number((await run("select count(*) as n from sessions where user_id = $1", [userId]))[0].n);
const audits = () =>
  run(
    "select actor_user_id, action, tenant_id, target, metadata from internal_audit order by created_at, id",
  );

/** Nada do que é segredo pode aparecer em `text`. */
function expectNoSecrets(text: string, secrets: Array<string | undefined>) {
  for (const secret of secrets) {
    if (secret === undefined || secret === "") continue;
    // Código de 6 dígitos: só conta como vazamento se não for pedaço de um número maior (hora, pid).
    if (/^\d{6}$/.test(secret)) expect(text).not.toMatch(new RegExp(`(?<!\\d)${secret}(?!\\d)`));
    else expect(text).not.toContain(secret);
  }
  expect(text).not.toContain("NOTA-SECRETA-77");
}

async function waitUntilBlocked() {
  for (let i = 0; i < 100; i++) {
    const [row] = await run(
      `select count(*)::int as n from pg_stat_activity
        where wait_event_type = 'Lock' and query ilike '%owner_email_changes%'
          and pid <> pg_backend_pid()`,
    );
    if (row.n > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("a confirmação não ficou esperando a trava da linha");
}

/** Segura a linha do pedido com uma alteração ainda não confirmada (outra conexão). */
async function holdRow(changeId: string, set: string) {
  const client = await h.db.admin.connect();
  await client.query("begin");
  await client.query(`update owner_email_changes set ${set} where id = $1`, [changeId]);
  return {
    async release() {
      await client.query("commit");
      client.release();
    },
  };
}

describe("POST /api/internal/accounts/:id/owner-email (pedido)", () => {
  it("manda o código ao e-mail novo, guarda só o hash e responde sem segredo", async () => {
    const owner = await newOwner();
    const asked = await ask(owner, { newEmail: `  ${newAddress().toUpperCase()}  ` });
    const body = asked.response.json() as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["changeId", "expiresAt"]);
    expect(internalOwnerEmailRequestSchema.safeParse(body).success).toBe(true);
    expect(asked.response.headers["cache-control"]).toBe("no-store");
    expectNoSecrets(asked.response.body, [asked.code, asked.newEmail, owner.email]);

    expect(asked.code).toMatch(/^\d{6}$/);
    const mails = h.email.sent.filter((m) => "code" in m);
    expect(mails).toHaveLength(1);
    expect(mails[0]).toMatchObject({ to: asked.newEmail, purpose: "email-verification" });

    const row = await changeRow(asked.changeId);
    expect(row).toMatchObject({
      tenant_id: owner.tenantId,
      user_id: owner.userId,
      new_email: asked.newEmail,
      identity_method: "video_call_document",
      identity_note: NOTE,
      attempts: 0,
      confirmed_at: null,
      requested_by: staffUserId,
    });
    expect(row.code_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(row)).not.toContain(asked.code);
    const ttl = new Date(row.expires_at).getTime() - new Date(row.created_at).getTime();
    expect(ttl).toBe(15 * 60_000);
    // O e-mail antigo só muda na confirmação.
    expect(await emailOf(owner.userId)).toBe(owner.email);
  });

  it("trilha owner_email.request sem código, hash, nota nem e-mail; log também", async () => {
    const owner = await newOwner();
    const asked = await ask(owner);
    const trail = await audits();
    expect(trail).toHaveLength(1);
    expect(trail[0]).toMatchObject({
      actor_user_id: staffUserId,
      action: "owner_email.request",
      tenant_id: owner.tenantId,
      target: owner.userId,
      metadata: { identityMethod: "video_call_document", changeId: asked.changeId },
    });
    expect(Object.keys(trail[0].metadata).sort()).toEqual(["changeId", "identityMethod"]);
    const row = await changeRow(asked.changeId);
    expectNoSecrets(JSON.stringify(trail), [
      asked.code,
      row.code_hash,
      asked.newEmail,
      owner.email,
    ]);
    expectNoSecrets(h.logLines.join("\n"), [
      asked.code,
      row.code_hash,
      asked.newEmail,
      owner.email,
    ]);
  });

  it("e-mail em uso por outro usuário: 409 sem dica de quem, sem pedido, sem envio", async () => {
    const owner = await newOwner();
    const other = await newOwner();
    const before = Number((await run("select count(*) as n from owner_email_changes"))[0].n);
    const response = await call(
      owner.tenantId,
      "owner-email",
      requestBody(owner, { newEmail: other.email.toUpperCase() }),
    );
    expect(response.statusCode, response.body).toBe(409);
    expect(response.json()).toEqual({ code: "email_in_use" });
    expect(Number((await run("select count(*) as n from owner_email_changes"))[0].n)).toBe(before);
    expect(h.email.sent.filter((m) => m.to === other.email)).toHaveLength(0);
    expect(await audits()).toHaveLength(0);
  });

  it("quem não é dono ativo daquela empresa: 422 not_owner", async () => {
    const owner = await newOwner();
    const manager = await newOwner({ role: "manager" });
    const inactive = await newOwner({ membership: "deactivated" });
    const elsewhere = await newOwner();
    const attempts = [
      { tenantId: manager.tenantId, userId: manager.userId },
      { tenantId: inactive.tenantId, userId: inactive.userId },
      // Dono de outra empresa, apontado nesta.
      { tenantId: owner.tenantId, userId: elsewhere.userId },
      { tenantId: owner.tenantId, userId: uuidv7() },
    ];
    for (const target of attempts) {
      const response = await call(target.tenantId, "owner-email", {
        ...requestBody(owner),
        userId: target.userId,
      });
      expect(response.statusCode, response.body).toBe(422);
      expect(response.json()).toEqual({ code: "not_owner" });
    }
    expect(h.email.sent.filter((m) => "code" in m)).toHaveLength(0);
    expect(Number((await run("select count(*) as n from owner_email_changes"))[0].n)).toBe(0);
    expect(await audits()).toHaveLength(0);
  });

  it("corpo inválido: 422 invalid_request (formato, campo extra, JSON ruim)", async () => {
    const owner = await newOwner();
    const bad: unknown[] = [
      requestBody(owner, { newEmail: "sem-arroba" }),
      requestBody(owner, { identityMethod: "por_telepatia" }),
      requestBody(owner, { identityNote: "   " }),
      { ...requestBody(owner), extra: 1 },
      { userId: owner.userId },
    ];
    for (const body of bad) {
      const response = await call(owner.tenantId, "owner-email", body);
      expect(response.statusCode, JSON.stringify(body)).toBe(422);
      expect(response.json()).toEqual({ code: "invalid_request" });
    }
    const malformed = await h.app.inject({
      method: "POST",
      url: `/api/internal/accounts/${owner.tenantId}/owner-email`,
      remoteAddress: nextIp(),
      headers: { origin: ORIGIN, cookie: session, "content-type": "application/json" },
      payload: "{ não é json",
    });
    expect(malformed.statusCode).toBe(422);
    expect(malformed.json()).toEqual({ code: "invalid_request" });
    expect(h.email.sent.filter((m) => "code" in m)).toHaveLength(0);
  });

  it("e-mail novo igual ao atual: 422 same_email, sem pedido, sem envio", async () => {
    const owner = await newOwner();
    for (const newEmail of [owner.email, `  ${owner.email.toUpperCase()} `]) {
      const response = await call(owner.tenantId, "owner-email", requestBody(owner, { newEmail }));
      expect(response.statusCode, response.body).toBe(422);
      expect(response.json()).toEqual({ code: "same_email" });
    }
    expect(Number((await run("select count(*) as n from owner_email_changes"))[0].n)).toBe(0);
    expect(h.email.sent.filter((m) => "code" in m)).toHaveLength(0);
    expect(await audits()).toHaveLength(0);
  });

  it("e-mail novo da equipe do produto: 422 staff_email, nada gravado, nenhum e-mail, sem trilha", async () => {
    const owner = await newOwner();
    const staffAddress = newAddress();
    h.internalStaff.add(staffAddress);
    try {
      const response = await call(
        owner.tenantId,
        "owner-email",
        requestBody(owner, { newEmail: staffAddress.toUpperCase() }),
      );
      expect(response.statusCode, response.body).toBe(422);
      expect(response.json()).toEqual({ code: "staff_email" });
    } finally {
      h.internalStaff.delete(staffAddress);
    }
    expect(Number((await run("select count(*) as n from owner_email_changes"))[0].n)).toBe(0);
    expect(h.email.sent.filter((m) => "code" in m)).toHaveLength(0);
    expect(await audits()).toHaveLength(0);
  });

  it("usuário-alvo da equipe do produto: 422 staff_email, nada gravado, nenhum e-mail, sem trilha", async () => {
    const owner = await newOwner();
    h.internalStaff.add(owner.email);
    try {
      const response = await call(owner.tenantId, "owner-email", requestBody(owner));
      expect(response.statusCode, response.body).toBe(422);
      expect(response.json()).toEqual({ code: "staff_email" });
    } finally {
      h.internalStaff.delete(owner.email);
    }
    expect(Number((await run("select count(*) as n from owner_email_changes"))[0].n)).toBe(0);
    expect(h.email.sent.filter((m) => "code" in m)).toHaveLength(0);
    expect(await audits()).toHaveLength(0);
  });

  it("empresa inexistente ou id malformado: 404; sem sessão: 401; fora da equipe: 403", async () => {
    const owner = await newOwner();
    for (const id of [uuidv7(), "nao-e-uuid"]) {
      const response = await call(id, "owner-email", requestBody(owner));
      expect(response.statusCode, id).toBe(404);
      expect(response.json()).toEqual({ code: "not_found" });
    }
    const anonymous = await call(owner.tenantId, "owner-email", requestBody(owner), null);
    expect(anonymous.statusCode).toBe(401);
    const ordinary = await h.loginWithCode(owner.email);
    const refused = await call(owner.tenantId, "owner-email", requestBody(owner), ordinary);
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toEqual({ code: "forbidden" });
    const confirmRefused = await call(
      owner.tenantId,
      "owner-email/confirm",
      { changeId: uuidv7(), code: "123456" },
      ordinary,
    );
    expect(confirmRefused.statusCode).toBe(403);
    expect(Number((await run("select count(*) as n from owner_email_changes"))[0].n)).toBe(0);
  });

  it("pedido novo invalida o anterior do mesmo usuário", async () => {
    const owner = await newOwner();
    const first = await ask(owner);
    const second = await ask(owner);
    expect(second.changeId).not.toBe(first.changeId);
    expect(await isDead(first.changeId)).toBe(true);
    const stale = await confirm(owner, first.changeId, first.code);
    expect(stale.statusCode, stale.body).toBe(410);
    expect(stale.json()).toEqual({ code: "expired" });
    expect(await emailOf(owner.userId)).toBe(owner.email);
    const good = await confirm(owner, second.changeId, second.code);
    expect(good.statusCode, good.body).toBe(200);
    expect(await emailOf(owner.userId)).toBe(second.newEmail);
  });

  it("e-mail que não saiu: 503 e o pedido fica sem uso", async () => {
    const owner = await newOwner();
    const original = h.email.sendAccessCode;
    h.email.sendAccessCode = async () => {
      throw new Error(`smtp caiu para ${owner.email}`);
    };
    try {
      const response = await call(owner.tenantId, "owner-email", requestBody(owner));
      expect(response.statusCode, response.body).toBe(503);
      expect(response.json()).toEqual({ code: "internal" });
    } finally {
      h.email.sendAccessCode = original;
    }
    const [row] = await run(
      "select id, expires_at <= clock_timestamp() as dead from owner_email_changes where user_id = $1",
      [owner.userId],
    );
    expect(row.dead).toBe(true);
    expectNoSecrets(h.logLines.join("\n"), [owner.email]);
  });
});

describe("POST /api/internal/accounts/:id/owner-email/confirm", () => {
  it("código certo: troca o e-mail, derruba as sessões, avisa os dois e mantém a senha", async () => {
    const owner = await newOwner();
    // Segunda empresa do mesmo usuário (C19) e duas sessões em aparelhos diferentes.
    const secondTenant = uuidv7();
    await run("insert into tenants (id, name) values ($1, 'Outra casa')", [secondTenant]);
    await run("insert into units (id, tenant_id, name) values ($1, $2, 'Matriz')", [
      uuidv7(),
      secondTenant,
    ]);
    await run(
      `insert into memberships (id, tenant_id, user_id, role, all_units, status)
       values ($1, $2, $3, 'owner', true, 'active')`,
      [uuidv7(), secondTenant, owner.userId],
    );
    const deviceA = await h.loginWithCode(owner.email);
    h.clock.advance(61 * SECOND);
    const deviceB = await h.loginWithCode(owner.email);
    const bystander = await newOwner();
    const bystanderSession = await h.loginWithCode(bystander.email);
    expect(await sessionCount(owner.userId)).toBeGreaterThanOrEqual(2);
    const [accountBefore] = await run(
      "select id, password, user_id from accounts where user_id = $1",
      [owner.userId],
    );

    const asked = await ask(owner);
    (h.email.sentNotices as unknown[]).length = 0;
    const response = await confirm(owner, asked.changeId, asked.code);
    expect(response.statusCode, response.body).toBe(200);
    const body = response.json() as Record<string, unknown>;
    expect(Object.keys(body)).toEqual(["confirmedAt"]);
    expect(internalOwnerEmailConfirmSchema.safeParse(body).success).toBe(true);
    expect(response.headers["cache-control"]).toBe("no-store");
    expectNoSecrets(response.body, [asked.code, asked.newEmail, owner.email]);

    const [user] = await run("select email, email_verified from users where id = $1", [
      owner.userId,
    ]);
    expect(user).toEqual({ email: asked.newEmail, email_verified: true });
    expect(await sessionCount(owner.userId)).toBe(0);
    expect((await h.me(deviceA)).statusCode).toBe(401);
    expect((await h.me(deviceB)).statusCode).toBe(401);
    // A sessão de outra pessoa não cai.
    expect(await sessionCount(bystander.userId)).toBeGreaterThanOrEqual(1);
    expect((await h.me(bystanderSession)).statusCode).toBe(200);
    // O vínculo da outra empresa segue (o e-mail vale em todas, C19).
    const memberships = await run("select tenant_id from memberships where user_id = $1", [
      owner.userId,
    ]);
    expect(memberships).toHaveLength(2);

    // Os dois endereços recebem o aviso, cada um com o seu texto.
    const notices = h.email.sentNotices;
    expect(notices).toHaveLength(2);
    expect(notices.map((n) => [n.to, n.kind]).sort()).toEqual(
      [
        [owner.email, "email-changed-old"],
        [asked.newEmail, "email-changed-new"],
      ].sort(),
    );

    // Senha antiga ainda vale, agora com o e-mail novo (C12); a conta de senha não foi tocada.
    const [accountAfter] = await run(
      "select id, password, user_id from accounts where user_id = $1",
      [owner.userId],
    );
    expect(accountAfter).toEqual(accountBefore);
    expect((await h.signInPassword(asked.newEmail, PASSWORD)).statusCode).toBe(200);
    expect((await h.signInPassword(owner.email, PASSWORD)).statusCode).toBe(401);

    const row = await changeRow(asked.changeId);
    expect(row.confirmed_at).not.toBeNull();
    const trail = await audits();
    expect(trail.map((a) => a.action)).toEqual(["owner_email.request", "owner_email.confirm"]);
    expect(trail[1]).toMatchObject({
      actor_user_id: staffUserId,
      tenant_id: owner.tenantId,
      target: owner.userId,
      metadata: { identityMethod: "video_call_document", changeId: asked.changeId },
    });
    expectNoSecrets(JSON.stringify(trail), [
      asked.code,
      row.code_hash,
      asked.newEmail,
      owner.email,
    ]);
    expectNoSecrets(h.logLines.join("\n"), [
      asked.code,
      row.code_hash,
      asked.newEmail,
      owner.email,
    ]);
  });

  it("link de recuperação do e-mail antigo morre; o de outra pessoa não", async () => {
    const owner = await newOwner();
    const bystander = await newOwner();
    for (const [token, userId] of [
      ["velho", owner.userId],
      ["alheio", bystander.userId],
    ]) {
      await run(
        `insert into verifications (id, identifier, value, expires_at)
         values ($1, $2, $3, now() + interval '30 minutes')`,
        [uuidv7(), `reset-password:${token}`, userId],
      );
    }
    const asked = await ask(owner);
    expect((await confirm(owner, asked.changeId, asked.code)).statusCode).toBe(200);
    const left = await run(
      "select identifier from verifications where identifier like 'reset-password:%'",
    );
    expect(left.map((r) => r.identifier)).toEqual(["reset-password:alheio"]);
  });

  it("código errado: 422 invalid_code, conta uma tentativa e deixa a trilha sem o código", async () => {
    const owner = await newOwner();
    const asked = await ask(owner);
    const wrong = wrongCode(asked.code);
    const response = await confirm(owner, asked.changeId, wrong);
    expect(response.statusCode, response.body).toBe(422);
    expect(response.json()).toEqual({ code: "invalid_code" });
    expect((await changeRow(asked.changeId)).attempts).toBe(1);
    expect(await emailOf(owner.userId)).toBe(owner.email);
    const trail = (await audits()).filter((a) => a.action === "owner_email.failed_attempt");
    expect(trail).toHaveLength(1);
    expect(trail[0]).toMatchObject({
      target: owner.userId,
      tenant_id: owner.tenantId,
      metadata: { identityMethod: "video_call_document", changeId: asked.changeId },
    });
    expectNoSecrets(JSON.stringify(await audits()), [
      wrong,
      asked.code,
      asked.newEmail,
      owner.email,
    ]);
    expectNoSecrets(h.logLines.join("\n"), [wrong, asked.code, asked.newEmail, owner.email]);
    // Ainda dá para acertar.
    expect((await confirm(owner, asked.changeId, asked.code)).statusCode).toBe(200);
  });

  it("três erros: 429 na terceira, o pedido morre e o código certo depois não vale", async () => {
    const owner = await newOwner();
    const asked = await ask(owner);
    const wrong = wrongCode(asked.code);
    const first = await confirm(owner, asked.changeId, wrong);
    const second = await confirm(owner, asked.changeId, wrong);
    const third = await confirm(owner, asked.changeId, wrong);
    expect([first.statusCode, second.statusCode, third.statusCode]).toEqual([422, 422, 429]);
    expect(third.json()).toEqual({ code: "too_many_attempts" });
    expect((await changeRow(asked.changeId)).attempts).toBe(3);
    expect(await isDead(asked.changeId)).toBe(true);

    for (const code of [asked.code, wrong]) {
      const later = await confirm(owner, asked.changeId, code);
      expect(later.statusCode, later.body).toBe(429);
      expect(later.json()).toEqual({ code: "too_many_attempts" });
    }
    expect((await changeRow(asked.changeId)).attempts).toBe(3);
    expect(await emailOf(owner.userId)).toBe(owner.email);
    expect(h.email.sentNotices).toHaveLength(0);
    expect((await audits()).filter((a) => a.action === "owner_email.failed_attempt")).toHaveLength(
      3,
    );
  });

  it("vencido (15 min): 410 expired, com o código certo ou errado, sem contar tentativa", async () => {
    const owner = await newOwner();
    const asked = await ask(owner);
    await run(
      "update owner_email_changes set expires_at = clock_timestamp() - interval '1 second' where id = $1",
      [asked.changeId],
    );
    for (const code of [asked.code, wrongCode(asked.code)]) {
      const response = await confirm(owner, asked.changeId, code);
      expect(response.statusCode, response.body).toBe(410);
      expect(response.json()).toEqual({ code: "expired" });
    }
    expect((await changeRow(asked.changeId)).attempts).toBe(0);
    expect(await emailOf(owner.userId)).toBe(owner.email);
  });

  it("já confirmado, inexistente ou de outra empresa: 404 not_found, sem contar tentativa", async () => {
    const owner = await newOwner();
    const stranger = await newOwner();
    const asked = await ask(owner);
    expect((await confirm(owner, asked.changeId, asked.code)).statusCode).toBe(200);
    (h.email.sentNotices as unknown[]).length = 0;

    const again = await confirm(owner, asked.changeId, asked.code);
    expect(again.statusCode, again.body).toBe(404);
    expect(again.json()).toEqual({ code: "not_found" });
    expect(h.email.sentNotices).toHaveLength(0);

    const unknown = await confirm(owner, uuidv7(), "123456");
    expect(unknown.statusCode).toBe(404);

    const pending = await ask(stranger);
    const crossed = await confirm(owner, pending.changeId, wrongCode(pending.code));
    expect(crossed.statusCode).toBe(404);
    expect((await changeRow(pending.changeId)).attempts).toBe(0);
    const notUuid = await call(owner.tenantId, "owner-email/confirm", {
      changeId: "x",
      code: "123456",
    });
    expect(notUuid.statusCode).toBe(422);
  });

  it("corpo inválido: 422 invalid_request e não gasta tentativa", async () => {
    const owner = await newOwner();
    const asked = await ask(owner);
    for (const body of [
      { changeId: asked.changeId, code: "12345" },
      { changeId: asked.changeId, code: "abcdef" },
      { changeId: asked.changeId, code: "1234567" },
      { changeId: asked.changeId, code: asked.code, extra: true },
      { code: asked.code },
    ]) {
      const response = await call(owner.tenantId, "owner-email/confirm", body);
      expect(response.statusCode, JSON.stringify(body)).toBe(422);
      expect(response.json()).toEqual({ code: "invalid_request" });
    }
    expect((await changeRow(asked.changeId)).attempts).toBe(0);
  });

  it("duas confirmações com o código certo: uma troca só, um conjunto de avisos", async () => {
    const owner = await newOwner();
    const asked = await ask(owner);
    (h.email.sentNotices as unknown[]).length = 0;
    const [a, b] = await Promise.all([
      confirm(owner, asked.changeId, asked.code),
      confirm(owner, asked.changeId, asked.code),
    ]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 404]);
    expect(h.email.sentNotices).toHaveLength(2);
    expect((await audits()).filter((x) => x.action === "owner_email.confirm")).toHaveLength(1);
    expect(await emailOf(owner.userId)).toBe(asked.newEmail);
  });

  it("corrida determinística: outra confirmação já tomou o pedido enquanto esta esperava", async () => {
    const owner = await newOwner();
    const asked = await ask(owner);
    (h.email.sentNotices as unknown[]).length = 0;
    const loginBefore = await h.loginWithCode(owner.email);
    // Outra confirmação reservou a linha (confirmed_at) e ainda não terminou.
    const held = await holdRow(asked.changeId, "confirmed_at = now()");
    const waiting = confirm(owner, asked.changeId, asked.code);
    await waitUntilBlocked();
    await held.release();
    const response = await waiting;
    expect(response.statusCode, response.body).toBe(404);
    expect(await emailOf(owner.userId)).toBe(owner.email);
    expect(h.email.sentNotices).toHaveLength(0);
    expect(await sessionCount(owner.userId)).toBeGreaterThanOrEqual(1);
    expect((await h.me(loginBefore)).statusCode).toBe(200);
    expect((await audits()).filter((x) => x.action === "owner_email.confirm")).toHaveLength(0);
  });

  it("corrida determinística: a terceira tentativa errada de outra requisição chega antes", async () => {
    const owner = await newOwner();
    const asked = await ask(owner);
    await run("update owner_email_changes set attempts = 2 where id = $1", [asked.changeId]);
    const held = await holdRow(asked.changeId, "attempts = 3");
    const waiting = confirm(owner, asked.changeId, wrongCode(asked.code));
    await waitUntilBlocked();
    await held.release();
    const response = await waiting;
    expect(response.statusCode, response.body).toBe(429);
    expect(response.json()).toEqual({ code: "too_many_attempts" });
    // Nunca um quarto erro (o CHECK do banco derrubaria com 500).
    expect((await changeRow(asked.changeId)).attempts).toBe(3);
  });

  it("corrida determinística: o código certo chega depois de o pedido morrer por tentativas", async () => {
    const owner = await newOwner();
    const asked = await ask(owner);
    (h.email.sentNotices as unknown[]).length = 0;
    const held = await holdRow(asked.changeId, "attempts = 3");
    const waiting = confirm(owner, asked.changeId, asked.code);
    await waitUntilBlocked();
    await held.release();
    const response = await waiting;
    expect(response.statusCode, response.body).toBe(429);
    expect(await emailOf(owner.userId)).toBe(owner.email);
    expect(h.email.sentNotices).toHaveLength(0);
  });

  it("corrida determinística: o pedido vence enquanto a confirmação esperava", async () => {
    const owner = await newOwner();
    const asked = await ask(owner);
    (h.email.sentNotices as unknown[]).length = 0;
    const held = await holdRow(asked.changeId, "expires_at = clock_timestamp()");
    const waiting = confirm(owner, asked.changeId, asked.code);
    await waitUntilBlocked();
    await held.release();
    const response = await waiting;
    expect(response.statusCode, response.body).toBe(410);
    expect(await emailOf(owner.userId)).toBe(owner.email);
    expect(h.email.sentNotices).toHaveLength(0);
  });

  it("o e-mail foi tomado por outra conta depois do pedido: 409, nada muda e o pedido segue pendente", async () => {
    const owner = await newOwner();
    const asked = await ask(owner);
    (h.email.sentNotices as unknown[]).length = 0;
    const thief = uuidv7();
    await run(
      "insert into users (id, name, email, email_verified) values ($1, 'Outra', $2, true)",
      [thief, asked.newEmail],
    );
    const response = await confirm(owner, asked.changeId, asked.code);
    expect(response.statusCode, response.body).toBe(409);
    expect(response.json()).toEqual({ code: "email_in_use" });
    expect(await emailOf(owner.userId)).toBe(owner.email);
    expect(h.email.sentNotices).toHaveLength(0);
    expect((await changeRow(asked.changeId)).confirmed_at).toBeNull();
    expect((await audits()).filter((x) => x.action === "owner_email.confirm")).toHaveLength(0);
    await run("delete from users where id = $1", [thief]);
  });

  it("o e-mail novo entrou na lista da equipe depois do pedido: 422 staff_email e nada muda", async () => {
    const owner = await newOwner();
    const asked = await ask(owner);
    (h.email.sentNotices as unknown[]).length = 0;
    h.internalStaff.add(asked.newEmail);
    try {
      const response = await confirm(owner, asked.changeId, asked.code);
      expect(response.statusCode, response.body).toBe(422);
      expect(response.json()).toEqual({ code: "staff_email" });
    } finally {
      h.internalStaff.delete(asked.newEmail);
    }
    expect(await emailOf(owner.userId)).toBe(owner.email);
    expect(h.email.sentNotices).toHaveLength(0);
    expect((await changeRow(asked.changeId)).confirmed_at).toBeNull();
    expect((await audits()).filter((x) => x.action === "owner_email.confirm")).toHaveLength(0);
    // Saindo da lista, o mesmo código vale.
    expect((await confirm(owner, asked.changeId, asked.code)).statusCode).toBe(200);
  });

  it("deixou de ser dono depois do pedido: 422 not_owner e nada muda", async () => {
    const owner = await newOwner();
    const asked = await ask(owner);
    await run(
      "update memberships set status = 'deactivated', deactivated_at = now() where user_id = $1",
      [owner.userId],
    );
    const response = await confirm(owner, asked.changeId, asked.code);
    expect(response.statusCode, response.body).toBe(422);
    expect(response.json()).toEqual({ code: "not_owner" });
    expect(await emailOf(owner.userId)).toBe(owner.email);
    expect((await changeRow(asked.changeId)).confirmed_at).toBeNull();
    expect((await audits()).filter((x) => x.action === "owner_email.confirm")).toHaveLength(0);
  });

  it("aviso que falha: a troca já valeu, o outro aviso sai e o log só tem o tipo do erro", async () => {
    const owner = await newOwner();
    const asked = await ask(owner);
    (h.email.sentNotices as unknown[]).length = 0;
    const original = h.email.sendSecurityNotice;
    h.email.sendSecurityNotice = async (message) => {
      if (message.to === owner.email) throw new Error(`falhou para ${message.to}`);
      return original(message);
    };
    try {
      const response = await confirm(owner, asked.changeId, asked.code);
      expect(response.statusCode, response.body).toBe(200);
    } finally {
      h.email.sendSecurityNotice = original;
    }
    expect(await emailOf(owner.userId)).toBe(asked.newEmail);
    expect(await sessionCount(owner.userId)).toBe(0);
    expect(h.email.sentNotices.map((n) => n.to)).toEqual([asked.newEmail]);
    const log = h.logLines.join("\n");
    expectNoSecrets(log, [asked.code, asked.newEmail, owner.email]);
    expect(log).toContain("aviso de troca de e-mail do dono");
  });

  it("sessão que não pode ser apagada desfaz a troca do e-mail (nunca e-mail novo com sessão velha)", async () => {
    const owner = await newOwner();
    const device = await h.loginWithCode(owner.email);
    const asked = await ask(owner);
    (h.email.sentNotices as unknown[]).length = 0;
    await run(`
      create or replace function block_session_delete() returns trigger language plpgsql as
      $$ begin raise exception 'sessão presa'; end $$`);
    await run(
      "create trigger block_session_delete before delete on sessions for each row execute function block_session_delete()",
    );
    try {
      const response = await confirm(owner, asked.changeId, asked.code);
      expect(response.statusCode, response.body).toBe(500);
    } finally {
      await run("drop trigger block_session_delete on sessions");
      await run("drop function block_session_delete()");
    }
    expect(await emailOf(owner.userId)).toBe(owner.email);
    expect((await h.me(device)).statusCode).toBe(200);
    expect(h.email.sentNotices).toHaveLength(0);
    expect((await changeRow(asked.changeId)).confirmed_at).toBeNull();
    // A trilha da confirmação foi desfeita junto com a reserva.
    expect((await audits()).filter((x) => x.action === "owner_email.confirm")).toHaveLength(0);
    // Passado o problema, o mesmo código ainda vale.
    expect((await confirm(owner, asked.changeId, asked.code)).statusCode).toBe(200);
  });

  it("trilha que não grava: nada muda (sem trilha, sem escrita) e o mesmo código vale depois", async () => {
    const owner = await newOwner();
    const device = await h.loginWithCode(owner.email);
    const asked = await ask(owner);
    (h.email.sentNotices as unknown[]).length = 0;
    await run(`
      create or replace function block_confirm_audit() returns trigger language plpgsql as
      $$ begin if new.action = 'owner_email.confirm' then raise exception 'trilha presa'; end if; return new; end $$`);
    await run(
      "create trigger block_confirm_audit before insert on internal_audit for each row execute function block_confirm_audit()",
    );
    try {
      const response = await confirm(owner, asked.changeId, asked.code);
      expect(response.statusCode, response.body).toBe(500);
    } finally {
      await run("drop trigger block_confirm_audit on internal_audit");
      await run("drop function block_confirm_audit()");
    }
    expect(await emailOf(owner.userId)).toBe(owner.email);
    expect((await h.me(device)).statusCode).toBe(200);
    expect(h.email.sentNotices).toHaveLength(0);
    expect((await changeRow(asked.changeId)).confirmed_at).toBeNull();
    expect((await confirm(owner, asked.changeId, asked.code)).statusCode).toBe(200);
  });

  it("commit interno que falha depois da troca: o e-mail já trocou, o mesmo código termina o serviço e só o endereço novo é avisado", async () => {
    const owner = await newOwner();
    const asked = await ask(owner);
    (h.email.sentNotices as unknown[]).length = 0;
    // Constraint adiada: a trilha só falha no COMMIT, depois de a transação do papel de
    // autenticação já ter trocado o e-mail.
    await run(`
      create or replace function block_confirm_commit() returns trigger language plpgsql as
      $$ begin if new.action = 'owner_email.confirm' then raise exception 'commit preso'; end if; return null; end $$`);
    await run(
      "create constraint trigger block_confirm_commit after insert on internal_audit deferrable initially deferred for each row execute function block_confirm_commit()",
    );
    try {
      const response = await confirm(owner, asked.changeId, asked.code);
      expect(response.statusCode, response.body).toBe(500);
    } finally {
      await run("drop trigger block_confirm_commit on internal_audit");
      await run("drop function block_confirm_commit()");
    }
    // A troca e a queda das sessões foram na mesma transação do papel de autenticação.
    expect(await emailOf(owner.userId)).toBe(asked.newEmail);
    expect(await sessionCount(owner.userId)).toBe(0);
    expect(h.email.sentNotices).toHaveLength(0);
    expect((await changeRow(asked.changeId)).confirmed_at).toBeNull();
    expect((await audits()).filter((x) => x.action === "owner_email.confirm")).toHaveLength(0);
    const retry = await confirm(owner, asked.changeId, asked.code);
    expect(retry.statusCode, retry.body).toBe(200);
    expect((await changeRow(asked.changeId)).confirmed_at).not.toBeNull();
    expect((await audits()).filter((x) => x.action === "owner_email.confirm")).toHaveLength(1);
    // O endereço novo nunca é avisado como "antigo"; o antigo não recebe nada nesta repetição.
    expect(h.email.sentNotices.map((n) => [n.to, n.kind])).toEqual([
      [asked.newEmail, "email-changed-new"],
    ]);
  });
});
