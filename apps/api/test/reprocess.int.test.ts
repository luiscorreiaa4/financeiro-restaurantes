import { internalReprocessSchema } from "@app/core/contracts";
import { createDatabase, createMessageReprocessAdmin, uuidv7 } from "@app/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createPgBossQueue, type PgBossQueue } from "../src/infra/pg-boss-queue";
import { createReprocessMessage } from "../src/modules/internal/reprocess-message";
import { type AuthHarness, ORIGIN, SECOND, startAuthHarness } from "./support/auth-harness";
import { cookieJar, totp } from "./support/second-factor";

/**
 * Reprocessar mensagem com falha (RF38, C13, C23): `failed` volta a `received`, o mesmo job do
 * webhook é enfileirado uma vez só, a trilha fica e o conteúdo da mensagem nunca sai.
 */
const PASSWORD = "senhaForte1";
const SECRET_TEXT = "almoço fiado do seu Zé";
const SECRET_TRANSCRIPTION = "paguei o gás do restaurante";

let h: AuthHarness;
let counter = 0;
let ipCounter = 0;
const nextIp = () => `10.40.${Math.floor(ipCounter / 250)}.${++ipCounter % 250}`;
let tenantId: string;
let ownerId: string;
let unitId: string;
let session: string;
let staffUserId: string;

const run = async (sql: string, params: unknown[] = []) =>
  (await h.db.admin.query(sql, params)).rows;

beforeAll(async () => {
  h = await startAuthHarness();
  const owner = await h.createUser({ password: PASSWORD, withUnit: true });
  ownerId = owner.userId;
  const [row] = await run("select tenant_id from memberships where user_id = $1", [ownerId]);
  tenantId = row.tenant_id as string;
  [{ id: unitId }] = await run("select id from units where tenant_id = $1", [tenantId]);
  const staff = await staffWithSecondFactor();
  session = staff.session;
  staffUserId = staff.userId;
}, 180_000);

afterAll(async () => {
  await h?.stop();
});

beforeEach(async () => {
  await run("delete from internal_audit");
  await run("delete from entries");
  await run("delete from inbound_messages");
  h.reprocessQueue.jobs.length = 0;
  h.reprocessQueue.failWith = null;
});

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

async function addMessage(m: { status?: string; error?: string | null } = {}) {
  const id = uuidv7();
  const waMessageId = `wamid.${id}`;
  await run(
    `insert into inbound_messages
       (id, tenant_id, wa_message_id, type, text, transcription, media_key, raw, status, error,
        received_at, updated_at)
     values ($1, $2, $3, 'audio', $4, $5, 'media/nota.jpg', $6, $7, $8, '2026-11-09T10:00:00Z',
        '2026-11-09T10:00:05Z')`,
    [
      id,
      tenantId,
      waMessageId,
      SECRET_TEXT,
      SECRET_TRANSCRIPTION,
      JSON.stringify({ text: SECRET_TEXT }),
      m.status ?? "failed",
      m.error === undefined ? "MediaUnavailable" : m.error,
    ],
  );
  return { id, waMessageId };
}

async function addEntry(messageId: string) {
  const [category] = await run("select id from categories where tenant_id = $1 limit 1", [
    tenantId,
  ]);
  await run(
    `insert into entries (id, tenant_id, unit_id, type, occurred_on, paid_on, description,
       amount_cents, net_cents, category_id, inbound_message_id, created_by)
     values ($1, $2, $3, 'expense', '2026-11-05', '2026-11-05', 'Mercado', 100, 100, $4, $5, $6)`,
    [uuidv7(), tenantId, unitId, category?.id ?? null, messageId, ownerId],
  );
}

const reprocess = (id: string, cookie: string | null = session) =>
  h.app.inject({
    method: "POST",
    url: `/api/internal/messages/${id}/reprocess`,
    remoteAddress: nextIp(),
    headers: { origin: ORIGIN, ...(cookie ? { cookie } : {}) },
  });

const stateOf = async (id: string) =>
  (await run("select status, error, received_at from inbound_messages where id = $1", [id]))[0];
const audits = () =>
  run("select actor_user_id, action, tenant_id, target, metadata from internal_audit");

