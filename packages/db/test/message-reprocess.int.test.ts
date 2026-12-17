import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, type Database } from "../src/client";
import { createMessageReprocessAdmin } from "../src/message-reprocess";
import { uuidv7 } from "../src/uuid";
import { startTestDatabase, type TestDatabase } from "./database";
import { createTenant, type TenantFixture } from "./fixtures";

/**
 * Reprocessar mensagem com falha (RF38, C13, C23): o estado só volta a `received` pelo UPDATE
 * condicional, a trilha e o requeue vivem ou morrem juntos, e o conteúdo nunca sai.
 */
const SECRET_TEXT = "paguei o gás do restaurante, conta do seu Zé";

let db: TestDatabase;
let a: TenantFixture;
let staffUserId: string;
let admin: ReturnType<typeof createMessageReprocessAdmin>;

const run = (sql: string, params: unknown[] = []) => db.admin.query(sql, params);

beforeAll(async () => {
  db = await startTestDatabase();
  a = await createTenant(db.admin, "Cantina");
  staffUserId = a.userId;
  admin = createMessageReprocessAdmin({
    internal: createDatabase(db.internal),
    ingest: createDatabase(db.ingest),
    app: createDatabase(db.app),
  });
}, 180_000);

afterAll(async () => {
  await db?.stop();
});

beforeEach(async () => {
  await run("delete from internal_audit");
});

async function addMessage(
  tenant: TenantFixture | null,
  m: { status?: string; error?: string | null } = {},
): Promise<{ id: string; waMessageId: string }> {
  const id = uuidv7();
  const waMessageId = `wamid.${id}`;
  await run(
    `insert into inbound_messages
       (id, tenant_id, wa_message_id, type, text, transcription, raw, status, error, received_at,
        updated_at)
     values ($1, $2, $3, 'text', $4, $4, '{}', $5, $6, '2026-11-09T10:00:00Z',
        '2026-11-09T10:00:05Z')`,
    [id, tenant?.tenantId ?? null, waMessageId, SECRET_TEXT, m.status ?? "failed", m.error ?? "X"],
  );
  return { id, waMessageId };
}

async function addEntry(tenant: TenantFixture, messageId: string, deleted = false) {
  await run(
    `insert into entries (id, tenant_id, unit_id, type, occurred_on, paid_on, description,
       amount_cents, net_cents, category_id, inbound_message_id, created_by, deleted_at)
     values ($1, $2, $3, 'expense', '2026-11-05', '2026-11-05', 'Mercado', 100, 100, $4, $5, $6, $7)`,
    [
      uuidv7(),
      tenant.tenantId,
      tenant.unitId,
      tenant.categoryId,
      messageId,
      tenant.userId,
      deleted ? "2026-11-06T00:00:00Z" : null,
    ],
  );
}

const messageRow = async (id: string) =>
  (
    await run("select status, error, received_at, updated_at from inbound_messages where id = $1", [
      id,
    ])
  ).rows[0];
const audits = async () =>
  (
    await run(
      "select actor_user_id, action, tenant_id, target, metadata from internal_audit order by created_at",
    )
  ).rows;

