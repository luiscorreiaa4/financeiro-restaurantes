import { randomUUID } from "node:crypto";
import type { ExportFileStore, JobQueue } from "@app/core";
import { createDatabase, type Database, deliveriesSettled, uuidv7, withTenant } from "@app/db";
import { startTestDatabase, type TestDatabase } from "@app/db/testing";
import { strFromU8, unzipSync } from "fflate";
import { PgBoss } from "pg-boss";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createInMemoryExportStore } from "../src/infra/exports/local-export-store";
import { createFakeBillingGateway } from "../src/infra/fake-billing-gateway";
import { createLogger } from "../src/infra/logger";
import { createPgBossQueue } from "../src/infra/pg-boss-queue";
import { startSubscriptionWorker } from "../src/infra/subscription-worker";
import type { BillingNotice } from "../src/modules/subscription/billing-gateway";
import { createFullExport, createProcessAccount } from "../src/modules/subscription/full-export";
import { SUBSCRIPTION_EXPORT_QUEUE } from "../src/modules/subscription/queues";
import { seedTrial } from "./support/auth-harness";

const DAY = 86_400_000;
/** Pedido às 23h30 de 01/01 em São Paulo: D0 é o dia civil, não os 84 × 24 h do instante. */
const CANCELED_AT = "2026-01-02T02:30:00Z";
/** 00:00 de 26/03 em São Paulo, início de D84. */
const D84 = "2026-03-26T03:00:00Z";
const LAST = { retryCount: 5, retryLimit: 5 };

let db: TestDatabase;
let appDb: Database;
beforeAll(async () => {
  db = await startTestDatabase();
  appDb = createDatabase(db.app);
});
afterAll(async () => {
  await db?.stop();
});
const q = async (sql: string, ...args: unknown[]) => (await db.admin.query(sql, args)).rows;

let instant = D84;
const clock = { now: () => new Date(instant) };
const at = (iso: string) => {
  instant = iso;
};
const later = (ms: number) => at(new Date(clock.now().getTime() + ms).toISOString());
beforeEach(() => at("2026-01-31T15:00:00Z"));

interface Company {
  tenantId: string;
  userId: string;
  unitId: string;
}

async function person(name = "Dono") {
  const id = uuidv7();
  await q("insert into users(id,name) values ($1,$2)", id, name);
  return id;
}
async function join(tenantId: string, userId: string, role = "owner") {
  await q(
    "insert into memberships(id,tenant_id,user_id,role,all_units) values ($1,$2,$3,$4,true)",
    uuidv7(),
    tenantId,
    userId,
    role,
  );
}
async function addUnit(tenantId: string, name: string, status = "active") {
  const id = uuidv7();
  await q(
    "insert into units(id,tenant_id,name,status) values ($1,$2,$3,$4)",
    id,
    tenantId,
    name,
    status,
  );
  return id;
}
async function company(name = "Orion", owner?: string): Promise<Company> {
  const tenantId = uuidv7();
  await q("insert into tenants(id,name) values ($1,$2)", tenantId, name);
  await seedTrial(db, tenantId, new Date("2026-01-01T12:00:00Z"));
  const userId = owner ?? (await person());
  await join(tenantId, userId);
  return { tenantId, userId, unitId: await addUnit(tenantId, "Matriz") };
}
/** A situação como a B2 a deixa: geração nova na assinatura e `tenants.status`. */
async function cancel(c: Company, canceledAt = CANCELED_AT) {
  const generation = uuidv7();
  await q(
    `update subscriptions set cancellation_id=$2,canceled_at=$3,canceled_by=$4,cancellation_reason='price'
      where tenant_id=$1`,
    c.tenantId,
    generation,
    canceledAt,
    c.userId,
  );
  await q("update tenants set status='canceled' where id=$1", c.tenantId);
  return generation;
}
async function reverse(c: Company) {
  await q(
    `update subscriptions set cancellation_id=null,canceled_at=null,canceled_by=null,cancellation_reason=null
      where tenant_id=$1`,
    c.tenantId,
  );
  await q("update tenants set status='active' where id=$1", c.tenantId);
}

const snapshotOf = (row: Record<string, unknown>) => ({
  unitId: row.unit_id,
  type: row.type,
  occurredOn: row.day,
  paidOn: row.day,
  description: row.description,
  amountCents: Number(row.amount_cents),
  feeCents: 0,
  netCents: Number(row.amount_cents),
  categoryId: null,
  flags: row.flags,
  deletedAt: row.deleted_at,
  deleteReason: row.delete_reason,
});
const readEntry = async (id: string) => {
  const [row] = await q("select *,occurred_on::text as day from entries where id=$1", id);
  if (!row) throw new Error("lançamento ausente");
  return snapshotOf(row);
};
async function entry(
  c: Company,
  description: string,
  options: { on?: string; unitId?: string; createdAt?: string; cents?: number } = {},
) {
  const id = uuidv7();
  const on = options.on ?? "2025-12-10";
  await q(
    `insert into entries(id,tenant_id,unit_id,type,occurred_on,paid_on,description,amount_cents,net_cents,created_by,created_at)
     values ($1,$2,$3,'expense',$4,$4,$5,$6,$6,$7,$8)`,
    id,
    c.tenantId,
    options.unitId ?? c.unitId,
    on,
    description,
    options.cents ?? 1000,
    c.userId,
    options.createdAt ?? "2025-12-11T12:00:00Z",
  );
  await version(c, id, 1, "create", null, await readEntry(id));
  return id;
}
async function version(
  c: Company,
  id: string,
  number: number,
  action: string,
  before: unknown,
  after: unknown,
) {
  await q(
    `insert into entry_versions(id,tenant_id,entry_id,version,action,before,after,changed_by,channel)
     values ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8,'web')`,
    uuidv7(),
    c.tenantId,
    id,
    number,
    action,
    before === null ? null : JSON.stringify(before),
    JSON.stringify(after),
    c.userId,
  );
}
/** Edita como o produto: altera a linha, sobe a versão e guarda antes e depois. */
async function change(c: Company, id: string, set: string, action = "update") {
  const before = await readEntry(id);
  const [row] = await q(
    `update entries set ${set}, version=version+1 where id=$1 returning version`,
    id,
  );
  await version(c, id, row?.version, action, before, await readEntry(id));
}

