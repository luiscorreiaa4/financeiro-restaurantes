import { businessMonthRange, type QueryDimension, quotaMonthAt } from "@app/core";
import { entryListQuerySchema, type Period } from "@app/core/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase, createPool, type Database, withTenant } from "../src/client";
import { createInternalReader } from "../src/internal-reader";
import { createMessageReprocessAdmin } from "../src/message-reprocess";
import { createOutboundMessageRepo, type NewOutboundMessage } from "../src/outbound-message-repo";
import { reportReader } from "../src/report-reader";
import { createSuppliersSettingsRepo } from "../src/suppliers-settings-repo";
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

/** A cota sempre nasce com a entrega pendente. */
const recorded = <T extends { queryKind?: "summary" | "my_entries" | "item_price" }>(
  input: T,
  now: () => Date = () => new Date(),
) => ({
  ...input,
  usage: [],
  clock: { now },
  delivery: {
    id: uuidv7(),
    outcome: "report" as const,
    today: "2026-10-20",
    query: {
      query: (input.queryKind ?? "summary") as "summary",
      period: { kind: "today" as const },
      unit: { kind: "current" as const },
    },
  },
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
    await store.record(recorded({ id: uuidv7(), ...input }));
    await store.record(recorded({ id: uuidv7(), ...input }));
    await store.charge(tenantA, inboundA1);
    await store.charge(tenantA, inboundA1);
    const r = await db.admin.query<{ n: number }>(
      "select count(*)::int n from whatsapp_queries where inbound_message_id = $1",
      [inboundA1],
    );
    expect(r.rows[0]?.n).toBe(1);
    const delivery = await db.admin.query(
      "select status from pending_questions where inbound_message_id = $1",
      [inboundA1],
    );
    expect(delivery.rows).toEqual([{ status: "answered" }]);
  });

  it("record aceita os tipos novos", async () => {
    const store = createWhatsappQueryStore(appDb);
    await store.record(
      recorded({
        id: uuidv7(),
        tenantId: tenantB,
        userId: userB,
        inboundMessageId: inboundB,
        queryKind: "item_price" as const,
      }),
    );
    await store.charge(tenantB, inboundB);
    const r = await db.admin.query<{ k: string }>(
      "select query_kind k from whatsapp_queries where inbound_message_id = $1",
      [inboundB],
    );
    expect(r.rows[0]?.k).toBe("item_price");
  });

  it("R17 A4 vaga admitida de novo conta no mês da nova admissão", async () => {
    const store = createWhatsappQueryStore(appDb);
    let at = new Date("2026-10-20T12:00:00Z");
    const input = recorded(
      {
        id: uuidv7(),
        tenantId: tenantA,
        userId: owner,
        inboundMessageId: inboundA2,
        queryKind: "summary" as const,
      },
      () => at,
    );
    await db.admin.query("delete from whatsapp_queries where inbound_message_id=$1", [inboundA2]);
    await db.admin.query("delete from pending_questions where inbound_message_id=$1", [inboundA2]);
    await store.record(input);
    at = new Date("2026-11-29T12:00:00Z");
    expect(await store.record(input)).toBe(true);
    await store.charge(tenantA, inboundA2);
    const { rows } = await db.admin.query(
      "select created_at from whatsapp_queries where inbound_message_id=$1",
      [inboundA2],
    );
    expect(rows).toEqual([{ created_at: at }]);
    // A linha volta para agora: o próximo teste conta as consultas do último minuto.
    await db.admin.query(
      "update whatsapp_queries set created_at=now() where inbound_message_id=$1",
      [inboundA2],
    );
  });

  it("countCharged conta só a empresa e só o período", async () => {
    const store = createWhatsappQueryStore(appDb);
    await store.record(
      recorded({
        id: uuidv7(),
        tenantId: tenantA,
        userId: staff,
        inboundMessageId: inboundA2,
        queryKind: "my_entries" as const,
      }),
    );
    await store.record(
      recorded({
        id: uuidv7(),
        tenantId: tenantB,
        userId: userB,
        inboundMessageId: inboundB,
        queryKind: "summary" as const,
      }),
    );
    await store.charge(tenantA, inboundA2);
    await store.charge(tenantB, inboundB);
    const from = (offset: number) => ({
      from: new Date(Date.now() + offset),
      to: new Date(Date.now() + 120_000),
    });
    expect(await store.countCharged(tenantA, from(-60_000))).toBe(2);
    expect(await store.countCharged(tenantA, from(60_000))).toBe(0);
    expect(await store.countCharged(tenantB, from(-60_000))).toBe(1);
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

// ---------------------------------------------------------------------------------------------
// R18: a cota é admitida, cobrada e lida pela mesma regra.
// ---------------------------------------------------------------------------------------------

/** Empresa nova, com um usuário. */
async function company(plan = "trial") {
  const tenantId = uuidv7();
  const userId = uuidv7();
  await db.admin.query("insert into tenants (id, name, plan) values ($1, 'Cota', $2)", [
    tenantId,
    plan,
  ]);
  await db.admin.query("insert into users (id, name, email) values ($1, 'Pessoa', $2)", [
    userId,
    `${userId}@ex.com`,
  ]);
  return { tenantId, userId };
}
type Company = Awaited<ReturnType<typeof company>>;

/** Mensagem que o worker já pegou, como toda que chega à admissão. */
async function claimed({ tenantId, userId }: Company) {
  const id = uuidv7();
  await inbound(id, tenantId, userId, "2026-11-10T12:00:00Z");
  await setStatus(id, "processing");
  return id;
}
const setStatus = (id: string, status: string) =>
  db.admin.query("update inbound_messages set status=$2 where id=$1", [id, status]);

const setQuota = ({ tenantId, userId }: Company, queries: number) =>
  db.admin.query(
    `insert into tenant_limit_overrides (id, tenant_id, whatsapp_queries_per_month, updated_by)
     values ($1, $2, $3, $4)
     on conflict (tenant_id) do update set whatsapp_queries_per_month = excluded.whatsapp_queries_per_month`,
    [uuidv7(), tenantId, queries, userId],
  );

const quotaStore = () => createWhatsappQueryStore(appDb);
const MID_NOVEMBER = () => new Date("2026-11-10T12:00:00Z");
const admit = (c: Company, inboundMessageId: string, now = MID_NOVEMBER) =>
  quotaStore().record(
    recorded({ id: uuidv7(), ...c, inboundMessageId, queryKind: "summary" as const }, now),
  );

/** O que cada leitor real vê no mês `AAAA-MM`. */
async function seenIn({ tenantId }: Company, month = "2026-11") {
  const range = businessMonthRange(month);
  const report = await createInternalReader(createDatabase(db.internal)).usageByMonth(month);
  return {
    owner: await quotaStore().countCharged(tenantId, range),
    team: report.items.find((item) => item.tenant.id === tenantId)?.queriesUsed,
    admission: await quotaStore().countOccupied(tenantId, range),
  };
}
const nobody = { owner: 0, team: 0, admission: 0 };
const everyone = { owner: 1, team: 1, admission: 1 };
const reserved = { owner: 0, team: 0, admission: 1 };

const outbound = () => createOutboundMessageRepo({ ingest: createDatabase(db.ingest), app: appDb });
const reply = (over: Partial<NewOutboundMessage>): NewOutboundMessage => ({
  waMessageId: `out.${uuidv7()}`,
  toWaId: "5511900000000",
  text: "Resumo",
  purpose: "report",
  tenantId: null,
  inboundMessageId: null,
  repliedToWaMessageId: null,
  ...over,
});
const outputs = async (inboundMessageId: string) =>
  (
    await db.admin.query("select id from outbound_messages where inbound_message_id=$1", [
      inboundMessageId,
    ])
  ).rowCount;

/**
 * Outra conexão segura a vez da empresa. Com `waiting` conexões paradas nela, confirma `change` e
 * solta: tudo o que as admissões lerem depois da espera já é o valor novo.
 */
async function whileWaiting<T>(
  { tenantId }: Company,
  attempts: () => Promise<T>[],
  change: () => Promise<unknown> = async () => {},
): Promise<T[]> {
  const blocker = await db.admin.connect();
  let running: Promise<T>[] = [];
  try {
    const { rows } = await blocker.query("select pg_backend_pid() pid");
    await blocker.query("begin");
    await blocker.query("select pg_advisory_xact_lock(hashtext($1))", [`quota:${tenantId}`]);
    running = attempts();
    await expect
      .poll(
        async () =>
          (
            await db.admin.query(
              `select 1 from pg_stat_activity a
                where wait_event = 'advisory' and $1 = any(pg_blocking_pids(a.pid))`,
              [rows[0].pid],
            )
          ).rowCount,
      )
      .toBe(running.length);
    await change();
  } finally {
    await blocker.query("commit");
    blocker.release();
  }
  return Promise.all(running);
}

describe("R18 F4 a resposta registrada e a cobrança são uma coisa só", () => {
  it("R18 F4 registrar o relatório cobra na mesma transação, sem chamar charge", async () => {
    const c = await company();
    const id = await claimed(c);
    expect(await admit(c, id)).toBe(true);
    expect(await seenIn(c)).toEqual(reserved);
    await outbound().save(reply({ tenantId: c.tenantId, inboundMessageId: id }));
    expect(await seenIn(c)).toEqual(everyone);
    await setStatus(id, "failed");
    expect(await seenIn(c)).toEqual(everyone);
    await quotaStore().charge(c.tenantId, id);
    expect(await seenIn(c)).toEqual(everyone);
  });

  it("R18 F4 cobrança que falha desfaz a saída, e a repetição grava as duas", async () => {
    const c = await company();
    const id = await claimed(c);
    await admit(c, id);
    const save = () => outbound().save(reply({ tenantId: c.tenantId, inboundMessageId: id }));
    await db.admin.query(
      "alter table whatsapp_queries add constraint r18_down check (false) not valid",
    );
    try {
      await expect(save()).rejects.toThrow();
    } finally {
      await db.admin.query("alter table whatsapp_queries drop constraint r18_down");
    }
    expect(await outputs(id)).toBe(0);
    expect(await seenIn(c)).toEqual(reserved);
    await save();
    expect(await outputs(id)).toBe(1);
    expect(await seenIn(c)).toEqual(everyone);
  });

  it("R18 F4 saída repetida é recusada sem cobrar de novo", async () => {
    const c = await company();
    const id = await claimed(c);
    await admit(c, id);
    const save = () => outbound().save(reply({ tenantId: c.tenantId, inboundMessageId: id }));
    await save();
    await expect(save()).rejects.toThrow();
    expect(await outputs(id)).toBe(1);
    expect(await seenIn(c)).toEqual(everyone);
  });

  it("R18 F4 outra saída da mesma mensagem não cobra", async () => {
    const c = await company();
    const id = await claimed(c);
    await admit(c, id);
    for (const purpose of ["notice", "question"] as const)
      await outbound().save(reply({ purpose, tenantId: c.tenantId, inboundMessageId: id }));
    expect(await outputs(id)).toBe(2);
    expect(await seenIn(c)).toEqual(reserved);
  });

  it("R18 F4 relatório sem empresa ou sem mensagem é guardado e não cobra ninguém", async () => {
    const c = await company();
    const id = await claimed(c);
    await admit(c, id);
    const orphans = [reply({ inboundMessageId: id }), reply({ tenantId: c.tenantId }), reply({})];
    for (const orphan of orphans) await outbound().save(orphan);
    const { rowCount } = await db.admin.query(
      "select 1 from outbound_messages where wa_message_id = any($1)",
      [orphans.map((orphan) => orphan.waMessageId)],
    );
    expect(rowCount).toBe(3);
    expect(
      (await db.admin.query("select 1 from whatsapp_queries where tenant_id=$1", [c.tenantId]))
        .rowCount,
    ).toBe(0);
  });

  it("R18 F4 a saída de uma empresa não cobra a outra", async () => {
    const [a, b] = [await company(), await company()];
    const [fromA, fromB] = [await claimed(a), await claimed(b)];
    await admit(a, fromA);
    await admit(b, fromB);
    await outbound().save(reply({ tenantId: a.tenantId, inboundMessageId: fromA }));
    expect(await seenIn(a)).toEqual(everyone);
    expect(await seenIn(b)).toEqual(reserved);
    await expect(
      outbound().save(reply({ tenantId: a.tenantId, inboundMessageId: fromB })),
    ).rejects.toThrow();
    expect(await outputs(fromB)).toBe(0);
    expect(await seenIn(b)).toEqual(reserved);
  });
});

describe("R18 F5 a admissão lê o limite, o uso e o mês depois da espera", () => {
  it.each([
    { before: 1, after: 0, admitted: false },
    { before: 0, after: 1, admitted: true },
  ])(
    "R18 F5 limite de $before para $after durante a espera",
    async ({ before, after, admitted }) => {
      const c = await company();
      await setQuota(c, before);
      const id = await claimed(c);
      const got = await whileWaiting(
        c,
        () => [admit(c, id)],
        () => setQuota(c, after),
      );
      expect(got).toEqual([admitted]);
      expect(await seenIn(c)).toEqual(admitted ? reserved : nobody);
    },
  );

  it("R18 F5 plano trocado durante a espera, sem limite da equipe", async () => {
    const c = await company("professional");
    await db.admin.query(
      `with m as (
         insert into inbound_messages (id, tenant_id, user_id, wa_message_id, type, raw, status)
         select gen_random_uuid(), $1, $2, 'r18.' || gen_random_uuid(), 'text', '{}', 'processed'
           from generate_series(1, 300) g returning id)
       insert into whatsapp_queries (id, tenant_id, user_id, inbound_message_id, query_kind, created_at)
       select gen_random_uuid(), $1, $2, id, 'summary', $3 from m`,
      [c.tenantId, c.userId, MID_NOVEMBER()],
    );
    const [first, second] = [await claimed(c), await claimed(c)];
    expect(await admit(c, first)).toBe(true);
    const got = await whileWaiting(
      c,
      () => [admit(c, second)],
      () => db.admin.query("update tenants set plan='essential' where id=$1", [c.tenantId]),
    );
    expect(got).toEqual([false]);
  });

  it("R18 F5 o limite da equipe prevalece sobre o do plano, inclusive zero", async () => {
    const c = await company("professional");
    await setQuota(c, 0);
    expect(await admit(c, await claimed(c))).toBe(false);
    await setQuota(c, 1);
    expect(await admit(c, await claimed(c))).toBe(true);
    expect(await admit(c, await claimed(c))).toBe(false);
  });

  it("R18 F5 duas admissões na mesma espera disputam a última vaga: entra uma", async () => {
    const c = await company();
    await setQuota(c, 1);
    const ids = [await claimed(c), await claimed(c)];
    const got = await whileWaiting(c, () => ids.map((id) => admit(c, id)));
    expect(got.toSorted()).toEqual([false, true]);
    expect(await seenIn(c)).toEqual(reserved);
  });

  it("R18 F5 retentativa que esperou enquanto a vaga solta era ocupada não entra", async () => {
    const c = await company();
    await setQuota(c, 1);
    const [first, other] = [await claimed(c), await claimed(c)];
    await admit(c, first);
    // A resposta não saiu (janela fechada, acesso perdido): a vaga se soltou.
    await db.admin.query(
      `update pending_questions set draft = draft || '{"unanswered":true}' where inbound_message_id=$1`,
      [first],
    );
    expect(await seenIn(c)).toEqual(nobody);
    const [admitted] = await whileWaiting(
      c,
      () => [admit(c, first)],
      async () => {
        // A outra ocupou a vaga e respondeu antes de a retentativa ter a vez.
        await db.admin.query(
          `insert into whatsapp_queries (id, tenant_id, user_id, inbound_message_id, query_kind, created_at)
           values ($1, $2, $3, $4, 'summary', $5)`,
          [uuidv7(), c.tenantId, c.userId, other, MID_NOVEMBER()],
        );
      },
    );
    expect(admitted).toBe(false);
    expect(await seenIn(c)).toEqual(everyone);
  });

  it("R18 F5 mensagem devolvida à fila pela equipe só ocupa vaga quando for admitida", async () => {
    const c = await company();
    await setQuota(c, 1);
    const [failed, holder] = [await claimed(c), await claimed(c)];
    await admit(c, failed);
    await setStatus(failed, "failed");
    expect(await admit(c, holder)).toBe(true);
    await setStatus(failed, "received");
    expect(await seenIn(c)).toEqual(reserved);
    // Quem já tinha a vaga não a perde para a que ainda espera na fila.
    expect(await admit(c, holder)).toBe(true);
    await setStatus(failed, "processing");
    expect(await admit(c, failed)).toBe(false);
  });

  /** A equipe devolve à fila, pelo caminho real (F10), e o worker pega a mensagem. */
  async function requeuedAndClaimed({ userId }: Company, id: string) {
    const admin = createMessageReprocessAdmin({
      internal: createDatabase(db.internal),
      ingest: createDatabase(db.ingest),
      app: appDb,
    });
    expect((await admin.requeueFailed(id, userId)).kind).toBe("requeued");
    await setStatus(id, "processing");
  }

  it("R18 F5 duas retentativas da equipe já pegas não se recusam: a primeira a chegar entra", async () => {
    const c = await company();
    const [first, second] = [await claimed(c), await claimed(c)];
    for (const id of [first, second]) {
      expect(await admit(c, id)).toBe(true);
      await setStatus(id, "failed");
    }
    await setQuota(c, 1);
    await requeuedAndClaimed(c, first);
    await requeuedAndClaimed(c, second);
    expect(await seenIn(c)).toEqual(nobody);
    expect(await admit(c, first)).toBe(true);
    expect(await seenIn(c)).toEqual(reserved);
    expect(await admit(c, second)).toBe(false);
    expect(await seenIn(c)).toEqual(reserved);
    // Admitida, a retentativa comum do job não perde a vaga.
    expect(await admit(c, first)).toBe(true);
  });

  it("R18 F5 recusada na readmissão, a entrega antiga não segura a vaga que se abre", async () => {
    const c = await company();
    const [refused, holder] = [await claimed(c), await claimed(c)];
    expect(await admit(c, refused)).toBe(true);
    expect(await admit(c, holder)).toBe(true);
    await setQuota(c, 1);
    expect(await admit(c, refused)).toBe(false);
    await setStatus(holder, "failed");
    expect(await seenIn(c)).toEqual(nobody);
    expect(await admit(c, await claimed(c))).toBe(true);
  });

  it("R18 F5 resposta já registrada continua contando uma vez depois da devolução à fila", async () => {
    const c = await company();
    const id = await claimed(c);
    await admit(c, id);
    await outbound().save(reply({ tenantId: c.tenantId, inboundMessageId: id }));
    await setStatus(id, "failed");
    await requeuedAndClaimed(c, id);
    expect(await seenIn(c)).toEqual(everyone);
    await setQuota(c, 1);
    expect(await admit(c, id)).toBe(true);
    expect(await admit(c, await claimed(c))).toBe(false);
    expect(await seenIn(c)).toEqual(everyone);
  });

  it("R18 F5 a espera de uma empresa não segura a outra", async () => {
    const [a, b] = [await company(), await company()];
    const [fromA, fromB] = [await claimed(a), await claimed(b)];
    let other: boolean | undefined;
    const got = await whileWaiting(
      a,
      () => [admit(a, fromA)],
      async () => {
        other = await admit(b, fromB);
      },
    );
    expect(other).toBe(true);
    expect(got).toEqual([true]);
  });
});

describe("R18 L3 a consulta conta no mesmo mês para todos", () => {
  it.each([
    { at: "2026-11-01T02:59:59.999Z", month: "2026-10", other: "2026-11" },
    { at: "2026-11-01T03:00:00.000Z", month: "2026-11", other: "2026-10" },
    { at: "2026-12-01T02:59:59.999Z", month: "2026-11", other: "2026-12" },
    { at: "2026-12-01T03:00:00.000Z", month: "2026-12", other: "2026-11" },
  ])("R18 L3 admitida em $at conta em $month", async ({ at, month, other }) => {
    const c = await company();
    const id = await claimed(c);
    await admit(c, id, () => new Date(at));
    expect(await seenIn(c, month)).toEqual(reserved);
    expect(await seenIn(c, other)).toEqual(nobody);
    await outbound().save(reply({ tenantId: c.tenantId, inboundMessageId: id }));
    expect(await seenIn(c, month)).toEqual(everyone);
    expect(await seenIn(c, other)).toEqual(nobody);
  });

  it("R18 L3 a consulta do primeiro instante do mês ocupa a última vaga dele", async () => {
    const c = await company();
    await setQuota(c, 1);
    const start = () => new Date("2026-11-01T03:00:00.000Z");
    const id = await claimed(c);
    expect(await admit(c, id, start)).toBe(true);
    expect(await admit(c, await claimed(c), start)).toBe(false);
    await outbound().save(reply({ tenantId: c.tenantId, inboundMessageId: id }));
    expect(await admit(c, await claimed(c), start)).toBe(false);
  });

  it("R18 L3 retentativa em outro mês sai do antigo e ocupa vaga no novo", async () => {
    const c = await company();
    const id = await claimed(c);
    await admit(c, id, () => new Date("2026-12-01T02:59:59.999Z"));
    await admit(c, id, () => new Date("2026-12-01T03:00:00.000Z"));
    expect(await seenIn(c, "2026-11")).toEqual(nobody);
    expect(await seenIn(c, "2026-12")).toEqual(reserved);
    await outbound().save(reply({ tenantId: c.tenantId, inboundMessageId: id }));
    expect(await seenIn(c, "2026-11")).toEqual(nobody);
    expect(await seenIn(c, "2026-12")).toEqual(everyone);
  });

  it("R18 L3 admissão que atravessa a virada na espera usa a cota do mês novo", async () => {
    const c = await company();
    await setQuota(c, 1);
    let at = new Date("2026-12-01T02:59:59.999Z");
    const used = await claimed(c);
    await admit(c, used, () => at);
    await outbound().save(reply({ tenantId: c.tenantId, inboundMessageId: used }));
    // Novembro está cheio: só cabe porque a vez chegou em dezembro.
    const id = await claimed(c);
    const [admitted] = await whileWaiting(
      c,
      () => [admit(c, id, () => at)],
      async () => {
        at = new Date("2026-12-01T03:00:00.000Z");
      },
    );
    expect(admitted).toBe(true);
    await outbound().save(reply({ tenantId: c.tenantId, inboundMessageId: id }));
    expect(await seenIn(c, "2026-11")).toEqual(everyone);
    expect(await seenIn(c, "2026-12")).toEqual(everyone);
    const { rows } = await db.admin.query(
      "select created_at from whatsapp_queries where inbound_message_id=$1",
      [id],
    );
    expect(rows).toEqual([{ created_at: at }]);
    expect(quotaMonthAt(at).from).toEqual(at);
  });
});

// ---------------------------------------------------------------------------------------------
// Leituras da E12b: breakdown, itemTotal, monthly e itemPrices.
//
// Empresa C (unidade C1), novembro/2026, contas à mão (centavos):
//   Despesas: E1 10000 Insumos (supA, pix); E2 20000 Carnes, filha de Insumos (supB, cartão,
//     "Filé Mignon 2kg", 2,5 kg); E3 30000 Salários, filha sensível de Folha (pix); E4 5000
//     Folha, sensível (pix); E5 40000 Equipamentos, investimento (supA, cartão); E6 7000 sem
//     categoria, sem fornecedor e sem forma; E7 8000 categoria que a junção não traz (supA,
//     pix); E8 6000 Manutenção, filha da categoria do sistema (supB, pix).
//   Receitas: E9 100000 Vendas (Salão, pix); E10 50000 Vendas (Delivery, cartão);
//     E11 25000 sem categoria (Salão, sem forma).
//   Fora: C2 (outra unidade), lixeira e 31/10 (só entra na evolução).
// Setembro/2026: compras de arroz e feijão para o preço de insumo.
// Empresa D: os mesmos tipos de dado, que nunca aparecem em C.
// ---------------------------------------------------------------------------------------------

const NOVEMBER: Period = { from: "2026-11-01", to: "2026-11-30" };
const SEPTEMBER: Period = { from: "2026-09-01", to: "2026-09-30" };

const c = {
  tenant: uuidv7(),
  unit: uuidv7(),
  otherUnit: uuidv7(),
  user: uuidv7(),
  insumos: uuidv7(),
  carnes: uuidv7(),
  folha: uuidv7(),
  salarios: uuidv7(),
  equipamentos: uuidv7(),
  vendas: uuidv7(),
  manutencao: uuidv7(),
  hidden: uuidv7(),
  systemRoot: "",
  supA: uuidv7(),
  supB: uuidv7(),
  supC: uuidv7(),
  pix: uuidv7(),
  card: uuidv7(),
  salao: uuidv7(),
  delivery: uuidv7(),
};
const d = {
  tenant: uuidv7(),
  unit: uuidv7(),
  user: uuidv7(),
  insumos: uuidv7(),
  sup: uuidv7(),
  pix: uuidv7(),
  salao: uuidv7(),
};

interface SeedEntry {
  tenant: string;
  unit: string;
  user: string;
  type: "revenue" | "expense";
  on: string;
  cents: number;
  description?: string;
  category?: string | null;
  supplier?: string | null;
  payment?: string | null;
  channel?: string | null;
  quantity?: string | null;
  quantityUnit?: string | null;
  deleted?: boolean;
}

async function seedEntry(e: SeedEntry): Promise<string> {
  const id = uuidv7();
  await db.admin.query(
    `insert into entries (id, tenant_id, unit_id, type, occurred_on, paid_on, description,
       amount_cents, net_cents, created_by, category_id, supplier_id, payment_method_id,
       sales_channel_id, quantity, quantity_unit, deleted_at)
     values ($1, $2, $3, $4, $5, $5, $6, $7, $7, $8, $9, $10, $11, $12, $13, $14,
       case when $15::boolean then now() end)`,
    [
      id,
      e.tenant,
      e.unit,
      e.type,
      e.on,
      e.description ?? "Lançamento",
      e.cents,
      e.user,
      e.category ?? null,
      e.supplier ?? null,
      e.payment ?? null,
      e.channel ?? null,
      e.quantity ?? null,
      e.quantityUnit ?? null,
      e.deleted ?? false,
    ],
  );
  return id;
}

async function category(
  id: string,
  tenant: string | null,
  name: string,
  opts: { parent?: string; kind?: string; dreGroup?: string; sensitive?: boolean } = {},
) {
  await db.admin.query(
    `insert into categories (id, tenant_id, parent_id, name, kind, dre_group, is_sensitive)
     values ($1, $2, $3, $4, $5, $6, $7)`,
    [
      id,
      tenant,
      opts.parent ?? null,
      name,
      opts.kind ?? "expense",
      opts.dreGroup ?? "outras",
      opts.sensitive ?? false,
    ],
  );
}

/** Reconciliação: SQL independente, escrito à mão, pela conexão admin e com tenant_id explícito. */
async function independentBreakdown(
  dimension: QueryDimension,
  type: "revenue" | "expense",
  excludeSensitive: boolean,
): Promise<Record<string, number>> {
  const key = {
    category: "coalesce(p.id, cat.id, e.category_id)",
    supplier: "e.supplier_id",
    payment_method: "e.payment_method_id",
    sales_channel: "e.sales_channel_id",
  }[dimension];
  const typeFilter =
    dimension === "category" && type === "expense"
      ? "e.type = 'expense' and cat.kind is distinct from 'investment'"
      : dimension === "supplier"
        ? "e.type = 'expense'"
        : dimension === "sales_channel"
          ? "e.type = 'revenue'"
          : `e.type = '${type}'`;
  // Para o admin, a categoria movida para D aparece; ela é sensível por não pertencer a C.
  const sensitive = excludeSensitive
    ? "and (e.category_id is null or (cat.tenant_id is not distinct from e.tenant_id or cat.tenant_id is null) and cat.is_sensitive = false)"
    : "";
  const r = await db.admin.query<{ k: string | null; v: string }>(
    `select (${key})::text k, sum(e.amount_cents)::text v
       from entries e
       left join categories cat on cat.id = e.category_id
       left join categories p on p.id = cat.parent_id
      where e.tenant_id = $1 and e.unit_id = $2 and e.deleted_at is null
        and e.occurred_on between $3 and $4 and ${typeFilter} ${sensitive}
      group by 1`,
    [c.tenant, c.unit, NOVEMBER.from, NOVEMBER.to],
  );
  return Object.fromEntries(r.rows.map((row) => [String(row.k), Number(row.v)]));
}

const asMap = (rows: readonly { key: string | null; amountCents: number }[]) =>
  Object.fromEntries(rows.map((r) => [String(r.key), r.amountCents]));

const scopeC = (excludeSensitive: boolean, period: { from: string; to: string } = NOVEMBER) => ({
  unitIds: [c.unit],
  period,
  excludeSensitive,
});

describe("createWhatsappQueryStore: leituras da E12b", () => {
  beforeAll(async () => {
    for (const [t, users] of [
      [c.tenant, [c.user]],
      [d.tenant, [d.user]],
    ] as const) {
      await db.admin.query("insert into tenants (id, name) values ($1, 'Restaurante')", [t]);
      for (const u of users) {
        await db.admin.query("insert into users (id, name, email) values ($1, 'Dono', $2)", [
          u,
          `${u}@ex.com`,
        ]);
      }
    }
    await db.admin.query(
      "insert into units (id, tenant_id, name) values ($1, $3, 'Centro'), ($2, $3, 'Praia'), ($4, $5, 'Matriz')",
      [c.unit, c.otherUnit, c.tenant, d.unit, d.tenant],
    );

    // Categoria do sistema (tenant nulo) como raiz: reaproveita se o seed já a criou.
    const found = await db.admin.query<{ id: string }>(
      "select id from categories where tenant_id is null and parent_id is null and kind = 'expense' and is_sensitive = false order by name limit 1",
    );
    if (found.rows[0]) {
      c.systemRoot = found.rows[0].id;
    } else {
      c.systemRoot = uuidv7();
      await category(c.systemRoot, null, "Ocupação E12b", { dreGroup: "ocupacao" });
    }

    await category(c.insumos, c.tenant, "Insumos", { dreGroup: "cmv" });
    await category(c.carnes, c.tenant, "Carnes", { parent: c.insumos, dreGroup: "cmv" });
    await category(c.folha, c.tenant, "Folha", { dreGroup: "pessoal", sensitive: true });
    await category(c.salarios, c.tenant, "Salários", {
      parent: c.folha,
      dreGroup: "pessoal",
      sensitive: true,
    });
    await category(c.equipamentos, c.tenant, "Equipamentos", { kind: "investment" });
    await category(c.vendas, c.tenant, "Vendas", { kind: "revenue", dreGroup: "receita_bruta" });
    await category(c.manutencao, c.tenant, "Manutenção E12b", { parent: c.systemRoot });
    await category(c.hidden, c.tenant, "Categoria que vai sumir");
    await category(d.insumos, d.tenant, "Insumos", { dreGroup: "cmv" });

    for (const [id, t, name] of [
      [c.supA, c.tenant, "Atacadão"],
      [c.supB, c.tenant, "Boi Gordo"],
      [c.supC, c.tenant, "Cerealista"],
      [d.sup, d.tenant, "Fornecedor D"],
    ] as const) {
      await db.admin.query("insert into suppliers (id, tenant_id, name) values ($1, $2, $3)", [
        id,
        t,
        name,
      ]);
    }
    for (const [id, t, name] of [
      [c.pix, c.tenant, "Pix"],
      [c.card, c.tenant, "Cartão"],
      [d.pix, d.tenant, "Pix"],
    ] as const) {
      await db.admin.query(
        "insert into payment_methods (id, tenant_id, name) values ($1, $2, $3)",
        [id, t, name],
      );
    }
    for (const [id, t, name] of [
      [c.salao, c.tenant, "Salão"],
      [c.delivery, c.tenant, "Delivery"],
      [d.salao, d.tenant, "Salão"],
    ] as const) {
      await db.admin.query("insert into sales_channels (id, tenant_id, name) values ($1, $2, $3)", [
        id,
        t,
        name,
      ]);
    }

    const C = { tenant: c.tenant, unit: c.unit, user: c.user, on: "2026-11-10" };
    await seedEntry({
      ...C,
      type: "expense",
      cents: 10000,
      category: c.insumos,
      supplier: c.supA,
      payment: c.pix,
    });
    await seedEntry({
      ...C,
      type: "expense",
      cents: 20000,
      category: c.carnes,
      supplier: c.supB,
      payment: c.card,
      description: "Filé Mignon 2kg",
      quantity: "2.5",
      quantityUnit: "kg",
    });
    await seedEntry({ ...C, type: "expense", cents: 30000, category: c.salarios, payment: c.pix });
    await seedEntry({ ...C, type: "expense", cents: 5000, category: c.folha, payment: c.pix });
    await seedEntry({
      ...C,
      type: "expense",
      cents: 40000,
      category: c.equipamentos,
      supplier: c.supA,
      payment: c.card,
    });
    await seedEntry({ ...C, type: "expense", cents: 7000 });
    await seedEntry({
      ...C,
      type: "expense",
      cents: 8000,
      category: c.hidden,
      supplier: c.supA,
      payment: c.pix,
    });
    await seedEntry({
      ...C,
      type: "expense",
      cents: 6000,
      category: c.manutencao,
      supplier: c.supB,
      payment: c.pix,
    });
    await seedEntry({
      ...C,
      type: "revenue",
      cents: 100000,
      category: c.vendas,
      channel: c.salao,
      payment: c.pix,
    });
    await seedEntry({
      ...C,
      type: "revenue",
      cents: 50000,
      category: c.vendas,
      channel: c.delivery,
      payment: c.card,
    });
    await seedEntry({ ...C, type: "revenue", cents: 25000, channel: c.salao });
    // Fora do recorte: outra unidade, lixeira; 31/10 só entra na evolução.
    await seedEntry({
      ...C,
      unit: c.otherUnit,
      type: "expense",
      cents: 99900,
      category: c.insumos,
      supplier: c.supA,
      payment: c.pix,
    });
    await seedEntry({
      ...C,
      type: "expense",
      cents: 88800,
      category: c.insumos,
      supplier: c.supA,
      payment: c.pix,
      deleted: true,
    });
    await seedEntry({
      ...C,
      on: "2026-10-31",
      type: "expense",
      cents: 77700,
      category: c.insumos,
      supplier: c.supA,
      payment: c.pix,
    });

    // Setembro: preço de insumo. Arroz em kg: 25 kg por 15000 e 5 kg por 4000.
    const S = { ...C, type: "expense" as const, category: c.insumos };
    await seedEntry({
      ...S,
      on: "2026-09-05",
      cents: 15000,
      description: "Arroz agulhinha",
      quantity: "25",
      quantityUnit: "kg",
      supplier: c.supA,
    });
    await seedEntry({
      ...S,
      on: "2026-09-20",
      cents: 4000,
      description: "ARROZ parboilizado",
      quantity: "5",
      quantityUnit: "kg",
      supplier: c.supC,
    });
    await seedEntry({
      ...S,
      on: "2026-09-21",
      cents: 3000,
      description: "Arrozinho doce",
      quantity: "1",
      quantityUnit: "kg",
    });
    await seedEntry({
      ...S,
      on: "2026-09-22",
      cents: 2000,
      description: "Arroz 5 pacotes",
      quantity: "5",
      quantityUnit: "un",
    });
    await seedEntry({ ...S, on: "2026-09-23", cents: 1000, description: "arroz" });
    await seedEntry({
      ...S,
      on: "2026-09-24",
      cents: 9999,
      description: "Arroz dos funcionários",
      quantity: "1",
      quantityUnit: "kg",
      category: c.salarios,
    });
    await seedEntry({
      ...S,
      on: "2026-09-25",
      cents: 7777,
      description: "Arroz agulhinha",
      quantity: "1",
      quantityUnit: "kg",
      deleted: true,
    });
    await seedEntry({
      ...S,
      on: "2026-09-26",
      cents: 6666,
      description: "Arroz agulhinha",
      quantity: "1",
      quantityUnit: "kg",
      unit: c.otherUnit,
    });
    // Feijão: empate entre "saco" e "kg"; vale "kg", a menor em ordem alfabética.
    await seedEntry({
      ...S,
      on: "2026-09-10",
      cents: 900,
      description: "Feijão carioca",
      quantity: "1",
      quantityUnit: "saco",
    });
    await seedEntry({
      ...S,
      on: "2026-09-11",
      cents: 1000,
      description: "Feijão preto",
      quantity: "2",
      quantityUnit: "kg",
    });

    // Empresa D: os mesmos tipos de dado.
    const D = { tenant: d.tenant, unit: d.unit, user: d.user };
    await seedEntry({
      ...D,
      on: "2026-11-10",
      type: "expense",
      cents: 55500,
      category: d.insumos,
      supplier: d.sup,
      payment: d.pix,
    });
    await seedEntry({
      ...D,
      on: "2026-11-10",
      type: "revenue",
      cents: 44400,
      channel: d.salao,
      payment: d.pix,
    });
    await seedEntry({
      ...D,
      on: "2026-09-05",
      type: "expense",
      cents: 3300,
      category: d.insumos,
      description: "Arroz agulhinha",
      quantity: "1",
      quantityUnit: "kg",
    });

    // A categoria passa para D depois de gravado o lançamento: o RLS a esconde na junção.
    await db.admin.query("update categories set tenant_id = $2 where id = $1", [
      c.hidden,
      d.tenant,
    ]);
  }, 120_000);

  it("breakdown por categoria soma a subcategoria na mãe e bate com SQL independente", async () => {
    const store = createWhatsappQueryStore(appDb);
    const rows = await store.breakdown(c.tenant, {
      ...scopeC(false),
      dimension: "category",
      type: "expense",
    });
    const expected = {
      [c.folha]: 35000,
      [c.insumos]: 30000,
      [c.hidden]: 8000,
      null: 7000,
      [c.systemRoot]: 6000,
    };
    expect(asMap(rows)).toEqual(expected);
    expect(asMap(rows)).toEqual(await independentBreakdown("category", "expense", false));
    // Do maior para o menor.
    expect(rows.map((r) => r.amountCents)).toEqual([35000, 30000, 8000, 7000, 6000]);

    const revenue = await store.breakdown(c.tenant, {
      ...scopeC(false),
      dimension: "category",
      type: "revenue",
    });
    expect(asMap(revenue)).toEqual({ [c.vendas]: 150000, null: 25000 });
    expect(asMap(revenue)).toEqual(await independentBreakdown("category", "revenue", false));
  });

  it("breakdown sem sensível tira a subcategoria da folha", async () => {
    const store = createWhatsappQueryStore(appDb);
    const rows = await store.breakdown(c.tenant, {
      ...scopeC(true),
      dimension: "category",
      type: "expense",
    });
    const expected = { [c.insumos]: 30000, null: 7000, [c.systemRoot]: 6000 };
    expect(asMap(rows)).toEqual(expected);
    expect(asMap(rows)).toEqual(await independentBreakdown("category", "expense", true));
  });

  it("excludeSensitive trata categoria ausente como sensível", async () => {
    const store = createWhatsappQueryStore(appDb);
    const input = { dimension: "supplier" as const, type: "expense" as const };
    // E7 (supA, categoria que a junção não traz) só entra para quem vê folha.
    const all = asMap(await store.breakdown(c.tenant, { ...scopeC(false), ...input }));
    const restricted = asMap(await store.breakdown(c.tenant, { ...scopeC(true), ...input }));
    expect(all[c.supA]).toBe(10000 + 40000 + 8000);
    expect(restricted[c.supA]).toBe(10000 + 40000);
    expect(await store.itemTotal(c.tenant, { ...scopeC(true), ...input, itemId: c.supA })).toBe(
      50000,
    );
  });

  it("forma de pagamento separa receita e despesa", async () => {
    const store = createWhatsappQueryStore(appDb);
    const expense = await store.breakdown(c.tenant, {
      ...scopeC(false),
      dimension: "payment_method",
      type: "expense",
    });
    const revenue = await store.breakdown(c.tenant, {
      ...scopeC(false),
      dimension: "payment_method",
      type: "revenue",
    });
    expect(asMap(expense)).toEqual({ [c.pix]: 59000, [c.card]: 60000, null: 7000 });
    expect(asMap(revenue)).toEqual({ [c.pix]: 100000, [c.card]: 50000, null: 25000 });
    expect(asMap(expense)).toEqual(await independentBreakdown("payment_method", "expense", false));
    expect(asMap(revenue)).toEqual(await independentBreakdown("payment_method", "revenue", false));

    const channels = await store.breakdown(c.tenant, {
      ...scopeC(false),
      dimension: "sales_channel",
      type: "expense",
    });
    // Canal é só receita, qualquer que seja o tipo pedido.
    expect(asMap(channels)).toEqual({ [c.salao]: 125000, [c.delivery]: 50000 });
    expect(asMap(channels)).toEqual(await independentBreakdown("sales_channel", "revenue", false));
    expect(
      await store.itemTotal(c.tenant, {
        ...scopeC(false),
        dimension: "payment_method",
        type: "revenue",
        itemId: c.pix,
      }),
    ).toBe(100000);
  });

  it("itemTotal da categoria-mãe inclui as filhas", async () => {
    const store = createWhatsappQueryStore(appDb);
    const total = (itemId: string, excludeSensitive: boolean) =>
      store.itemTotal(c.tenant, {
        ...scopeC(excludeSensitive),
        dimension: "category",
        type: "expense",
        itemId,
      });
    expect(await total(c.insumos, false)).toBe(30000);
    expect(await total(c.carnes, false)).toBe(20000);
    expect(await total(c.systemRoot, false)).toBe(6000);
    expect(await total(c.folha, false)).toBe(35000);
    expect(await total(c.folha, true)).toBe(0);
    // Investimento citado soma o que tem (RF20.Obs7); só o ranking deixa o investimento fora.
    expect(await total(c.equipamentos, false)).toBe(40000);
    expect(await total(c.equipamentos, true)).toBe(40000);

    // Reconciliação: SQL independente pela conexão admin, com tenant_id explícito.
    const independent = async (itemId: string) => {
      const r = await db.admin.query<{ v: string }>(
        `select coalesce(sum(e.amount_cents), 0)::text v
           from entries e join categories cat on cat.id = e.category_id
          where e.tenant_id = $1 and e.unit_id = $2 and e.deleted_at is null
            and e.occurred_on between $3 and $4 and e.type = 'expense'
            and (cat.id = $5 or cat.parent_id = $5)`,
        [c.tenant, c.unit, NOVEMBER.from, NOVEMBER.to, itemId],
      );
      return Number(r.rows[0]?.v);
    };
    for (const id of [c.insumos, c.carnes, c.systemRoot, c.folha, c.equipamentos]) {
      expect(await total(id, false)).toBe(await independent(id));
    }
    // O ranking por categoria continua sem o investimento.
    const ranking = await store.breakdown(c.tenant, {
      ...scopeC(false),
      dimension: "category",
      type: "expense",
    });
    expect(ranking.some((r) => r.key === c.equipamentos)).toBe(false);
  });

  it("monthly com excludeSensitive tira a folha e sem a opção mantém", async () => {
    const store = createWhatsappQueryStore(appDb);
    const window = { from: "2026-10-01", to: "2026-11-30" };
    const all = [
      { month: "2026-10", grossRevenueCents: 0, expenseCents: 77700 },
      { month: "2026-11", grossRevenueCents: 175000, expenseCents: 86000 },
    ];
    expect(await store.monthly(c.tenant, scopeC(false, window))).toEqual(all);
    expect(await store.monthly(c.tenant, scopeC(true, window))).toEqual([
      { month: "2026-10", grossRevenueCents: 0, expenseCents: 77700 },
      // Sem Salários (30000), Folha (5000) e a categoria que a junção não traz (8000).
      { month: "2026-11", grossRevenueCents: 175000, expenseCents: 43000 },
    ]);
    // O dashboard chama sem a opção e não muda.
    const dashboard = await withTenant(appDb, c.tenant, (tx) =>
      reportReader.monthlySums(tx, { unitIds: [c.unit], canSeePayroll: false }, window),
    );
    expect(dashboard).toEqual(all);
  });

  it("itemPrices casa palavras inteiras sem acento", async () => {
    const store = createWhatsappQueryStore(appDb);
    const prices = (words: string[], period = NOVEMBER) =>
      store.itemPrices(c.tenant, { ...scopeC(false, period), words, limit: 8 });

    for (const words of [["file", "mignon"], ["mignon", "file"], ["file"]]) {
      const got = await prices(words);
      expect(got.matchedCount).toBe(1);
      expect(got.purchases).toEqual([
        {
          occurredOn: "2026-11-10",
          supplierName: "Boi Gordo",
          unitPriceCents: 8000,
          quantity: "2.500",
        },
      ]);
    }
    expect((await prices(["file", "picanha"])).matchedCount).toBe(0);
    expect((await prices(["fil"])).matchedCount).toBe(0);

    // "arroz" não casa "Arrozinho" (3000/kg ficaria como mínimo).
    const rice = await prices(["arroz"], SEPTEMBER);
    expect(rice.minCents).toBe(600);
    expect(rice.purchases.map((p) => p.unitPriceCents)).not.toContain(3000);

    // Sem palavra, ou com palavra fora de [a-z0-9]: falha fechado, nada casa.
    for (const words of [[], ["%"], ["arroz", ".*"]]) {
      expect(await prices(words, SEPTEMBER)).toEqual({
        quantityUnit: null,
        purchases: [],
        minCents: 0,
        maxCents: 0,
        avgCents: 0,
        matchedCount: 0,
        otherUnitCount: 0,
        withoutQuantityCount: 0,
      });
    }
  });

  it("itemPrices calcula preço unitário com quantidade decimal e média ponderada", async () => {
    const store = createWhatsappQueryStore(appDb);
    const got = await store.itemPrices(c.tenant, {
      ...scopeC(true, SEPTEMBER),
      words: ["arroz"],
      limit: 8,
    });
    expect(got).toEqual({
      quantityUnit: "kg",
      purchases: [
        {
          occurredOn: "2026-09-20",
          supplierName: "Cerealista",
          unitPriceCents: 800,
          quantity: "5.000",
        },
        {
          occurredOn: "2026-09-05",
          supplierName: "Atacadão",
          unitPriceCents: 600,
          quantity: "25.000",
        },
      ],
      minCents: 600,
      maxCents: 800,
      // (15000 + 4000) / (25 + 5) = 633,33 → 633
      avgCents: 633,
      matchedCount: 2,
      otherUnitCount: 1,
      withoutQuantityCount: 1,
    });
    // Reconciliação: média ponderada por SQL independente.
    const r = await db.admin.query<{ v: string }>(
      `select round(sum(amount_cents)::numeric / sum(quantity))::text v from entries
        where tenant_id = $1 and unit_id = $2 and deleted_at is null and type = 'expense'
          and occurred_on between '2026-09-01' and '2026-09-30' and quantity_unit = 'kg'
          and category_id = $3 and description ilike 'arroz %'`,
      [c.tenant, c.unit, c.insumos],
    );
    expect(Number(r.rows[0]?.v)).toBe(633);

    // O limite corta a lista, não as contas.
    const one = await store.itemPrices(c.tenant, {
      ...scopeC(true, SEPTEMBER),
      words: ["arroz"],
      limit: 1,
    });
    expect(one.purchases).toHaveLength(1);
    expect(one.purchases[0]?.occurredOn).toBe("2026-09-20");
    expect(one.avgCents).toBe(633);
    expect(one.matchedCount).toBe(2);

    // Quem vê folha conta também a compra de categoria sensível (9999 por 1 kg).
    const owner = await store.itemPrices(c.tenant, {
      ...scopeC(false, SEPTEMBER),
      words: ["arroz"],
      limit: 8,
    });
    expect(owner.matchedCount).toBe(3);
    expect(owner.maxCents).toBe(9999);
  });

  it("itemPrices conta sem quantidade e outra unidade à parte", async () => {
    const store = createWhatsappQueryStore(appDb);
    const rice = await store.itemPrices(c.tenant, {
      ...scopeC(true, SEPTEMBER),
      words: ["arroz"],
      limit: 8,
    });
    expect(rice.otherUnitCount).toBe(1);
    expect(rice.withoutQuantityCount).toBe(1);

    // Empate entre "kg" e "saco": vale a menor em ordem alfabética.
    const beans = await store.itemPrices(c.tenant, {
      ...scopeC(true, SEPTEMBER),
      words: ["feijao"],
      limit: 8,
    });
    expect(beans.quantityUnit).toBe("kg");
    expect(beans.matchedCount).toBe(1);
    expect(beans.avgCents).toBe(500);
    expect(beans.otherUnitCount).toBe(1);
    expect(beans.withoutQuantityCount).toBe(0);
  });

  it("outra empresa não aparece em nenhuma leitura", async () => {
    const store = createWhatsappQueryStore(appDb);
    const dimensions: QueryDimension[] = [
      "category",
      "supplier",
      "payment_method",
      "sales_channel",
    ];
    // Unidade de D pedida pela empresa C: o RLS não devolve nada.
    const crossed = { unitIds: [d.unit], period: NOVEMBER, excludeSensitive: false };
    for (const dimension of dimensions) {
      for (const type of ["revenue", "expense"] as const) {
        expect(await store.breakdown(c.tenant, { ...crossed, dimension, type })).toEqual([]);
      }
    }
    expect(
      await store.itemTotal(c.tenant, {
        ...crossed,
        dimension: "category",
        type: "expense",
        itemId: d.insumos,
      }),
    ).toBe(0);
    expect(
      await store.monthly(c.tenant, {
        ...crossed,
        period: { from: "2026-09-01", to: "2026-11-30" },
      }),
    ).toEqual([]);
    expect(
      (
        await store.itemPrices(c.tenant, {
          ...crossed,
          period: SEPTEMBER,
          words: ["arroz"],
          limit: 8,
        })
      ).matchedCount,
    ).toBe(0);

    // Nas leituras de C, nenhuma chave nem valor de D.
    const dIds = [d.insumos, d.sup, d.pix, d.salao];
    for (const dimension of dimensions) {
      const rows = await store.breakdown(c.tenant, {
        ...scopeC(false),
        dimension,
        type: "expense",
      });
      expect(rows.some((r) => r.key !== null && dIds.includes(r.key))).toBe(false);
    }
    const rice = await store.itemPrices(c.tenant, {
      ...scopeC(false, SEPTEMBER),
      words: ["arroz"],
      limit: 8,
    });
    expect(rice.purchases.map((p) => p.unitPriceCents)).not.toContain(3300);

    // D enxerga o que é dele.
    const own = await store.breakdown(d.tenant, {
      unitIds: [d.unit],
      period: NOVEMBER,
      excludeSensitive: false,
      dimension: "supplier",
      type: "expense",
    });
    expect(asMap(own)).toEqual({ [d.sup]: 55500 });
  });

  // Por último: a mesclagem reaponta os lançamentos e mudaria as contas dos outros testes.
  it("fornecedor mesclado soma no destino", async () => {
    const store = createWhatsappQueryStore(appDb);
    const input = { ...scopeC(false), dimension: "supplier" as const, type: "expense" as const };
    expect(asMap(await store.breakdown(c.tenant, input))).toEqual({
      [c.supA]: 58000,
      [c.supB]: 26000,
      null: 42000,
    });

    const merged = await createSuppliersSettingsRepo(appDb).merge(
      c.tenant,
      c.user,
      c.supB,
      c.supA,
      { unitIds: "all", includeSensitive: true, revealCpf: true },
      { now: new Date(), period: NOVEMBER },
    );
    expect(merged?.ok).toBe(true);

    const after = asMap(await store.breakdown(c.tenant, input));
    expect(after).toEqual({ [c.supA]: 84000, null: 42000 });
    expect(after).toEqual(await independentBreakdown("supplier", "expense", false));
    expect(await store.itemTotal(c.tenant, { ...input, itemId: c.supA })).toBe(84000);
    expect(await store.itemTotal(c.tenant, { ...input, itemId: c.supB })).toBe(0);
  });
});
