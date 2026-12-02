import { entryListQuerySchema } from "@app/core/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase, createPool, type Database } from "../src/client";
import { uuidv7 } from "../src/uuid";
import { createWhatsappQueryStore } from "../src/whatsapp-query-store";
import { startTestDatabase, type TestDatabase } from "./database";

let db: TestDatabase;
let appPool: ReturnType<typeof createPool>;
let appDb: Database;

const tenantA = uuidv7();
const tenantB = uuidv7();
const unitA = uuidv7();
const unitB = uuidv7();
const owner = uuidv7();
const staff = uuidv7();
const userB = uuidv7();
const inboundA1 = uuidv7();
const inboundA2 = uuidv7();
const inboundB = uuidv7();

async function inbound(id: string, tenant: string, user: string, receivedAt: string) {
  await db.admin.query(
    `insert into inbound_messages (id, tenant_id, user_id, wa_message_id, type, raw, received_at)
     values ($1, $2, $3, $4, 'text', '{}', $5)`,
    [id, tenant, user, `wamid.${id}`, receivedAt],
  );
}

async function entry(tenant: string, unit: string, user: string, type: string, cents: number) {
  await db.admin.query(
    `insert into entries (id, tenant_id, unit_id, type, occurred_on, paid_on, description,
       amount_cents, net_cents, created_by, sales_channel_id)
     values ($1, $2, $3, $4, '2026-10-10', '2026-10-10', $5, $6, $6, $7,
       case when $4 = 'revenue' then (select id from sales_channels where tenant_id = $2 limit 1) end)`,
    [uuidv7(), tenant, unit, type, `Lançamento ${cents}`, cents, user],
  );
}

const query = (extra: Record<string, unknown> = {}) =>
  entryListQuerySchema.parse({ from: "2026-10-01", to: "2026-10-31", ...extra });

beforeAll(async () => {
  db = await startTestDatabase();
  appPool = createPool(db.urls.app);
  appDb = createDatabase(appPool);
  for (const [t, u, user] of [
    [tenantA, unitA, owner],
    [tenantB, unitB, userB],
  ] as const) {
    await db.admin.query("insert into tenants (id, name) values ($1, 'Restaurante')", [t]);
    await db.admin.query("insert into units (id, tenant_id, name) values ($1, $2, 'Matriz')", [
      u,
      t,
    ]);
    await db.admin.query("insert into users (id, name, email) values ($1, 'Pessoa', $2)", [
      user,
      `${user}@ex.com`,
    ]);
  }
  await db.admin.query("insert into users (id, name, email) values ($1, 'Lançador', $2)", [
    staff,
    `${staff}@ex.com`,
  ]);
  for (const t of [tenantA, tenantB]) {
    await db.admin.query(
      "insert into sales_channels (id, tenant_id, name) values ($1, $2, 'Salão')",
      [uuidv7(), t],
    );
  }
  await inbound(inboundA1, tenantA, owner, "2026-10-20T10:00:00Z");
  await inbound(inboundA2, tenantA, staff, "2026-10-20T12:00:00Z");
  await inbound(inboundB, tenantB, userB, "2026-10-20T12:00:00Z");
  await entry(tenantA, unitA, owner, "revenue", 10000);
  await entry(tenantA, unitA, staff, "expense", 2500);
  await entry(tenantA, unitA, staff, "expense", 1500);
  await entry(tenantB, unitB, userB, "revenue", 99999);
}, 120_000);

afterAll(async () => {
  await appPool?.end();
  await db?.stop();
});

describe("createWhatsappQueryStore", () => {
  it("record duas vezes com a mesma mensagem grava uma linha, sem erro", async () => {
    const store = createWhatsappQueryStore(appDb);
    const input = {
      tenantId: tenantA,
      userId: owner,
      inboundMessageId: inboundA1,
      queryKind: "summary" as const,
    };
    await store.record({ id: uuidv7(), ...input });
    await store.record({ id: uuidv7(), ...input });
    const r = await db.admin.query<{ n: number }>(
      "select count(*)::int n from whatsapp_queries where inbound_message_id = $1",
      [inboundA1],
    );
    expect(r.rows[0]?.n).toBe(1);
  });

  it("record aceita os tipos novos", async () => {
    const store = createWhatsappQueryStore(appDb);
    await store.record({
      id: uuidv7(),
      tenantId: tenantB,
      userId: userB,
      inboundMessageId: inboundB,
      queryKind: "item_price",
    });
    const r = await db.admin.query<{ k: string }>(
      "select query_kind k from whatsapp_queries where inbound_message_id = $1",
      [inboundB],
    );
    expect(r.rows[0]?.k).toBe("item_price");
  });

  it("countSince conta só a empresa e só a partir de since", async () => {
    const store = createWhatsappQueryStore(appDb);
    await store.record({
      id: uuidv7(),
      tenantId: tenantA,
      userId: staff,
      inboundMessageId: inboundA2,
      queryKind: "my_entries",
    });
    await store.record({
      id: uuidv7(),
      tenantId: tenantB,
      userId: userB,
      inboundMessageId: inboundB,
      queryKind: "summary",
    });
    expect(await store.countSince(tenantA, new Date(Date.now() - 60_000))).toBe(2);
    expect(await store.countSince(tenantA, new Date(Date.now() + 60_000))).toBe(0);
    expect(await store.countSince(tenantB, new Date(Date.now() - 60_000))).toBe(1);
  });

  it("myEntries do lançador traz só os dele, com totais", async () => {
    const store = createWhatsappQueryStore(appDb);
    const got = await store.myEntries(
      tenantA,
      { unitIds: [unitA], ownerUserId: staff, includeSensitive: false },
      query(),
    );
    expect(got.rows.map((r) => r.amountCents).sort()).toEqual([1500, 2500]);
    expect(got.rows[0]).toEqual(
      expect.objectContaining({ occurredOn: "2026-10-10", type: "expense" }),
    );
    expect(got.rows.every((r) => r.description.startsWith("Lançamento"))).toBe(true);
    expect(got.totals).toEqual({ count: 2, revenueCents: 0, expenseCents: 4000 });
  });

  it("myEntries do dono com createdBy = ele traz só os dele", async () => {
    const store = createWhatsappQueryStore(appDb);
    const got = await store.myEntries(
      tenantA,
      { unitIds: "all", ownerUserId: null, includeSensitive: true },
      query({ createdBy: owner }),
    );
    expect(got.rows.map((r) => r.amountCents)).toEqual([10000]);
    expect(got.totals).toEqual({ count: 1, revenueCents: 10000, expenseCents: 0 });
  });
});