/** Fila com o relógio do teste, atraso e a exclusividade da política `exclusive` do pg-boss. */
function clockQueue() {
  type Job = { payload: Readonly<Record<string, unknown>>; key?: string | undefined; due: number };
  const jobs: Job[] = [];
  const queue: JobQueue = {
    async enqueue(name, payload, options) {
      if (name !== SUBSCRIPTION_EXPORT_QUEUE) throw new Error("fila inesperada");
      const key = options?.singletonKey;
      if (key !== undefined && jobs.some((job) => job.key === key)) return { jobId: null };
      const due = clock.now().getTime() + (options?.startAfterSeconds ?? 0) * 1000;
      jobs.push({ payload, key, due });
      return { jobId: randomUUID() };
    },
  };
  return { queue, jobs };
}

function setup(overrides: Partial<Parameters<typeof createFullExport>[0]> = {}) {
  const { queue, jobs } = clockQueue();
  const store = createInMemoryExportStore();
  const notices: BillingNotice[] = [];
  const logs: string[] = [];
  const service = createFullExport({
    appDb,
    store,
    queue,
    clock,
    logger: createLogger("info", { write: (line) => logs.push(line) }),
    notify: async (notice) => {
      notices.push(notice);
    },
    ...overrides,
  });
  /** Roda os jobs vencidos até esvaziar, como o worker. */
  async function drain() {
    for (;;) {
      const index = jobs.findIndex((job) => job.due <= clock.now().getTime());
      const [job] = index < 0 ? [] : jobs.splice(index, 1);
      if (!job) return;
      await service.processPackage(job.payload, { retryCount: 0, retryLimit: 5 });
    }
  }
  /** Varredura da meia-noite seguida do trabalho enfileirado. */
  async function sweep(tenantId: string) {
    await service.scheduleDeliveries(tenantId);
    await drain();
  }
  return { ...service, jobs, store, notices, logs, drain, sweep };
}

const packages = (tenantId: string) =>
  q(
    `select id,user_id,generation,client_request_id,status,error_code,notified_at,delivery_until
       from subscription_packages where tenant_id=$1 order by created_at,id`,
    tenantId,
  );
const parts = (packageId: string) =>
  q(
    "select id,position,row_count,file_key,expires_at from subscription_parts where package_id=$1 order by position",
    packageId,
  );
const settled = (c: Company, generation: string) =>
  withTenant(appDb, c.tenantId, (tx) => deliveriesSettled(tx, c.tenantId, generation, clock.now()));

const lines = (csv: string) =>
  csv
    .replace(/^﻿/, "")
    .split("\r\n")
    .filter(Boolean)
    .map((line) => line.split(";"));
/** O conteúdo do pacote, parte a parte, relido do ZIP. */
async function open(store: ExportFileStore, packageId: string) {
  const result = [];
  for (const part of await parts(packageId)) {
    const bytes = part.file_key === null ? null : await store.get(part.file_key);
    if (!bytes) throw new Error("parte sem arquivo");
    const files = unzipSync(bytes);
    expect(Object.keys(files).sort()).toEqual(["historico.csv", "lancamentos.csv"]);
    const [entryHeader = [], ...entries] = lines(strFromU8(files["lancamentos.csv"] as Uint8Array));
    const [historyHeader = [], ...history] = lines(strFromU8(files["historico.csv"] as Uint8Array));
    const column = (label: string) => entryHeader.indexOf(label);
    result.push({
      entryHeader,
      historyHeader,
      rowCount: part.row_count as number,
      days: entries.map((cells) => cells[column("Data de competência")]),
      descriptions: entries.map((cells) => cells[column("Descrição")]),
      amounts: entries.map((cells) => cells[column("Valor bruto")]),
      units: entries.map((cells) => cells[column("Unidade")]),
      status: entries.map((cells) => cells[column("Situação")]),
      versions: [...new Set(history.map((cells) => `${cells[0]}:${cells[1]}`))],
      history,
    });
  }
  return result;
}
const versionsInSql = async (tenantId: string) =>
  (
    await q(
      "select entry_id||':'||version as v from entry_versions where tenant_id=$1 order by 1",
      tenantId,
    )
  ).map((row) => row.v as string);