describe("POST /api/internal/messages/:id/reprocess", () => {
  it("failed vira received, sem erro; enfileira o job do webhook e deixa a trilha", async () => {
    const m = await addMessage();
    const response = await reprocess(m.id);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({ status: "requeued" });
    expect(internalReprocessSchema.safeParse(response.json()).success).toBe(true);
    expect(response.headers["cache-control"]).toBe("no-store");

    const row = await stateOf(m.id);
    expect(row.status).toBe("received");
    expect(row.error).toBeNull();
    expect(row.received_at.toISOString()).toBe("2026-11-09T10:00:00.000Z");

    expect(h.reprocessQueue.jobs).toEqual([
      {
        queue: "process-inbound",
        payload: { inboundMessageId: m.id, waMessageId: m.waMessageId },
        singletonKey: m.waMessageId,
      },
    ]);
    const trail = await audits();
    expect(trail).toEqual([
      {
        actor_user_id: staffUserId,
        action: "message.reprocess",
        tenant_id: tenantId,
        target: m.id,
        metadata: {},
      },
    ]);
    for (const text of [
      response.body,
      JSON.stringify(trail),
      JSON.stringify(h.reprocessQueue.jobs),
    ]) {
      expect(text).not.toContain(SECRET_TEXT);
      expect(text).not.toContain(SECRET_TRANSCRIPTION);
    }
  });

  it("corpo: `{}` e ausente passam; qualquer chave dá 422 `invalid_request` e nada muda", async () => {
    const m = await addMessage();
    const withBody = (payload: string) =>
      h.app.inject({
        method: "POST",
        url: `/api/internal/messages/${m.id}/reprocess`,
        remoteAddress: nextIp(),
        headers: { origin: ORIGIN, cookie: session, "content-type": "application/json" },
        payload,
      });
    for (const payload of [
      '{"inboundMessageId":"x"}',
      '{"force":true}',
      "[]",
      '"texto"',
      "null",
      "{",
    ]) {
      const response = await withBody(payload);
      expect(response.statusCode, payload).toBe(422);
      expect(response.json(), payload).toEqual({ code: "invalid_request" });
    }
    expect((await stateOf(m.id)).status).toBe("failed");
    expect(h.reprocessQueue.jobs).toEqual([]);
    expect(await audits()).toEqual([]);
    // `{}` (como a tela manda) passa.
    expect((await withBody("{}")).statusCode).toBe(200);
  });

  it("dois cliques ao mesmo tempo: um 200, um 409 `not_failed`, um job e uma trilha", async () => {
    const m = await addMessage();
    const responses = await Promise.all([reprocess(m.id), reprocess(m.id)]);
    expect(responses.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect(responses.find((r) => r.statusCode === 409)?.json()).toEqual({ code: "not_failed" });
    expect(h.reprocessQueue.jobs).toHaveLength(1);
    expect(await audits()).toHaveLength(1);
  });

  it("clique repetido depois: 409 `not_failed`, sem novo job nem nova trilha", async () => {
    const m = await addMessage();
    expect((await reprocess(m.id)).statusCode).toBe(200);
    const again = await reprocess(m.id);
    expect(again.statusCode).toBe(409);
    expect(again.json()).toEqual({ code: "not_failed" });
    expect(h.reprocessQueue.jobs).toHaveLength(1);
    expect(await audits()).toHaveLength(1);
  });

  it.each(["received", "processing", "needs_answer", "processed"])(
    "mensagem %s: 409 `not_failed`, nada muda",
    async (status) => {
      const m = await addMessage({ status, error: null });
      const response = await reprocess(m.id);
      expect(response.statusCode).toBe(409);
      expect(response.json()).toEqual({ code: "not_failed" });
      expect((await stateOf(m.id)).status).toBe(status);
      expect(h.reprocessQueue.jobs).toEqual([]);
      expect(await audits()).toEqual([]);
    },
  );

  it("com lançamento ligado à mensagem: 409 `message_has_entries`, continua failed", async () => {
    const m = await addMessage();
    await addEntry(m.id);
    const response = await reprocess(m.id);
    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({ code: "message_has_entries" });
    expect((await stateOf(m.id)).status).toBe("failed");
    expect(h.reprocessQueue.jobs).toEqual([]);
    expect(await audits()).toEqual([]);
  });

  it("id que não existe ou não é UUID: 404 `not_found`", async () => {
    for (const id of [uuidv7(), "abc"]) {
      const response = await reprocess(id);
      expect(response.statusCode, id).toBe(404);
      expect(response.json(), id).toEqual({ code: "not_found" });
    }
    expect(h.reprocessQueue.jobs).toEqual([]);
    expect(await audits()).toEqual([]);
  });

  it("fila fora do ar: 503, a mensagem volta a failed com o erro de antes e o clique pode se repetir", async () => {
    const m = await addMessage();
    h.reprocessQueue.failWith = new Error("fila fora do ar");
    h.logLines.length = 0;
    const response = await reprocess(m.id);
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ code: "internal" });
    const failure = h.logLines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((line) => line.msg === "falha ao reenfileirar mensagem");
    expect(failure).toMatchObject({
      errorName: "ReprocessEnqueueError",
      inboundMessageId: m.id,
      reverted: true,
    });
    expect(h.logLines.join("")).not.toContain("fila fora do ar");
    expect(h.logLines.join("")).not.toContain(SECRET_TEXT);
    expect(await stateOf(m.id)).toMatchObject({ status: "failed", error: "MediaUnavailable" });
    expect(h.reprocessQueue.jobs).toEqual([]);
    // A trilha fica: a equipe tentou (o clique é uma ação registrada).
    expect(await audits()).toHaveLength(1);

    const retry = await reprocess(m.id);
    expect(retry.statusCode, retry.body).toBe(200);
    expect(h.reprocessQueue.jobs).toHaveLength(1);
    expect((await stateOf(m.id)).status).toBe("received");
  });

  it('fila fora do ar e a volta a `failed` também falha: 503 e o log diz `reverted: "error"`', async () => {
    const m = await addMessage();
    h.reprocessQueue.failWith = new Error("fila fora do ar");
    h.logLines.length = 0;
    await run("revoke update on inbound_messages from app_ingest");
    try {
      expect((await reprocess(m.id)).statusCode).toBe(503);
    } finally {
      await run("grant update on inbound_messages to app_ingest");
    }
    const failure = h.logLines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((line) => line.msg === "falha ao reenfileirar mensagem");
    expect(failure).toMatchObject({ inboundMessageId: m.id, reverted: "error" });
    // Sem job e sem a volta: é o estado que o log precisa denunciar.
    expect((await stateOf(m.id)).status).toBe("received");
  });

  it("job já pendente na chave: 409 `reprocess_pending`, a mensagem continua failed", async () => {
    const m = await addMessage();
    h.reprocessQueue.jobs.push({
      queue: "process-inbound",
      payload: {},
      singletonKey: m.waMessageId,
    });
    const response = await reprocess(m.id);
    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({ code: "reprocess_pending" });
    expect(await stateOf(m.id)).toMatchObject({ status: "failed", error: "MediaUnavailable" });
    expect(h.reprocessQueue.jobs).toHaveLength(1);
  });

  it("sem conseguir gravar a trilha: 500, a mensagem continua failed e nada é enfileirado", async () => {
    const m = await addMessage();
    await run("revoke insert on internal_audit from app_internal");
    try {
      expect((await reprocess(m.id)).statusCode).toBe(500);
    } finally {
      await run("grant insert on internal_audit to app_internal");
    }
    expect((await stateOf(m.id)).status).toBe("failed");
    expect(h.reprocessQueue.jobs).toEqual([]);
  });

  it("a guarda vale: sem sessão 401; fora da lista 403; sem segundo fator 403; nada muda", async () => {
    const m = await addMessage();
    expect((await reprocess(m.id, null)).statusCode).toBe(401);

    const owner = cookieJar(
      await post("/api/auth/sign-in/email", {
        email: (await run("select email from users where id = $1", [ownerId]))[0]?.email,
        password: PASSWORD,
      }),
    );
    const outside = await reprocess(m.id, owner);
    expect(outside.statusCode).toBe(403);
    expect(outside.json()).toEqual({ code: "forbidden" });

    const email = `semfator${++counter}@produto.test`;
    h.internalStaff.add(email);
    const userId = uuidv7();
    await run("insert into users (id, name, email, email_verified) values ($1, 'Eq', $2, true)", [
      userId,
      email,
    ]);
    const { hashPassword } = await import("better-auth/crypto");
    await run(
      `insert into accounts (id, account_id, provider_id, user_id, password)
       values ($1, $2::text, 'credential', $2::uuid, $3)`,
      [uuidv7(), userId, await hashPassword(PASSWORD)],
    );
    const noFactor = cookieJar(
      await post("/api/auth/sign-in/email", { email, password: PASSWORD }),
    );
    const refused = await reprocess(m.id, noFactor);
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toEqual({ code: "internal_second_factor_required" });

    expect((await stateOf(m.id)).status).toBe("failed");
    expect(h.reprocessQueue.jobs).toEqual([]);
    expect(await audits()).toEqual([]);
  });
});