describe("requeueFailed", () => {
  it("failed vira received, sem erro, com a data de recebimento intacta, e deixa a trilha", async () => {
    const m = await addMessage(a, { error: "SendFailedError" });
    const result = await admin.requeueFailed(m.id, staffUserId);
    expect(result).toEqual({
      kind: "requeued",
      waMessageId: m.waMessageId,
      tenantId: a.tenantId,
      previousError: "SendFailedError",
    });
    const row = await messageRow(m.id);
    expect(row.status).toBe("received");
    expect(row.error).toBeNull();
    expect(row.received_at.toISOString()).toBe("2026-11-09T10:00:00.000Z");
    expect(row.updated_at.getTime()).toBeGreaterThan(new Date("2026-11-09T10:00:05Z").getTime());
    const trail = await audits();
    expect(trail).toEqual([
      {
        actor_user_id: staffUserId,
        action: "message.reprocess",
        tenant_id: a.tenantId,
        target: m.id,
        metadata: {},
      },
    ]);
    expect(JSON.stringify(trail)).not.toContain(SECRET_TEXT);
  });

  it("mensagem sem empresa (remetente desconhecido) também volta, com a trilha sem empresa", async () => {
    const m = await addMessage(null);
    const result = await admin.requeueFailed(m.id, staffUserId);
    expect(result.kind).toBe("requeued");
    expect((await messageRow(m.id)).status).toBe("received");
    expect((await audits())[0]).toMatchObject({ tenant_id: null, target: m.id });
  });

  it.each(["received", "processing", "needs_answer", "processed"])(
    "%s: `not_failed`, nada muda e nada é registrado",
    async (status) => {
      const m = await addMessage(a, { status, error: null });
      expect(await admin.requeueFailed(m.id, staffUserId)).toEqual({ kind: "not_failed" });
      expect((await messageRow(m.id)).status).toBe(status);
      expect(await audits()).toEqual([]);
    },
  );

  it("com lançamento ligado (mesmo na lixeira): `has_entries`, continua failed, sem trilha", async () => {
    for (const deleted of [false, true]) {
      const m = await addMessage(a);
      await addEntry(a, m.id, deleted);
      expect(await admin.requeueFailed(m.id, staffUserId), `deleted=${deleted}`).toEqual({
        kind: "has_entries",
      });
      expect((await messageRow(m.id)).status).toBe("failed");
    }
    expect(await audits()).toEqual([]);
  });

  it("id que não existe ou malformado: `not_found`", async () => {
    for (const id of [uuidv7(), "abc", ""]) {
      expect(await admin.requeueFailed(id, staffUserId), id).toEqual({ kind: "not_found" });
    }
    expect(await audits()).toEqual([]);
  });

  it("sem conseguir gravar a trilha, a mensagem continua failed", async () => {
    const m = await addMessage(a);
    await run("revoke insert on internal_audit from app_internal");
    try {
      await expect(admin.requeueFailed(m.id, staffUserId)).rejects.toThrow();
    } finally {
      await run("grant insert on internal_audit to app_internal");
    }
    expect((await messageRow(m.id)).status).toBe("failed");
  });

  it("autor inexistente (a trilha recusa): a mensagem continua failed", async () => {
    const m = await addMessage(a);
    await expect(admin.requeueFailed(m.id, uuidv7())).rejects.toThrow();
    expect((await messageRow(m.id)).status).toBe("failed");
  });

  it("dois cliques ao mesmo tempo: um `requeued`, um `not_failed` e uma trilha só", async () => {
    const m = await addMessage(a);
    const results = await Promise.all([
      admin.requeueFailed(m.id, staffUserId),
      admin.requeueFailed(m.id, staffUserId),
    ]);
    expect(results.map((r) => r.kind).sort()).toEqual(["not_failed", "requeued"]);
    expect(await audits()).toHaveLength(1);
  });

  it("outra via mudou a mensagem entre a leitura e a escrita: o UPDATE condicional recusa e a trilha desfaz", async () => {
    const m = await addMessage(a);
    // Outra transação (sem commit) já tomou a linha: a leitura ainda vê `failed`, mas o UPDATE do
    // requeue espera e, quando ela termina, relê a linha e não casa mais com `status = 'failed'`.
    const other = await db.admin.connect();
    try {
      await other.query("begin");
      await other.query("update inbound_messages set status = 'processed' where id = $1", [m.id]);
      const pending = admin.requeueFailed(m.id, staffUserId);
      await new Promise((resolve) => setTimeout(resolve, 300));
      await other.query("commit");
      expect(await pending).toEqual({ kind: "not_failed" });
    } finally {
      other.release();
    }
    expect((await messageRow(m.id)).status).toBe("processed");
    expect(await audits()).toEqual([]);
  });

  it("um lançamento que aparece entre a leitura e a escrita barra o UPDATE (`has_entries`)", async () => {
    const m = await addMessage(a);
    const other = await db.admin.connect();
    try {
      await other.query("begin");
      // O lançamento do worker, ainda sem commit: a chave estrangeira trava a linha da mensagem.
      await other.query(
        `insert into entries (id, tenant_id, unit_id, type, occurred_on, paid_on, description,
           amount_cents, net_cents, category_id, inbound_message_id, created_by)
         values ($1, $2, $3, 'expense', '2026-11-05', '2026-11-05', 'Tardio', 100, 100, $4, $5, $6)`,
        [uuidv7(), a.tenantId, a.unitId, a.categoryId, m.id, a.userId],
      );
      const pending = admin.requeueFailed(m.id, staffUserId);
      await new Promise((resolve) => setTimeout(resolve, 300));
      await other.query("commit");
      expect(await pending).toEqual({ kind: "has_entries" });
    } finally {
      other.release();
    }
    expect((await messageRow(m.id)).status).toBe("failed");
    expect(await audits()).toEqual([]);
  });

  it("falha depois do requeue (ex.: o commit da trilha): a mensagem volta a failed com o erro de antes", async () => {
    const m = await addMessage(a, { error: "SendFailedError" });
    const real = createDatabase(db.internal);
    const failingCommit = {
      ...real,
      transaction: async (...args: Parameters<Database["transaction"]>) => {
        await real.transaction(...args);
        throw new Error("commit perdido");
      },
    } as unknown as Database;
    const flaky = createMessageReprocessAdmin({
      internal: failingCommit,
      ingest: createDatabase(db.ingest),
      app: createDatabase(db.app),
    });
    await expect(flaky.requeueFailed(m.id, staffUserId)).rejects.toThrow("commit perdido");
    const row = await messageRow(m.id);
    expect(row.status).toBe("failed");
    expect(row.error).toBe("SendFailedError");
  });
});

describe("revertRequeue", () => {
  it("received volta a failed com o erro de antes; outro estado não é tocado", async () => {
    const m = await addMessage(a, { status: "received", error: null });
    expect(await admin.revertRequeue(m.id, "SendFailedError")).toBe(true);
    expect(await messageRow(m.id)).toMatchObject({ status: "failed", error: "SendFailedError" });

    const claimed = await addMessage(a, { status: "processing", error: null });
    expect(await admin.revertRequeue(claimed.id, "X")).toBe(false);
    expect((await messageRow(claimed.id)).status).toBe("processing");
  });
});

describe("papéis", () => {
  it("app_internal continua sem UPDATE em inbound_messages e sem ler wa_message_id e o texto", async () => {
    const m = await addMessage(a);
    await expect(
      db.internal.query("update inbound_messages set status = 'received' where id = $1", [m.id]),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      db.internal.query("select wa_message_id from inbound_messages where id = $1", [m.id]),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      db.internal.query("select text from inbound_messages where id = $1", [m.id]),
    ).rejects.toMatchObject({ code: "42501" });
  });
});