describe("pedido do dono (RF37.CA03)", () => {
  it("dia 30: unidade inativa, lixeira e todas as versões, iguais ao SQL independente", async () => {
    const c = await company();
    const closedUnit = await addUnit(c.tenantId, "Quiosque", "inactive");
    const kept = await entry(c, "Arroz", { cents: 1234 });
    await change(c, kept, "description='Arroz integral'");
    await entry(c, "Gelo", { unitId: closedUnit, on: "2025-11-02" });
    const trashed = await entry(c, "Duplicado", { on: "2025-12-12" });
    await change(c, trashed, "deleted_at=now()", "delete"); // sem motivo: nenhum campo muda
    const restored = await entry(c, "Recuperado", { on: "2025-12-13" });
    await change(c, restored, "deleted_at=now()", "delete");
    await change(c, restored, "deleted_at=null", "restore");
    await cancel(c);

    const s = setup();
    const ref = await s.requestFullExport(c, randomUUID());
    expect(ref.status).toBe("queued");
    await s.drain();

    expect(await packages(c.tenantId)).toMatchObject([
      { id: ref.id, user_id: c.userId, status: "ready", error_code: null, generation: null },
    ]);
    const [part, ...others] = await open(s.store, ref.id);
    expect(others).toEqual([]);
    const expected = await q(
      `select e.description,u.name as unit,to_char(e.occurred_on,'DD/MM/YYYY') as day,
              case when e.deleted_at is null then 'Ativo' else 'Excluído' end as status
         from entries e join units u on u.id=e.unit_id where e.tenant_id=$1
        order by e.occurred_on,e.created_at,e.id`,
      c.tenantId,
    );
    expect(part?.rowCount).toBe(4);
    expect(part?.descriptions).toEqual(expected.map((r) => r.description));
    expect(part?.units).toEqual(expected.map((r) => r.unit));
    expect(part?.days).toEqual(expected.map((r) => r.day));
    expect(part?.status).toEqual(expected.map((r) => r.status));
    expect(part?.amounts).toContain("12,34");
    expect([...(part?.versions ?? [])].sort()).toEqual(await versionsInSql(c.tenantId));
    expect(part?.history.filter((r) => r[0] === restored && r[1] !== "1").map((r) => r[5])).toEqual(
      ["Exclusão", "Restauração"],
    );
  });

  it("dono de empresa sem unidade ativa também leva tudo", async () => {
    const c = await company();
    await entry(c, "Último dia");
    await q("update units set status='inactive' where tenant_id=$1", c.tenantId);
    const s = setup();
    const ref = await s.requestFullExport(c, randomUUID());
    await s.drain();
    expect((await open(s.store, ref.id))[0]?.descriptions).toEqual(["Último dia"]);
  });

  it("conta vazia: uma parte com os dois cabeçalhos", async () => {
    const c = await company();
    const s = setup();
    const ref = await s.requestFullExport(c, randomUUID());
    await s.drain();
    const [part, ...others] = await open(s.store, ref.id);
    expect(others).toEqual([]);
    expect(part).toMatchObject({ rowCount: 0, descriptions: [], history: [] });
    expect(part?.entryHeader).toEqual(expect.arrayContaining(["Descrição", "Excluído em"]));
    expect(part?.historyHeader[0]).toBe("Lançamento");
  });

  it("mais de 24 meses: partes contíguas, sem omissão nem repetição, com empates pelo id", async () => {
    const c = await company();
    for (const [on, name] of [
      ["2025-12-31", "f"],
      ["2021-03-10", "a"],
      ["2023-02-28", "c"],
      ["2023-03-01", "d"],
      ["2021-03-31", "b"],
      ["2025-03-01", "e"],
    ] as const)
      await entry(c, name, { on });
    for (const name of ["x", "y", "z"]) await entry(c, name, { on: "2026-01-05" });
    const s = setup();
    const ref = await s.requestFullExport(c, randomUUID());
    await s.drain();
    const content = await open(s.store, ref.id);
    expect(content.map((p) => p.descriptions.slice(0, 3))).toEqual([
      ["a", "b", "c"],
      ["d"],
      ["e", "f", "x"],
    ]);
    const order = await q(
      "select description from entries where tenant_id=$1 order by occurred_on,created_at,id",
      c.tenantId,
    );
    expect(content.flatMap((p) => p.descriptions)).toEqual(order.map((r) => r.description));
    expect(content.flatMap((p) => p.versions).sort()).toEqual(await versionsInSql(c.tenantId));
  });

  it("100.001 lançamentos no mesmo dia: duas partes que somam todos os IDs", async () => {
    const c = await company();
    await q(
      `insert into entries(id,tenant_id,unit_id,type,occurred_on,paid_on,description,amount_cents,net_cents,created_by,created_at)
       select gen_random_uuid(),$1,$2,'expense','2025-12-10','2025-12-10','L'||n,100,100,$3,'2025-12-11'
         from generate_series(1,100001) n`,
      c.tenantId,
      c.unitId,
      c.userId,
    );
    // Sem estatísticas a checagem da FK varre a tabela a cada linha e a carga leva minutos.
    await q("analyze entries");
    await q(
      `insert into entry_versions(id,tenant_id,entry_id,version,action,after,changed_by,channel)
       select gen_random_uuid(),tenant_id,id,1,'create',jsonb_build_object('description',description,'categoryId',null),$2,'web'
         from entries where tenant_id=$1`,
      c.tenantId,
      c.userId,
    );
    const s = setup();
    const ref = await s.requestFullExport(c, randomUUID());
    await s.drain();
    const content = await open(s.store, ref.id);
    expect(content.map((p) => [p.rowCount, p.descriptions.length])).toEqual([
      [100000, 100000],
      [1, 1],
    ]);
    const all = content.flatMap((p) => p.versions);
    expect(all).toHaveLength(100001);
    // Comparação de conjuntos fora do `toEqual`, que é lento nesse tamanho.
    const expected = new Set(await versionsInSql(c.tenantId));
    expect(all.filter((v) => !expected.delete(v))).toEqual([]);
    expect(expected.size).toBe(0);
    // Sozinho leva cerca de 50 s; junto da suíte inteira da API, mais de 2 minutos.
  }, 300_000);

  it("alteração depois do pedido não entra: valores, datas, lixeira, versões e lançamento novo", async () => {
    const c = await company();
    const edited = await entry(c, "Original", { on: "2025-12-10", cents: 1000 });
    const removed = await entry(c, "Ativo no pedido", { on: "2025-12-11" });
    const back = await entry(c, "Na lixeira", { on: "2025-12-12" });
    await change(c, back, "deleted_at=now()", "delete");
    const frozen = await versionsInSql(c.tenantId);
    const s = setup();
    const ref = await s.requestFullExport(c, randomUUID());

    await change(
      c,
      edited,
      "description='Mexido',amount_cents=9,net_cents=9,occurred_on='2020-01-01',flags='{old_date}'",
    );
    await change(c, edited, "description='Mexido de novo'");
    await change(c, removed, "deleted_at=now()", "delete");
    await change(c, back, "deleted_at=null", "restore");
    await entry(c, "Depois do pedido", { on: "2025-12-01" });
    await s.drain();

    const [part, ...others] = await open(s.store, ref.id);
    expect(others).toEqual([]);
    expect(part).toMatchObject({
      descriptions: ["Original", "Ativo no pedido", "Na lixeira"],
      days: ["10/12/2025", "11/12/2025", "12/12/2025"],
      amounts: ["10,00", "10,00", "10,00"],
      status: ["Ativo", "Ativo", "Excluído"],
    });
    expect([...(part?.versions ?? [])].sort()).toEqual(frozen);
  });

  it("sem o retrato da versão congelada, falha em vez de entregar o valor atual", async () => {
    const c = await company();
    const id = await entry(c, "Original");
    await q("update entries set description='Editado',version=2 where id=$1", id);
    const s = setup();
    const ref = await s.requestFullExport(c, randomUUID());
    await q("update entries set description='Mexido',version=3 where id=$1", id);
    await expect(
      s.processPackage({ tenantId: c.tenantId, packageId: ref.id }, LAST),
    ).rejects.toThrow("sem retrato");
    expect(await packages(c.tenantId)).toMatchObject([
      { status: "failed", error_code: "generation_failed" },
    ]);
    expect(s.store.keys()).toEqual([]);
  });

  it("a remoção só apaga cópia da própria empresa, e só depois do prazo", async () => {
    const a = await company("Orion");
    const b = await company("Cedro");
    const s = setup();
    const ref = await s.requestFullExport(a, randomUUID());
    await s.drain();
    const [part] = await parts(ref.id);
    const job = { packageId: ref.id, fileKey: part?.file_key };
    expect(await s.processPackage({ ...job, tenantId: a.tenantId })).toBe("skipped");
    later(8 * DAY);
    expect(await s.processPackage({ ...job, tenantId: b.tenantId })).toBe("skipped");
    expect(s.store.keys()).toEqual([part?.file_key]);
    expect(await s.processPackage({ ...job, tenantId: a.tenantId })).toBe("done");
    expect(s.store.keys()).toEqual([]);
  });

  it("a empresa B nunca aparece no pacote de A, mesmo com o mesmo dono", async () => {
    const a = await company("Orion");
    const b = await company("Cedro", a.userId);
    await entry(a, "De Orion");
    await entry(b, "De Cedro");
    const s = setup();
    const ref = await s.requestFullExport(a, randomUUID());
    // Um job com o pacote de A e a empresa B não encontra nada.
    expect(await s.processPackage({ tenantId: b.tenantId, packageId: ref.id })).toBe("skipped");
    await s.drain();
    const [part] = await open(s.store, ref.id);
    expect(part?.descriptions).toEqual(["De Orion"]);
    expect([...(part?.versions ?? [])].sort()).toEqual(await versionsInSql(a.tenantId));
    expect(s.store.keys().every((key) => key.startsWith(`exports/${a.tenantId}/`))).toBe(true);
    expect(await packages(b.tenantId)).toEqual([]);
  });

  it("a mesma chave devolve o mesmo pacote, também em paralelo, e reenfileira o que se perdeu", async () => {
    const c = await company();
    const s = setup();
    const key = randomUUID();
    const [one, two] = await Promise.all([
      s.requestFullExport(c, key),
      s.requestFullExport(c, key),
    ]);
    expect(one.id).toBe(two.id);
    expect(s.jobs).toHaveLength(1);
    s.jobs.length = 0; // o processo caiu entre o commit e a fila
    expect((await s.requestFullExport(c, key)).id).toBe(one.id);
    await s.drain();
    expect(await s.requestFullExport(c, key)).toEqual({
      id: one.id,
      status: "ready",
      created: false,
    });
    expect(await packages(c.tenantId)).toHaveLength(1);
    const audit = await q(
      "select action,actor_id from audit_log where tenant_id=$1 and target=$2 order by created_at,id",
      c.tenantId,
      one.id,
    );
    expect(audit).toEqual([
      { action: "export_requested", actor_id: c.userId },
      { action: "export_ready", actor_id: c.userId },
    ]);
  });

  it("recusa quem não é dono ativo e o próprio dono depois de D90", async () => {
    const c = await company();
    const s = setup();
    for (const role of ["manager", "accountant", "staff"]) {
      const userId = await person(role);
      await join(c.tenantId, userId, role);
      await expect(s.requestFullExport({ ...c, userId }, randomUUID())).rejects.toThrow(
        "forbidden",
      );
    }
    const stranger = await company("Cedro");
    await expect(
      s.requestFullExport({ tenantId: c.tenantId, userId: stranger.userId }, randomUUID()),
    ).rejects.toThrow("forbidden");
    await cancel(c);
    at("2026-04-02T02:59:00Z"); // fim de D90
    await expect(s.requestFullExport(c, randomUUID())).resolves.toMatchObject({ status: "queued" });
    at("2026-04-02T03:00:00Z");
    await expect(s.requestFullExport(c, randomUUID())).rejects.toThrow("canceled");
    expect(await packages(c.tenantId)).toHaveLength(1);
  });

  it("perda do papel antes da geração e antes de publicar: pacote recusado, sem arquivo", async () => {
    const demote = (c: Company) =>
      q(
        "update memberships set role='manager' where tenant_id=$1 and user_id=$2",
        c.tenantId,
        c.userId,
      );
    const before = await company();
    const s = setup();
    const first = await s.requestFullExport(before, randomUUID());
    await demote(before);
    await s.drain();

    const during = await company();
    const memory = createInMemoryExportStore();
    const slow = setup({
      store: {
        ...memory,
        put: async (key, bytes) => {
          await memory.put(key, bytes);
          await demote(during);
        },
      },
    });
    const second = await slow.requestFullExport(during, randomUUID());
    await slow.drain();
    for (const [tenantId, id] of [
      [before.tenantId, first.id],
      [during.tenantId, second.id],
    ] as const) {
      expect(await packages(tenantId)).toMatchObject([
        { id, status: "failed", error_code: "forbidden" },
      ]);
      expect(await parts(id)).toMatchObject([{ file_key: null }]);
    }
    expect([...s.store.keys(), ...memory.keys()]).toEqual([]);
  });

  it("os arquivos saem em 7 dias e não são refeitos; a parte fica sem acesso", async () => {
    const c = await company();
    await entry(c, "Arroz");
    const s = setup();
    const ref = await s.requestFullExport(c, randomUUID());
    await s.drain();
    const [part] = await parts(ref.id);
    expect(part?.expires_at).toEqual(new Date(clock.now().getTime() + 7 * DAY));
    later(7 * DAY - 1000);
    await s.sweep(c.tenantId);
    expect(s.store.keys()).toHaveLength(1);
    later(1000);
    await s.sweep(c.tenantId);
    expect(s.store.keys()).toEqual([]);
    expect(await parts(ref.id)).toMatchObject([{ file_key: null, expires_at: part?.expires_at }]);
    later(DAY);
    await s.sweep(c.tenantId);
    expect(s.store.keys()).toEqual([]);
  });

  it("falha repetida: o transitório retoma sem refazer partes, o terminal vira generation_failed", async () => {
    const c = await company();
    await entry(c, "antigo", { on: "2021-01-01" });
    await entry(c, "novo", { on: "2025-01-01" });
    const memory = createInMemoryExportStore();
    let puts = 0;
    const s = setup({
      store: {
        ...memory,
        put: async (key, bytes) => {
          puts += 1;
          if (puts === 2 || puts > 3) throw new Error("conteúdo-privado");
          await memory.put(key, bytes);
        },
      },
    });
    const ref = await s.requestFullExport(c, randomUUID());
    const job = { tenantId: c.tenantId, packageId: ref.id };
    await expect(s.processPackage(job, { retryCount: 0, retryLimit: 5 })).rejects.toThrow();
    expect(await packages(c.tenantId)).toMatchObject([{ status: "generating" }]);
    expect(await s.processPackage(job, { retryCount: 1, retryLimit: 5 })).toBe("done");
    expect(puts).toBe(3);
    expect(await packages(c.tenantId)).toMatchObject([{ status: "ready" }]);

    const other = await s.requestFullExport(c, randomUUID());
    await expect(
      s.processPackage({ tenantId: c.tenantId, packageId: other.id }, LAST),
    ).rejects.toThrow();
    expect((await packages(c.tenantId)).find((p) => p.id === other.id)).toMatchObject({
      status: "failed",
      error_code: "generation_failed",
    });
    expect(s.logs.join("")).not.toMatch(/conteúdo-privado|antigo|novo/);
  });
});