describe("com o pg-boss de verdade (`singletonKey` do webhook)", () => {
  let queue: PgBossQueue;
  let reprocessMessage: ReturnType<typeof createReprocessMessage>;

  beforeAll(async () => {
    queue = await createPgBossQueue(h.db.urls.admin, (error) => {
      throw error;
    });
    reprocessMessage = createReprocessMessage({
      admin: createMessageReprocessAdmin({
        internal: createDatabase(h.db.internal),
        ingest: createDatabase(h.db.ingest),
        app: createDatabase(h.appPool),
      }),
      queue,
    });
  });
  afterAll(async () => {
    await queue?.stop();
  });
  beforeEach(async () => {
    await run("delete from pgboss.job");
  });

  const jobStates = async (waMessageId: string) =>
    (
      await run(
        "select state from pgboss.job where name = 'process-inbound' and singleton_key = $1 order by created_on",
        [waMessageId],
      )
    ).map((row) => row.state as string);

  it("barra job pendente e permite reprocessar depois que o job anterior terminou", async () => {
    const m = await addMessage();
    expect(await reprocessMessage(m.id, staffUserId)).toBe("requeued");
    expect(await jobStates(m.waMessageId)).toEqual(["created"]);

    // A mensagem volta a `failed` com o job anterior ainda pendente: a fila barra o segundo job e
    // a mensagem não pode ficar `received` sem quem a processe: reverte e responde `busy`.
    await run("update inbound_messages set status = 'failed', error = 'X' where id = $1", [m.id]);
    expect(await reprocessMessage(m.id, staffUserId)).toBe("busy");
    expect(await jobStates(m.waMessageId)).toEqual(["created"]);
    expect(await stateOf(m.id)).toMatchObject({ status: "failed", error: "X" });

    // O job esgotou as tentativas (failed) e a mensagem falhou de novo: reprocessar cria outro.
    await run("update pgboss.job set state = 'failed' where singleton_key = $1", [m.waMessageId]);
    await run("update inbound_messages set status = 'failed', error = 'X' where id = $1", [m.id]);
    expect(await reprocessMessage(m.id, staffUserId)).toBe("requeued");
    expect(await jobStates(m.waMessageId)).toEqual(["failed", "created"]);
  });

  it("job `active` na chave (terminando em falha na última tentativa): `busy`, a mensagem continua failed", async () => {
    const m = await addMessage({ error: "SendFailedError" });
    expect(await reprocessMessage(m.id, staffUserId)).toBe("requeued");
    await run("update pgboss.job set state = 'active' where singleton_key = $1", [m.waMessageId]);
    // O worker marca a mensagem `failed` ao fim da última tentativa, com o job ainda ativo.
    await run(
      "update inbound_messages set status = 'failed', error = 'SendFailedError' where id = $1",
      [m.id],
    );

    expect(await reprocessMessage(m.id, staffUserId)).toBe("busy");
    expect(await jobStates(m.waMessageId)).toEqual(["active"]);
    expect(await stateOf(m.id)).toMatchObject({ status: "failed", error: "SendFailedError" });
  });
});