describe("entrega automática (RF37.R6)", () => {
  it("começa na virada civil de D84, uma vez por dono ativo, mesmo com a tarefa repetida", async () => {
    const c = await company();
    await entry(c, "Arroz");
    const partner = await person("Sócio");
    await join(c.tenantId, partner);
    const former = await person("Ex-sócio");
    await join(c.tenantId, former);
    await q(
      "update memberships set status='deactivated',deactivated_at=now() where user_id=$1",
      former,
    );
    const manager = await person("Gerente");
    await join(c.tenantId, manager, "manager");
    const generation = await cancel(c);
    const s = setup();

    at("2026-03-26T02:59:59Z");
    await s.sweep(c.tenantId);
    expect(await packages(c.tenantId)).toEqual([]);

    at(D84);
    await Promise.all([s.scheduleDeliveries(c.tenantId), s.scheduleDeliveries(c.tenantId)]);
    await s.drain();
    await s.sweep(c.tenantId);
    const rows = await packages(c.tenantId);
    expect(rows.map((r) => r.user_id).sort()).toEqual([c.userId, partner].sort());
    for (const row of rows) {
      expect(row).toMatchObject({
        generation,
        client_request_id: null,
        status: "ready",
        notified_at: new Date(D84),
        delivery_until: new Date(new Date(D84).getTime() + 7 * DAY),
      });
      expect((await open(s.store, row.id))[0]?.descriptions).toEqual(["Arroz"]);
    }
    expect(s.notices.map((n) => [n.recipientId, n.tenantId]).sort()).toEqual(
      [c.userId, partner].map((id) => [id, c.tenantId]).sort(),
    );
  });

  it("worker parado em D84 recupera depois, inclusive após D90", async () => {
    const c = await company();
    await cancel(c);
    const s = setup();
    at("2026-04-10T15:00:00Z");
    await s.sweep(c.tenantId);
    expect(await packages(c.tenantId)).toMatchObject([
      { status: "ready", delivery_until: new Date("2026-04-17T15:00:00Z") },
    ]);
  });

  it("conta ativa, ou cancelada sem data confiável, não recebe entrega", async () => {
    const c = await company();
    const s = setup();
    at(D84);
    await s.sweep(c.tenantId);
    await q("update tenants set status='canceled' where id=$1", c.tenantId);
    await s.sweep(c.tenantId);
    expect(await packages(c.tenantId)).toEqual([]);
  });

  it("aviso com falha não conta como entrega; os 7 dias valem a partir do aceite", async () => {
    const c = await company();
    await entry(c, "Arroz");
    const generation = await cancel(c);
    let down = true;
    const sent: BillingNotice[] = [];
    const s = setup({
      notify: async (notice) => {
        sent.push(notice);
        if (down) throw new Error("conteúdo-privado");
      },
    });
    at(D84);
    await s.scheduleDeliveries(c.tenantId);
    const [job] = s.jobs.splice(0);
    await expect(s.processPackage(job?.payload, LAST)).rejects.toThrow();
    expect(await packages(c.tenantId)).toMatchObject([
      { status: "ready", notified_at: null, delivery_until: null },
    ]);
    expect(s.logs.join("")).not.toContain("conteúdo-privado");
    const [stale] = await parts((await packages(c.tenantId))[0]?.id);

    // Nove dias depois as partes venceram: são refeitas antes do novo aviso.
    down = false;
    later(9 * DAY);
    expect(await settled(c, generation)).toBe(false);
    await s.sweep(c.tenantId);
    const [delivered] = await packages(c.tenantId);
    expect(delivered).toMatchObject({
      status: "ready",
      notified_at: clock.now(),
      delivery_until: new Date(clock.now().getTime() + 7 * DAY),
    });
    const [fresh] = await parts(delivered?.id);
    expect(fresh?.id).toBe(stale?.id);
    expect(fresh?.file_key).not.toBe(stale?.file_key);
    expect(fresh?.expires_at).toEqual(new Date(clock.now().getTime() + 7 * DAY));
    expect(s.store.keys()).toEqual([fresh?.file_key]);
    // O mesmo aviso, com a mesma identidade para o adaptador.
    expect(new Set(sent.map((n) => n.id)).size).toBe(1);
  });

  it("queda depois do aceite repete a mesma identidade e o adaptador não duplica", async () => {
    const c = await company();
    await cancel(c);
    const gateway = createFakeBillingGateway({ appDb, nodeEnv: "test", clock });
    let crash = true;
    const s = setup({
      notify: async (notice) => {
        await gateway.notify(notice);
        if (crash) throw new Error("queda");
      },
    });
    at(D84);
    await s.scheduleDeliveries(c.tenantId);
    await expect(s.drain()).rejects.toThrow();
    crash = false;
    later(DAY);
    await s.sweep(c.tenantId);
    expect(
      await q(
        "select 1 from subscription_effects where tenant_id=$1 and action='sim_billing_notice'",
        c.tenantId,
      ),
    ).toHaveLength(1);
    expect(await packages(c.tenantId)).toMatchObject([{ notified_at: clock.now() }]);
  });

  it("arquivo sumido antes do aviso é refeito antes de concluir", async () => {
    const c = await company();
    await entry(c, "Arroz");
    await cancel(c);
    let down = true;
    const s = setup({
      notify: async () => {
        if (down) throw new Error("fora");
      },
    });
    at(D84);
    await s.scheduleDeliveries(c.tenantId);
    await expect(s.drain()).rejects.toThrow();
    for (const key of s.store.keys()) await s.store.delete(key);
    down = false;
    await s.sweep(c.tenantId);
    const [row] = await packages(c.tenantId);
    expect(row).toMatchObject({ notified_at: clock.now() });
    expect((await open(s.store, row?.id))[0]?.descriptions).toEqual(["Arroz"]);
  });

  it("cobre os 7 dias inteiros: renova a cópia antes de vencer e só então a janela se encerra", async () => {
    const c = await company();
    await entry(c, "Arroz");
    const generation = await cancel(c);
    // O aviso demora uma hora para ser aceito: o arquivo vence antes da janela prometida.
    const s = setup({ notify: async () => later(3_600_000) });
    at(D84);
    await s.sweep(c.tenantId);
    const [row] = await packages(c.tenantId);
    const until = new Date(new Date(D84).getTime() + 3_600_000 + 7 * DAY);
    expect(row?.delivery_until).toEqual(until);
    for (let day = 1; day <= 7; day += 1) {
      at(new Date(new Date(D84).getTime() + day * DAY).toISOString());
      await s.sweep(c.tenantId);
      const [part] = await parts(row?.id);
      expect(part?.expires_at > clock.now(), `dia ${day}`).toBe(true);
      expect(await s.store.get(part?.file_key), `dia ${day}`).not.toBeNull();
      expect(await settled(c, generation)).toBe(false);
    }
    at(new Date(until.getTime() - 1).toISOString());
    expect(await settled(c, generation)).toBe(false);
    at(until.toISOString());
    expect(await settled(c, generation)).toBe(true);
    await s.sweep(c.tenantId);
    expect(s.store.keys()).toEqual([]);
    expect(await settled(c, generation)).toBe(true);
    expect(await packages(c.tenantId)).toMatchObject([{ id: row?.id, delivery_until: until }]);
  });

  it("lacuna na janela exige nova entrega e mais sete dias", async () => {
    const c = await company();
    await entry(c, "Arroz");
    const generation = await cancel(c);
    const s = setup();
    at(D84);
    await s.sweep(c.tenantId);
    for (const key of s.store.keys()) await s.store.delete(key);
    later(3 * DAY);
    await s.sweep(c.tenantId);
    const until = new Date(clock.now().getTime() + 7 * DAY);
    expect(await packages(c.tenantId)).toMatchObject([
      { status: "ready", notified_at: clock.now(), delivery_until: until },
    ]);
    expect(s.notices).toHaveLength(2);
    expect(new Set(s.notices.map((n) => n.id)).size).toBe(2);

    // Worker parado até depois da janela, sem renovar a cópia: também é lacuna.
    const other = await company("Cedro");
    const otherGeneration = await cancel(other);
    at(D84);
    const t = setup({ notify: async () => later(3_600_000) });
    await t.sweep(other.tenantId);
    at("2026-04-20T03:00:00Z");
    expect(await settled(other, otherGeneration)).toBe(false);
    await t.sweep(other.tenantId);
    expect((await packages(other.tenantId))[0]?.notified_at).toEqual(clock.now());
    expect(await settled(other, otherGeneration)).toBe(false);
    // A primeira empresa cumpriu a segunda janela inteira.
    expect(await settled(c, generation)).toBe(true);
  });

  it("perda do papel antes do aviso não avisa; ao voltar a ser dono, a entrega é retomada", async () => {
    const c = await company();
    const generation = await cancel(c);
    const memory = createInMemoryExportStore();
    const role = (value: string) =>
      q("update memberships set role=$2 where user_id=$1", c.userId, value);
    let down = true;
    let accepted = 0;
    let onGet = async () => {};
    const s = setup({
      store: {
        ...memory,
        get: async (key) => {
          await onGet();
          return memory.get(key);
        },
      },
      notify: async () => {
        if (down) throw new Error("fora");
        accepted += 1;
      },
    });
    at(D84);
    await s.scheduleDeliveries(c.tenantId);
    await expect(s.drain()).rejects.toThrow();
    down = false;
    // As partes já existem: a conferência do arquivo é o último passo antes do aviso.
    onGet = async () => {
      await role("manager");
    };
    await s.sweep(c.tenantId);
    expect(accepted).toBe(0);
    const [first] = await packages(c.tenantId);
    expect(first).toMatchObject({ status: "failed", error_code: "forbidden", notified_at: null });
    expect(await settled(c, generation)).toBe(false);

    onGet = async () => {};
    await role("owner");
    later(DAY);
    await s.sweep(c.tenantId);
    expect(accepted).toBe(1);
    expect(await packages(c.tenantId)).toMatchObject([
      { id: first?.id, status: "ready", error_code: null, notified_at: clock.now() },
    ]);
  });

  it("perda do papel enquanto o aviso está em trânsito não conclui a entrega", async () => {
    const c = await company();
    await cancel(c);
    const s = setup({
      notify: async () => {
        await q("update memberships set role='manager' where user_id=$1", c.userId);
      },
    });
    at(D84);
    await s.sweep(c.tenantId);
    expect(await packages(c.tenantId)).toMatchObject([{ notified_at: null, delivery_until: null }]);
  });

  it("falha terminal da geração automática volta na varredura seguinte, sem segundo pacote", async () => {
    const c = await company();
    await cancel(c);
    const s = setup();
    at(D84);
    await s.scheduleDeliveries(c.tenantId);
    const [job] = s.jobs.splice(0);
    expect(await s.failStuckPackage(job?.payload)).toBe("done");
    expect(await packages(c.tenantId)).toMatchObject([
      { status: "failed", error_code: "generation_failed" },
    ]);
    later(DAY);
    await s.sweep(c.tenantId);
    expect(await packages(c.tenantId)).toMatchObject([
      { status: "ready", error_code: null, notified_at: clock.now() },
    ]);
  });

  describe("alerta da falha definitiva, que sempre termina na DLQ", () => {
    const alertsOf = (logs: string[]) =>
      logs
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((log) => log.level === 50)
        .map((log) => [log.code, log.packageId]);

    /** Entrega automática com o armazenamento e o aviso controlados pelo teste. */
    async function delivery() {
      const c = await company();
      await entry(c, "Arroz");
      await cancel(c);
      const memory = createInMemoryExportStore();
      const control = { put: async () => {}, notify: async () => {} };
      const s = setup({
        store: {
          ...memory,
          put: async (key, bytes) => {
            await control.put();
            await memory.put(key, bytes);
          },
        },
        notify: () => control.notify(),
      });
      at(D84);
      await s.scheduleDeliveries(c.tenantId);
      const [job] = s.jobs.splice(0);
      const packageId = job?.payload.packageId;
      return { c, s, control, packageId, payload: job?.payload, alerts: () => alertsOf(s.logs) };
    }
    const broken = async () => {
      throw new Error("conteúdo-privado");
    };

    it("geração: um alerta depois da última tentativa, mesmo que ela já tenha gravado a falha", async () => {
      const d = await delivery();
      d.control.put = broken;
      await expect(
        d.s.processPackage(d.payload, { retryCount: 4, retryLimit: 5 }),
      ).rejects.toThrow();
      await expect(d.s.processPackage(d.payload, LAST)).rejects.toThrow();
      expect(d.alerts()).toEqual([]);
      expect(await d.s.failStuckPackage(d.payload)).toBe("done");
      expect(d.alerts()).toEqual([["delivery_generation_failed", d.packageId]]);
      expect(await packages(d.c.tenantId)).toMatchObject([
        { status: "failed", error_code: "generation_failed" },
      ]);
      expect(d.s.logs.join("")).not.toMatch(/conteúdo-privado|Arroz/);
    });

    it("renovação de entrega aceita: alerta também quando o processo morre sem registrar nada", async () => {
      const d = await delivery();
      // O aceite atrasado deixa a cópia mais curta que a janela, o que exige renovar.
      d.control.notify = async () => later(3_600_000);
      await d.s.processPackage(d.payload);
      const [delivered] = await packages(d.c.tenantId);
      later(DAY);
      expect(await d.s.failStuckPackage(d.payload)).toBe("skipped"); // cópia ainda folgada
      expect(d.alerts()).toEqual([]);
      later(5 * DAY);
      expect(await d.s.failStuckPackage(d.payload)).toBe("done");
      expect(d.alerts()).toEqual([["delivery_generation_failed", d.packageId]]);
      expect(await packages(d.c.tenantId)).toEqual([delivered]);
    });

    it("aviso: código próprio, porque as cópias estão prontas", async () => {
      const d = await delivery();
      d.control.notify = broken;
      await expect(d.s.processPackage(d.payload, LAST)).rejects.toThrow();
      expect(await d.s.failStuckPackage(d.payload)).toBe("done");
      expect(d.alerts()).toEqual([["delivery_notice_failed", d.packageId]]);
      expect(await packages(d.c.tenantId)).toMatchObject([{ status: "ready", notified_at: null }]);
    });

    it("reversão no meio da última tentativa não alerta uma entrega que já não vale", async () => {
      const d = await delivery();
      d.control.put = async () => {
        await reverse(d.c);
        await broken();
      };
      await expect(d.s.processPackage(d.payload, LAST)).rejects.toThrow();
      expect(await d.s.failStuckPackage(d.payload)).toBe("skipped");
      expect(d.alerts()).toEqual([]);
    });

    it("entrega retomada antes da DLQ e pedido do dono não alertam", async () => {
      const d = await delivery();
      await d.s.processPackage(d.payload);
      expect(await d.s.failStuckPackage(d.payload)).toBe("skipped");

      const c = await company("Cedro");
      const own = await d.s.requestFullExport(c, randomUUID());
      const payload = { tenantId: c.tenantId, packageId: own.id };
      expect(await d.s.failStuckPackage(payload)).toBe("done");
      expect(await packages(c.tenantId)).toMatchObject([{ status: "failed" }]);
      expect(d.alerts()).toEqual([]);
    });
  });

  it("reverter, cancelar de novo e rodar os jobs da geração antiga: zero efeito", async () => {
    const c = await company();
    await entry(c, "Arroz");
    const old = await cancel(c);
    let down = true;
    const s = setup({
      notify: async () => {
        if (down) throw new Error("fora");
      },
    });
    at(D84);
    await s.scheduleDeliveries(c.tenantId);
    const [job] = [...s.jobs];
    await expect(s.drain()).rejects.toThrow();
    down = false;
    const state = async () =>
      JSON.stringify([
        await packages(c.tenantId),
        await q("select * from subscription_parts where tenant_id=$1 order by id", c.tenantId),
        await q("select * from subscription_effects where tenant_id=$1 order by id", c.tenantId),
        await q("select * from audit_log where tenant_id=$1 order by id", c.tenantId),
        s.store.keys(),
      ]);

    await reverse(c);
    let before = await state();
    expect(await s.processPackage(job?.payload)).toBe("skipped");
    expect(await s.failStuckPackage(job?.payload)).toBe("skipped");
    await s.sweep(c.tenantId);
    expect(await state()).toBe(before);

    const current = await cancel(c, clock.now().toISOString());
    before = await state();
    expect(await s.processPackage(job?.payload)).toBe("skipped");
    await s.sweep(c.tenantId); // D0 da nova geração
    expect(await state()).toBe(before);
    expect(s.notices).toEqual([]);

    later(84 * DAY);
    await s.sweep(c.tenantId);
    const rows = await packages(c.tenantId);
    expect(rows.find((r) => r.generation === old)).toMatchObject({ notified_at: null });
    expect(rows.find((r) => r.generation === current)).toMatchObject({ notified_at: clock.now() });
    expect(await settled(c, old)).toBe(false);
  });

  it("reversão durante o aviso não conclui a entrega antiga", async () => {
    const c = await company();
    await cancel(c);
    const s = setup({ notify: () => reverse(c) });
    at(D84);
    await s.sweep(c.tenantId);
    expect(await packages(c.tenantId)).toMatchObject([{ notified_at: null, delivery_until: null }]);
  });

  it("a janela só se encerra com todos os donos ativos; sem dono, suspende e alerta", async () => {
    const c = await company();
    const generation = await cancel(c);
    const s = setup();
    at(D84);
    await s.sweep(c.tenantId);
    for (let day = 0; day < 8; day += 1) {
      later(DAY);
      await s.sweep(c.tenantId);
    }
    expect(await settled(c, generation)).toBe(true);
    expect(await settled(c, uuidv7())).toBe(false);

    // Dono novo no fim do processo: também recebe a janela inteira.
    const partner = await person("Sócio");
    await join(c.tenantId, partner);
    expect(await settled(c, generation)).toBe(false);
    await s.sweep(c.tenantId);
    expect((await packages(c.tenantId)).find((p) => p.user_id === partner)).toMatchObject({
      notified_at: clock.now(),
    });

    await q("update memberships set role='manager' where tenant_id=$1", c.tenantId);
    expect(await settled(c, generation)).toBe(false);
    await s.sweep(c.tenantId);
    expect(s.logs.join("")).toContain("delivery_without_owner");
  });

  it("falha da cobrança não atrasa a entrega, segura o encerramento e continua sendo repetida", async () => {
    const calls: string[] = [];
    let down = true;
    const run = createProcessAccount({
      billing: async () => {
        calls.push("billing");
        if (down) throw new Error("billing_dispatch_failed");
      },
      deliveries: async (id) => {
        calls.push(id);
      },
      closure: async (id) => {
        calls.push(`encerrar ${id}`);
      },
    });
    await expect(run("empresa")).rejects.toThrow("billing_dispatch_failed");
    expect(calls).toEqual(["billing", "empresa"]);
    down = false;
    await run("empresa");
    expect(calls.slice(2)).toEqual(["billing", "empresa", "encerrar empresa"]);
  });
});

describe("fila real", () => {
  it("o worker gera o pacote, agenda a remoção e a DLQ encerra o pedido preso", async () => {
    at(new Date().toISOString());
    const c = await company();
    await entry(c, "Arroz");
    const onError = (error: Error) => {
      throw error;
    };
    const queue = await createPgBossQueue(db.urls.admin, onError);
    const store = createInMemoryExportStore();
    const logger = createLogger("silent");
    const service = createFullExport({
      appDb,
      store,
      queue,
      clock,
      logger,
      notify: async () => undefined,
    });
    const stuck = new Set<string>();
    const worker = await startSubscriptionWorker({
      connectionString: db.urls.admin,
      logger,
      onError,
      clock: { now: () => new Date("2020-01-01T00:00:00Z") },
      processAccount: async () => undefined,
      processPackage: async (payload, attempt) => {
        if (stuck.has((payload as { packageId: string }).packageId)) throw new Error("preso");
        return service.processPackage(payload, attempt);
      },
      failStuckPackage: service.failStuckPackage,
      processPurge: async () => undefined,
      failStuckPurge: async () => undefined,
      pollingIntervalSeconds: 0.5,
      exportQueueConfig: {
        retryLimit: 1,
        retryDelay: 0,
        retryBackoff: false,
        expireInSeconds: 30,
        retentionSeconds: 8 * 86400,
      },
    });
    const boss = new PgBoss({ connectionString: db.urls.admin });
    await boss.start();
    try {
      expect(await boss.getQueue(SUBSCRIPTION_EXPORT_QUEUE)).toMatchObject({
        policy: "exclusive",
        deadLetter: "subscription-export-dlq",
        retentionSeconds: 8 * 86400,
      });
      const good = await service.requestFullExport(c, randomUUID());
      const status = async (id: string) =>
        (await q("select status,error_code from subscription_packages where id=$1", id))[0];
      await expect
        .poll(() => status(good.id), { timeout: 20_000 })
        .toEqual({ status: "ready", error_code: null });
      const [removal] = await q(
        `select extract(epoch from (start_after-now()))::int as seconds from pgboss.job
          where name=$1 and state='created' and data->>'packageId'=$2`,
        SUBSCRIPTION_EXPORT_QUEUE,
        good.id,
      );
      expect(removal?.seconds).toBeGreaterThan(7 * 86400 - 120);

      const key = randomUUID();
      // O pacote nasce antes do job: só dá para marcá-lo como preso pela própria fila.
      const bad = uuidv7();
      stuck.add(bad);
      await q(
        `insert into subscription_packages(id,tenant_id,user_id,client_request_id,status,selection)
         values ($1,$2,$3,$4,'queued','{"parts":[]}')`,
        bad,
        c.tenantId,
        c.userId,
        key,
      );
      await boss.send(SUBSCRIPTION_EXPORT_QUEUE, { tenantId: c.tenantId, packageId: bad });
      await expect
        .poll(() => status(bad), { timeout: 20_000 })
        .toEqual({ status: "failed", error_code: "generation_failed" });
    } finally {
      await boss.stop();
      await worker.stop();
      await queue.stop();
    }
  }, 90_000);
});
