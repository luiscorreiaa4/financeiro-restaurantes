import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { type ClientRequest, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ExportFileStore,
  type JobQueue,
  type MediaStore,
  PLAN_CATALOG,
  type TenantFileArea,
} from "@app/core";
import {
  createDatabase,
  createEntryStore,
  createFeeReapplyRepo,
  createImportRepo,
  createInboundProcessingRepo,
  createPanelAccessStore,
  type Database,
  lockAccount,
  subscriptionCommands,
  uuidv7,
  withTenant,
} from "@app/db";
import { PgBoss } from "pg-boss";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSystemClock } from "../src/infra/clock";
import {
  createGatedExportStore,
  createInMemoryExportStore,
  createLocalExportStore,
} from "../src/infra/exports/local-export-store";
import { createFakeBillingGateway } from "../src/infra/fake-billing-gateway";
import { createLogger } from "../src/infra/logger";
import {
  createGatedMediaStore,
  createInMemoryMediaStore,
  createLocalMediaStore,
} from "../src/infra/media/local-media-store";
import { createPgBossQueue } from "../src/infra/pg-boss-queue";
import { startSubscriptionWorker } from "../src/infra/subscription-worker";
import { createDeleteExportFile } from "../src/modules/exports/delete-export-file";
import { createFailStuckExport } from "../src/modules/exports/fail-stuck-export";
import { createGenerateExport } from "../src/modules/exports/generate-export";
import { createRunFeeReapply } from "../src/modules/fee-reapply/run-fee-reapply";
import { createAnalyzeImport } from "../src/modules/imports/analyze-import";
import { createApplyImport } from "../src/modules/imports/apply-import";
import { createFailStuckImport } from "../src/modules/imports/fail-stuck-import";
import type { BillingEvent } from "../src/modules/subscription/billing-gateway";
import { createCloseAccount } from "../src/modules/subscription/close-account";
import { createFullExport, createProcessAccount } from "../src/modules/subscription/full-export";
import { createPurgeFiles } from "../src/modules/subscription/purge-files";
import {
  SUBSCRIPTION_EXPORT_QUEUE,
  SUBSCRIPTION_PURGE_QUEUE,
} from "../src/modules/subscription/queues";
import { createBillingService } from "../src/modules/subscription/reconcile";
import { type AuthHarness, startAuthHarness } from "./support/auth-harness";

const DAY = 86_400_000;
const PASSWORD = "senhaForte1";
const CANCELED_AT = "2026-01-02T02:30:00Z";
const D84 = "2026-03-26T03:00:00Z";
/** Início de D91: a janela de quem recebeu à meia-noite de D84 acabou de terminar. */
const D91 = "2026-04-02T03:00:00Z";
const BYTES = new Uint8Array([1, 2, 3]);

let h: AuthHarness;
let adminDb: Database;
let appDb: Database;
const folders: string[] = [];
beforeAll(async () => {
  h = await startAuthHarness();
  adminDb = createDatabase(h.db.admin);
  appDb = createDatabase(h.appPool);
});
beforeEach(() => h.reset());
afterEach(async () => {
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true });
});
afterAll(async () => {
  await h?.stop();
});
const q = async (sql: string, ...args: unknown[]) => (await h.db.admin.query(sql, args)).rows;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** Falha em vez de travar o teste se a barreira nunca for alcançada. */
const within = (promise: Promise<void>, ms = 5000) =>
  Promise.race([
    promise,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("não chegou")), ms)),
  ]);

interface Company {
  tenantId: string;
  userId: string;
  email: string;
}
async function company(name: string): Promise<Company> {
  const { userId, email } = await h.createUser({ password: PASSWORD });
  const [row] = await q("select tenant_id from memberships where user_id=$1", userId);
  await q("update tenants set name=$2 where id=$1", row?.tenant_id, name);
  await q("update users set name=$2 where id=$1", userId, `Dona de ${name}`);
  return { tenantId: row?.tenant_id, userId, email };
}
async function cancel(c: Company, at = CANCELED_AT) {
  const generation = uuidv7();
  await q(
    `update subscriptions set cancellation_id=$2,canceled_at=$3,canceled_by=$4,cancellation_reason='price' where tenant_id=$1`,
    c.tenantId,
    generation,
    at,
    c.userId,
  );
  await q("update tenants set status='canceled' where id=$1", c.tenantId);
  return generation;
}
const reverse = async (c: Company) => {
  await q(
    "update subscriptions set cancellation_id=null,canceled_at=null,canceled_by=null,cancellation_reason=null where tenant_id=$1",
    c.tenantId,
  );
  await q("update tenants set status='active' where id=$1", c.tenantId);
};

type Media = MediaStore & TenantFileArea;
type Exports = ExportFileStore & TenantFileArea;

/** O worker de assinatura com o relógio do teste, sem fila real. */
function engine(
  options: {
    media?: Media;
    exports?: Exports;
    notify?: () => Promise<void>;
    events?: BillingEvent[];
    billing?: boolean;
  } = {},
) {
  let instant = D84;
  const clock = { now: () => new Date(instant) };
  type Job = { queue: string; payload: Readonly<Record<string, unknown>>; due: number };
  const jobs: Job[] = [];
  let queueDown = false;
  const queue: JobQueue = {
    async enqueue(name, payload, extra) {
      if (queueDown) throw new Error("fila fora");
      jobs.push({
        queue: name,
        payload,
        due: clock.now().getTime() + (extra?.startAfterSeconds ?? 0) * 1000,
      });
      return { jobId: randomUUID() };
    },
  };
  const rawMedia = options.media ?? createInMemoryMediaStore();
  const rawExports = options.exports ?? createInMemoryExportStore();
  const media = createGatedMediaStore(rawMedia, h.gate);
  const exports = createGatedExportStore(rawExports, h.gate);
  const logs: string[] = [];
  const logger = createLogger("info", { write: (line) => logs.push(line) });
  const gateway = createFakeBillingGateway({
    appDb,
    nodeEnv: "test",
    clock,
    events: () => options.events ?? [],
  });
  const billing = createBillingService({
    appDb,
    clock,
    catalog: PLAN_CATALOG,
    logger,
    gateway,
    notify: gateway.notify,
  });
  const fullExport = createFullExport({
    appDb,
    store: exports,
    queue,
    clock,
    logger,
    notify: options.notify ?? (async () => undefined),
  });
  const closing = createCloseAccount({
    adminDb,
    appDb,
    queue,
    clock,
    logger,
    staffEmails: new Set(["equipe@produto.com"]),
  });
  const purge = createPurgeFiles({
    adminDb,
    stores: { media: rawMedia, exports: rawExports },
    clock,
    logger,
  });
  const processAccount = createProcessAccount({
    async billing(tenantId) {
      if (!options.billing) return;
      await billing.reconcileAccount(tenantId);
      await billing.dispatchEffects(tenantId);
    },
    deliveries: fullExport.scheduleDeliveries,
    closure: closing.closeDue,
  });
  async function drain() {
    for (;;) {
      const index = jobs.findIndex((job) => job.due <= clock.now().getTime());
      const [job] = index < 0 ? [] : jobs.splice(index, 1);
      if (!job) return;
      if (job.queue === SUBSCRIPTION_PURGE_QUEUE) await purge.processPurge(job.payload);
      else await fullExport.processPackage(job.payload, { retryCount: 0, retryLimit: 5 });
    }
  }
  return {
    clock,
    at: (iso: string) => {
      instant = iso;
    },
    jobs,
    logs,
    media,
    exports,
    billing,
    fullExport,
    closing,
    purge,
    processAccount,
    drain,
    setQueueDown: (down: boolean) => {
      queueDown = down;
    },
    async sweep(tenantId: string) {
      await processAccount(tenantId);
      await drain();
    },
    /** De D84 à véspera de D91, um dia por vez, como a varredura diária. */
    async deliverUntil(tenantId: string, end = D91) {
      for (let t = new Date(D84).getTime(); t < new Date(end).getTime(); t += DAY) {
        instant = new Date(t).toISOString();
        await processAccount(tenantId);
        await drain();
      }
      instant = end;
    },
    alerts: () =>
      logs
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((log) => log.level === 50)
        .map((log) => [log.code, log.reason].filter(Boolean).join(":")),
  };
}
type Engine = ReturnType<typeof engine>;

const statusOf = async (tenantId: string) =>
  (await q("select status from tenants where id=$1", tenantId))[0]?.status;
const proofOf = async (tenantId: string) =>
  (await q("select * from subscription_purges where tenant_id=$1", tenantId))[0];
const digest = async (
  store: { list(t: string): Promise<string[]> },
  read: (key: string) => Promise<Uint8Array | null>,
  tenantId: string,
) =>
  Object.fromEntries(
    await Promise.all(
      (await store.list(tenantId)).sort().map(async (key) => [
        key,
        createHash("sha256")
          .update((await read(key)) ?? new Uint8Array())
          .digest("hex"),
      ]),
    ),
  );
/** Linhas de todas as tabelas com `tenant_id`, exceto as que o próprio login escreve. */
async function rowsOf(tenantId: string) {
  const tables = await q(
    "select table_name from information_schema.columns where table_schema='public' and column_name='tenant_id' order by 1",
  );
  const result: Record<string, unknown[]> = {};
  for (const { table_name: name } of tables)
    result[name] = await q(
      `select to_jsonb(t) as r from ${name} t where tenant_id=$1 order by t.id`,
      tenantId,
    );
  return result;
}

/** Orion cancelada e Cedro ativa, com o dono de Cedro também dono de Orion. */
async function scene(options: Parameters<typeof engine>[0] = {}) {
  const orion = await company("Orion");
  const cedro = await company("Cedro");
  await q(
    "insert into memberships(id,tenant_id,user_id,role,all_units) values ($1,$2,$3,'owner',true)",
    uuidv7(),
    orion.tenantId,
    cedro.userId,
  );
  const e = engine(options);
  for (const c of [orion, cedro]) {
    await e.media.put({ tenantId: c.tenantId, bytes: BYTES, contentType: "audio/ogg" });
    await e.media.put({ tenantId: c.tenantId, bytes: BYTES, contentType: "text/csv" });
    await e.exports.put(`exports/${c.tenantId}/${uuidv7()}.csv`, BYTES);
  }
  const generation = await cancel(orion);
  return { orion, cedro, generation, e };
}

const signIn = async (email: string) =>
  h.sessionCookie(
    await h.post("/api/auth/sign-in/email", { email, password: PASSWORD }, undefined, "10.9.0.1"),
  );
const contextOf = async (c: Company) => `${c.tenantId}.all`;
const getAs = async (session: string, url: string, ctx: string) =>
  h.app.inject({
    method: "GET",
    url,
    headers: {
      cookie: `${session}; __Secure-fr_ctx=${ctx}`,
      "x-context": ctx,
      "user-agent": "vitest",
    },
  });

describe("jornada completa (RF37.CA02)", () => {
  it.each(["memória", "disco"])(
    "armazenamento em %s: Orion some, Cedro fica igual",
    async (kind) => {
      const folder = await mkdtemp(join(tmpdir(), "b6b-"));
      folders.push(folder);
      const disk = kind === "disco";
      const s = await scene(
        disk
          ? {
              media: createLocalMediaStore({ directory: folder, nodeEnv: "test" }),
              exports: createLocalExportStore(folder, "test"),
            }
          : {},
      );
      const { orion, cedro, e } = s;
      if (disk) {
        // Órfãos que nenhuma linha cita: auxiliar sem mídia, temporário e cópia de versão antiga.
        await mkdir(join(folder, "store", orion.tenantId, "tmp"));
        await writeFile(join(folder, "store", orion.tenantId, "orfao.ogg.type"), "audio/ogg");
        await writeFile(join(folder, "store", orion.tenantId, "tmp", "parcial"), "x");
        await writeFile(join(folder, "exports", orion.tenantId, "antigo.tmp"), "x");
      }
      const common = await signIn(cedro.email);
      const exclusive = await signIn(orion.email);
      const cedroCtx = await contextOf(cedro);
      expect((await getAs(exclusive, "/api/me", await contextOf(orion))).statusCode).toBe(200);

      await e.deliverUntil(orion.tenantId);
      expect(await statusOf(orion.tenantId)).toBe("canceled");
      expect(e.alerts()).toEqual([]);
      const files = async () => [
        await digest(
          e.media,
          async (key) => (await e.media.get(key))?.bytes ?? null,
          cedro.tenantId,
        ),
        await digest(
          e.exports,
          (key) => (key.endsWith(".csv") ? e.exports.get(key) : Promise.resolve(null)),
          cedro.tenantId,
        ),
      ];
      const before = { rows: await rowsOf(cedro.tenantId), files: await files() };

      await e.sweep(orion.tenantId);

      expect(await statusOf(orion.tenantId)).toBe("closed");
      expect(await e.media.list(orion.tenantId)).toEqual([]);
      expect(await e.exports.list(orion.tenantId)).toEqual([]);
      if (disk)
        for (const area of ["store", "exports"]) {
          const items = await readdir(join(folder, area, orion.tenantId), {
            recursive: true,
            withFileTypes: true,
          });
          expect(
            items.filter((item) => !item.isDirectory()),
            area,
          ).toEqual([]);
        }
      const proof = await proofOf(orion.tenantId);
      expect(proof).toMatchObject({ generation: s.generation, verified_at: new Date(D91) });
      expect(proof?.counts).toMatchObject({ users: 1, memberships: 2 });
      expect(proof?.counts.files_media).toBe(disk ? 6 : 2);
      expect(proof?.counts.files_exports).toBeGreaterThanOrEqual(disk ? 2 : 1);

      expect({ rows: await rowsOf(cedro.tenantId), files: await files() }).toEqual(before);
      expect((await getAs(common, "/api/me", cedroCtx)).statusCode).toBe(200);
      expect(await signIn(cedro.email)).toContain("session_token");
      expect((await getAs(exclusive, "/api/me", await contextOf(orion))).statusCode).toBe(401);
      const refused = await h.post("/api/auth/sign-in/email", {
        email: orion.email,
        password: PASSWORD,
      });
      expect(refused.statusCode).toBe(401);

      const printed = e.logs.join("");
      for (const text of ["Orion", "Dona de", orion.email, cedro.email])
        expect(printed).not.toContain(text);
      expect(JSON.stringify(proof)).not.toMatch(/Orion|Dona|@/);

      // Repetir tudo não muda mais nada.
      await e.sweep(orion.tenantId);
      expect(
        await e.purge.purgeTenantFiles({ tenantId: orion.tenantId, generation: s.generation }),
      ).toBeNull();
      expect(await proofOf(orion.tenantId)).toEqual(proof);
    },
  );
});

describe("suspensão e reversão", () => {
  it("aviso recusado: não fecha, alerta sem dado pessoal e a reversão confirmada reabre a conta", async () => {
    const events: BillingEvent[] = [];
    const { orion, e, generation } = await scene({
      billing: true,
      events,
      notify: async () => {
        throw new Error("Dona de Orion não encontrada");
      },
    });
    e.at(D91);
    await e.processAccount(orion.tenantId);
    expect(await statusOf(orion.tenantId)).toBe("canceled");
    expect(e.alerts()).toContain("closure_suspended:notice_missing");
    expect(e.logs.join("")).not.toMatch(/Dona|Orion|@/);

    const commandId = uuidv7();
    await withTenant(appDb, orion.tenantId, async (tx) => {
      const [s] = await q("select version from subscriptions where tenant_id=$1", orion.tenantId);
      await tx.insert(subscriptionCommands).values({
        id: commandId,
        tenantId: orion.tenantId,
        userId: orion.userId,
        clientRequestId: randomUUID(),
        action: "reverse",
        expectedVersion: s?.version,
        cancellationId: generation,
      });
      await e.billing.registerCommandIn(tx, orion.tenantId, commandId);
    });
    // Pedida, mas ainda não confirmada: também não fecha.
    await q(
      "update subscription_packages set status='ready',notified_at=$2,delivery_until=$3 where tenant_id=$1",
      orion.tenantId,
      D84,
      D91,
    );
    await q(
      `insert into subscription_parts(id,tenant_id,package_id,position,row_count,expires_at)
       select gen_random_uuid(),tenant_id,id,99,0,$2 from subscription_packages where tenant_id=$1`,
      orion.tenantId,
      D91,
    );
    await q("update subscription_parts set expires_at=$2 where tenant_id=$1", orion.tenantId, D91);
    expect(await e.closing.closeIfEligible(orion.tenantId, generation, e.clock.now())).toEqual({
      status: "suspended",
      reason: "billing_unconfirmed",
    });
    const [ref] = await q(
      "select subscription_ref from subscriptions where tenant_id=$1",
      orion.tenantId,
    );
    events.push({
      kind: "reverseConfirmed",
      tenantId: orion.tenantId,
      subscriptionRef: ref?.subscription_ref,
      commandId,
      providerEventId: "evt-1",
      sequence: 1,
      occurredAt: D91,
      cancellationId: generation,
    });
    await e.processAccount(orion.tenantId);
    expect(await statusOf(orion.tenantId)).not.toBe("canceled");
    expect(await e.closing.closeIfEligible(orion.tenantId, generation, e.clock.now())).toEqual({
      status: "stale",
    });
    expect(await proofOf(orion.tenantId)).toBeUndefined();
  });

  it("cancelar, reverter, cancelar de novo e rodar os jobs antigos de fechamento e de limpeza: zero efeito", async () => {
    const { orion, e, generation } = await scene();
    await e.deliverUntil(orion.tenantId);
    const before = async () => [
      await rowsOf(orion.tenantId),
      await e.media.list(orion.tenantId),
      await e.exports.list(orion.tenantId),
    ];
    const old = { tenantId: orion.tenantId, generation };
    await reverse(orion);
    let state = await before();
    expect(await e.closing.closeIfEligible(orion.tenantId, generation, e.clock.now())).toEqual({
      status: "stale",
    });
    expect(await e.purge.purgeTenantFiles(old)).toBeNull();
    await e.purge.processPurge(old);
    expect(await before()).toEqual(state);

    await cancel(orion, D91);
    state = await before();
    expect(await e.closing.closeIfEligible(orion.tenantId, generation, e.clock.now())).toEqual({
      status: "stale",
    });
    await e.purge.processPurge(old);
    await e.closing.closeDue(orion.tenantId);
    expect(await before()).toEqual(state);
    expect(e.alerts()).toEqual([]);
  });
});

describe("limpeza dos arquivos", () => {
  /** Orion pronta para fechar, com o armazenamento de mídia controlado. */
  async function ready() {
    const memory = createInMemoryMediaStore();
    const control = { broken: new Set<string>() };
    const media: Media = {
      ...memory,
      purge: async (input) => {
        if (control.broken.has(input.key)) throw new Error("conteúdo-privado");
        await memory.purge(input);
      },
    };
    const s = await scene({ media });
    await s.e.deliverUntil(s.orion.tenantId);
    return { ...s, control, manifest: { tenantId: s.orion.tenantId, generation: s.generation } };
  }

  it("queda entre o commit e a limpeza: o manifesto fica pendente e a próxima execução conclui", async () => {
    const { orion, e, manifest } = await ready();
    e.setQueueDown(true);
    await e.closing.closeDue(orion.tenantId);
    expect(await statusOf(orion.tenantId)).toBe("closed");
    expect(await e.media.list(orion.tenantId)).toHaveLength(2);
    expect(await proofOf(orion.tenantId)).toMatchObject({ verified_at: null });
    e.setQueueDown(false);
    await e.purge.processPurge(manifest);
    expect(await e.media.list(orion.tenantId)).toEqual([]);
    expect(await proofOf(orion.tenantId)).toMatchObject({ verified_at: new Date(D91) });
  });

  it("falha no enésimo arquivo e no .type: sem conclusão, alerta só na DLQ e a repetição termina", async () => {
    const { orion, e, control, manifest } = await ready();
    e.setQueueDown(true);
    await e.closing.closeDue(orion.tenantId);
    const [, second] = await e.media.list(orion.tenantId);
    control.broken.add(second as string);
    await expect(e.purge.processPurge(manifest)).rejects.toThrow(/^purge_incomplete$/);
    expect(await e.media.list(orion.tenantId)).toEqual([second]);
    expect(await e.exports.list(orion.tenantId)).toEqual([]);
    expect(await proofOf(orion.tenantId)).toMatchObject({
      verified_at: null,
      counts: { files_media: 1 },
    });
    expect(e.alerts()).toEqual([]);
    await e.purge.failStuckPurge(manifest);
    expect(e.alerts()).toEqual(["purge_failed"]);
    control.broken.clear();
    await e.purge.processPurge(manifest);
    expect(await proofOf(orion.tenantId)).toMatchObject({
      verified_at: new Date(D91),
      counts: { files_media: 2 },
    });
    await e.purge.failStuckPurge(manifest);
    expect(e.alerts()).toHaveLength(1);
    expect(e.logs.join("")).not.toMatch(/conteúdo-privado|Orion/);
  });

  it("enumeração que falha ou que volta cheia não vira conclusão", async () => {
    const { orion, e, manifest, generation } = await ready();
    e.setQueueDown(true);
    await e.closing.closeDue(orion.tenantId);
    const areas = {
      ilegível: { list: async () => Promise.reject(new Error("disco")), purge: async () => {} },
      teimosa: { list: async (t: string) => [`${t}/x`], purge: async () => {} },
    };
    for (const [name, media] of Object.entries(areas)) {
      const purge = createPurgeFiles({
        adminDb,
        stores: { media },
        clock: e.clock,
        logger: createLogger("silent"),
      });
      await expect(purge.purgeTenantFiles(manifest), name).rejects.toThrow("purge_incomplete");
      expect(await proofOf(orion.tenantId), name).toMatchObject({ generation, verified_at: null });
    }
  });

  it("job inválido não apaga nada e não derruba a fila", async () => {
    const { orion, e } = await ready();
    for (const payload of [
      null,
      {},
      { tenantId: orion.tenantId },
      { tenantId: "../x", generation: randomUUID() },
    ])
      await e.purge.processPurge(payload);
    expect(await e.media.list(orion.tenantId)).toHaveLength(2);
    expect(e.alerts()).toContain("invalid_purge_job");
  });
});

describe("dreno: arquivo em trânsito durante o fechamento", () => {
  /** Armazenamento cujo `put` para no meio até ser solto. */
  async function held(area: "media" | "exports") {
    const reached = deferred();
    const go = deferred();
    let armed = false;
    const memory = createInMemoryMediaStore();
    const exportsMemory = createInMemoryExportStore();
    const pause = async () => {
      if (!armed) return;
      reached.resolve();
      await go.promise;
    };
    const s = await scene({
      media: {
        ...memory,
        put: async (input) => {
          await pause();
          return memory.put(input);
        },
      },
      exports: {
        ...exportsMemory,
        put: async (key, bytes) => {
          await pause();
          await exportsMemory.put(key, bytes);
        },
      },
    });
    await s.e.deliverUntil(s.orion.tenantId);
    armed = true;
    const put = () =>
      area === "media"
        ? s.e.media.put({ tenantId: s.orion.tenantId, bytes: BYTES, contentType: "image/png" })
        : s.e.exports.put(`exports/${s.orion.tenantId}/${uuidv7()}.zip`, BYTES);
    return { ...s, put, reached: reached.promise, go: go.resolve };
  }

  it.each(["media", "exports"] as const)(
    "gravação em %s segura o fechamento, que não espera a rede; solta, o arquivo é enumerado",
    async (area) => {
      const { orion, e, put, reached, go } = await held(area);
      const writing = put();
      await within(reached);
      await expect(e.processAccount(orion.tenantId)).rejects.toThrow(
        "closure_operations_in_progress",
      );
      expect(await statusOf(orion.tenantId)).toBe("canceled");
      // A reversão não espera a gravação: a trava da conta está livre.
      const locked = await withTenant(
        appDb,
        orion.tenantId,
        async (tx) => (await lockAccount(tx, orion.tenantId)).status,
      );
      expect(locked).toBe("canceled");
      go();
      await writing;
      await e.sweep(orion.tenantId);
      expect(await statusOf(orion.tenantId)).toBe("closed");
      expect(await e.media.list(orion.tenantId)).toEqual([]);
      expect(await e.exports.list(orion.tenantId)).toEqual([]);
      expect(await proofOf(orion.tenantId)).toMatchObject({ verified_at: new Date(D91) });
      await expect(put()).rejects.toMatchObject({ reason: "closed" });
      expect(await e.media.list(orion.tenantId)).toEqual([]);
      expect(await e.exports.list(orion.tenantId)).toEqual([]);
    },
  );

  describe("download da exportação comum", () => {
    /** Pedido pronto do dono, com o `get` do armazenamento da rota retido. */
    async function download() {
      const s = await scene();
      await s.e.deliverUntil(s.orion.tenantId);
      // A rota só entrega até D90; aqui a leitura começou antes e atravessa o prazo.
      const id = uuidv7();
      const key = `exports/${s.orion.tenantId}/${id}.csv`;
      await q(
        `insert into exports(id,tenant_id,requested_by,unit_choice,format,content,filters,status,row_count,file_size,file_key,client_request_id,created_at,finished_at)
         values ($1,$2,$3,'all','csv','entries','{"from":"2026-11-01","to":"2026-11-30"}','ready',1,3,$4,$5,$6,$6)`,
        id,
        s.orion.tenantId,
        s.orion.userId,
        key,
        uuidv7(),
        new Date(),
      );
      const store = h.exports.store;
      await store.put(key, BYTES);
      const session = await signIn(s.orion.email);
      const { token } = h.exports.signer.issue({
        exportId: id,
        userId: s.orion.userId,
        tenantId: s.orion.tenantId,
      });
      const [canceled] = await q(
        "select cancellation_id,canceled_at,canceled_by,cancellation_reason from subscriptions where tenant_id=$1",
        s.orion.tenantId,
      );
      await reverse(s.orion);
      const url = `/api/exports/${id}/download?t=${token}`;
      const reached = deferred();
      const go = deferred();
      const original = store.get;
      store.get = async (k) => {
        reached.resolve();
        await go.promise;
        return original(k);
      };
      const headers = {
        cookie: `${session}; __Secure-fr_ctx=${await contextOf(s.orion)}`,
        "user-agent": "vitest",
      };
      const cancelAgain = async () => {
        await q(
          "update subscriptions set cancellation_id=$2,canceled_at=$3,canceled_by=$4,cancellation_reason=$5 where tenant_id=$1",
          s.orion.tenantId,
          ...Object.values(canceled ?? {}),
        );
        await q("update tenants set status='canceled' where id=$1", s.orion.tenantId);
      };
      return {
        ...s,
        url,
        headers,
        cancelAgain,
        reached: reached.promise,
        go: go.resolve,
        restore: () => {
          store.get = original;
        },
      };
    }
    const closeOf = (d: { e: Engine; orion: Company; generation: string }) =>
      d.e.closing.closeIfEligible(d.orion.tenantId, d.generation, d.e.clock.now());

    it("segura o fechamento até a resposta terminar e depois é recusado sem bytes", async () => {
      const d = await download();
      try {
        const running = h.app.inject({ method: "GET", url: d.url, headers: d.headers });
        await within(d.reached);
        await d.cancelAgain();
        expect(await closeOf(d)).toEqual({ status: "waiting", reason: "operations" });
        d.go();
        const response = await running;
        expect(response.statusCode).toBe(200);
        expect(new Uint8Array(response.rawPayload)).toEqual(BYTES);
        await expect.poll(() => closeOf(d)).toEqual({ status: "closed" });
        const late = await h.app.inject({ method: "GET", url: d.url, headers: d.headers });
        expect(late.statusCode).toBeGreaterThanOrEqual(401);
        expect(late.body).not.toContain(String.fromCharCode(...BYTES));
      } finally {
        d.restore();
      }
    });

    it("cliente que desconecta no meio solta o registro", async () => {
      const d = await download();
      let client: ClientRequest | undefined;
      try {
        if (!h.app.server.listening) await h.app.listen({ port: 0, host: "127.0.0.1" });
        const { port } = h.app.server.address() as AddressInfo;
        client = httpRequest({ port, host: "127.0.0.1", path: d.url, headers: d.headers });
        client.on("error", () => undefined);
        client.end();
        await within(d.reached);
        await d.cancelAgain();
        expect(await closeOf(d)).toMatchObject({ reason: "operations" });
        client.destroy();
        await expect.poll(() => closeOf(d)).toEqual({ status: "closed" });
      } finally {
        d.go();
        client?.destroy();
        d.restore();
      }
    });

    it("registro perdido no meio derruba a resposta em vez de servir depois do fechamento", async () => {
      const d = await download();
      let client: ClientRequest | undefined;
      try {
        if (!h.app.server.listening) await h.app.listen({ port: 0, host: "127.0.0.1" });
        const { port } = h.app.server.address() as AddressInfo;
        const ended = new Promise<string>((resolve) => {
          client = httpRequest({ port, host: "127.0.0.1", path: d.url, headers: d.headers });
          client.on("response", (response) => resolve(`resposta ${response.statusCode}`));
          client.on("error", () => resolve("interrompida"));
          client.end();
        });
        await within(d.reached);
        await d.cancelAgain();
        await q(
          "select pg_terminate_backend(l.pid) from pg_locks l where l.locktype='advisory' and l.mode='ShareLock'",
        );
        expect(await ended).toBe("interrompida");
        expect(await closeOf(d)).toEqual({ status: "closed" });
      } finally {
        d.go();
        client?.destroy();
        d.restore();
      }
    });

    it("conta que fechou entre a autorização e a leitura: 410 e o armazenamento não é lido", async () => {
      const d = await download();
      const enter = h.gate.enter;
      let reads = 0;
      const get = h.exports.store.get;
      h.exports.store.get = async (key) => {
        reads += 1;
        return get(key);
      };
      h.gate.enter = async (tenantId) => {
        await d.cancelAgain();
        expect(await closeOf(d)).toEqual({ status: "closed" });
        return enter(tenantId);
      };
      try {
        const response = await h.app.inject({ method: "GET", url: d.url, headers: d.headers });
        expect(response.statusCode).toBe(410);
        expect(response.json()).toEqual({ code: "export_expired" });
        expect(reads).toBe(0);
      } finally {
        h.gate.enter = enter;
        d.restore();
      }
    });
  });
});

describe("depois de encerrada", () => {
  it("evento tardio da cobrança e jobs antigos não recriam nada", async () => {
    const { orion, e, generation } = await scene();
    await e.deliverUntil(orion.tenantId);
    const packageJobs = (
      await q("select id from subscription_packages where tenant_id=$1", orion.tenantId)
    ).map((row) => ({ tenantId: orion.tenantId, packageId: row.id }));
    const removals = e.jobs
      .filter((job) => job.queue === SUBSCRIPTION_EXPORT_QUEUE)
      .map((job) => job.payload);
    await q("update subscriptions set subscription_ref='ref-1' where tenant_id=$1", orion.tenantId);
    await q(
      `insert into subscription_commands(id,tenant_id,user_id,client_request_id,action,expected_version,cancellation_id,status)
       values ($1,$2,$3,$4,'cancel',1,$5,'applied')`,
      uuidv7(),
      orion.tenantId,
      orion.userId,
      randomUUID(),
      generation,
    );
    await e.sweep(orion.tenantId);
    expect(await statusOf(orion.tenantId)).toBe("closed");
    const before = await rowsOf(orion.tenantId);

    const event = (sequence: number): BillingEvent => ({
      kind: "paymentConfirmed",
      tenantId: orion.tenantId,
      subscriptionRef: "ref-1",
      commandId: uuidv7(),
      providerEventId: `evt-${sequence}`,
      sequence,
      occurredAt: D84,
      invoiceRef: "fatura",
      currency: "BRL",
      amountCents: 100,
    });
    // Em ordem, repetido e com lacuna (que normalmente guardaria o evento).
    for (const sequence of [1, 1, 5])
      await e.billing.applyBillingEvent(event(sequence)).catch(() => undefined);
    await e.billing.reconcileAccount(orion.tenantId).catch(() => undefined);
    await e.billing.dispatchEffects(orion.tenantId);
    await e.fullExport.scheduleDeliveries(orion.tenantId);
    for (const payload of [...packageJobs, ...removals]) {
      expect(await e.fullExport.failStuckPackage(payload)).toBe("skipped");
      await e.fullExport.processPackage(payload);
    }
    const deps = { appDb, store: e.exports, logger: createLogger("silent") };
    const job = { tenantId: orion.tenantId, exportId: uuidv7() };
    expect(await createDeleteExportFile(deps)(job)).toBe("skipped");
    expect(await createFailStuckExport(deps)(job)).toBe("skipped");

    const after = await rowsOf(orion.tenantId);
    expect({ ...after, subscriptions: [] }).toEqual({ ...before, subscriptions: [] });
    expect(after.subscriptions).toHaveLength(1);
    expect(await e.media.list(orion.tenantId)).toEqual([]);
    expect(await e.exports.list(orion.tenantId)).toEqual([]);
  });
});

describe("jobs das outras filas", () => {
  /** Jobs que ficaram na fila antes do fechamento: só ids, e nenhum encontra o que fazer. */
  it("exportação, importação, taxas e mensagem recebida são ignoradas depois do fechamento", async () => {
    const { orion, e } = await scene();
    await e.deliverUntil(orion.tenantId);
    const [unit] = await q("select id from units where tenant_id=$1", orion.tenantId);
    const [exportId, importId, reapplicationId, messageId] = [
      uuidv7(),
      uuidv7(),
      uuidv7(),
      uuidv7(),
    ];
    const { key } = await e.media.put({
      tenantId: orion.tenantId,
      bytes: BYTES,
      contentType: "text/csv",
    });
    await q(
      `insert into exports(id,tenant_id,requested_by,unit_choice,format,content,filters,status,client_request_id)
       values ($1,$2,$3,'all','csv','entries','{"from":"2026-11-01","to":"2026-11-30"}','queued',$4)`,
      exportId,
      orion.tenantId,
      orion.userId,
      uuidv7(),
    );
    await q(
      `insert into imports(id,tenant_id,unit_id,kind,status,source,file_key,file_name,file_sha256,file_size,created_by)
       values ($1,$2,$3,'spreadsheet_entries','analyzing','web',$4,'p.csv','h',3,$5)`,
      importId,
      orion.tenantId,
      unit?.id,
      key,
      orion.userId,
    );
    await q(
      `insert into fee_reapplications(id,tenant_id,target_kind,target_id,from_date,to_date,fee_percent_bp,fee_fixed_cents,status,created_by)
       values ($1,$2,'payment_method',$3,'2026-10-01','2026-10-31',1,0,'queued',$4)`,
      reapplicationId,
      orion.tenantId,
      uuidv7(),
      orion.userId,
    );
    await q(
      "insert into inbound_messages(id,tenant_id,user_id,wa_message_id,type,text,raw) values ($1,$2,$3,$4,'text','gastei 10','{}')",
      messageId,
      orion.tenantId,
      orion.userId,
      `wamid.${messageId}`,
    );
    await e.sweep(orion.tenantId);
    expect(await statusOf(orion.tenantId)).toBe("closed");
    const before = await rowsOf(orion.tenantId);

    const logger = createLogger("silent");
    const access = createPanelAccessStore(createDatabase(h.authPool), appDb);
    const clock = createSystemClock();
    const { tenantId } = orion;
    const unreachable = async (): Promise<never> => {
      throw new Error("não deveria ser usado");
    };
    const imports = createImportRepo(appDb);
    const importDeps = {
      imports,
      store: createEntryStore(appDb),
      access,
      clock,
      newId: uuidv7,
      logger,
    };
    const outcomes = [
      await createGenerateExport({
        appDb,
        access,
        store: e.exports,
        queue: h.reprocessQueue,
        clock,
        logger,
      })({
        tenantId,
        exportId,
      }),
      await createAnalyzeImport({
        ...importDeps,
        media: { get: unreachable },
        columnMapper: { suggest: unreachable },
        itemCategorizer: null,
      })({ tenantId, importId }),
      await createApplyImport(importDeps)({ tenantId, importId }),
      await createFailStuckImport({ imports, from: "analyzing", logger })({ tenantId, importId }),
      await createRunFeeReapply({
        repo: createFeeReapplyRepo(appDb),
        store: createEntryStore(appDb),
        access,
        clock,
        logger,
      })({ tenantId, reapplicationId }),
    ];
    expect(outcomes).toEqual(outcomes.map(() => "skipped"));
    expect(
      await createInboundProcessingRepo(createDatabase(h.db.ingest)).claim(messageId),
    ).toBeNull();
    expect(await rowsOf(orion.tenantId)).toEqual(before);
    expect(await e.media.list(tenantId)).toEqual([]);
    expect(await e.exports.list(tenantId)).toEqual([]);
  });

  it("geração comum que atravessa o fechamento não grava arquivo nem linha", async () => {
    const { orion, e, generation } = await scene();
    await e.deliverUntil(orion.tenantId);
    const exportId = uuidv7();
    const [canceled] = await q(
      "select cancellation_id,canceled_at,canceled_by,cancellation_reason from subscriptions where tenant_id=$1",
      orion.tenantId,
    );
    await reverse(orion);
    await q(
      `insert into exports(id,tenant_id,requested_by,unit_choice,format,content,filters,status,client_request_id)
       values ($1,$2,$3,'all','csv','entries','{"from":"2026-11-01","to":"2026-11-30"}','queued',$4)`,
      exportId,
      orion.tenantId,
      orion.userId,
      uuidv7(),
    );
    let closed: unknown;
    const generate = createGenerateExport({
      appDb,
      access: createPanelAccessStore(createDatabase(h.authPool), appDb),
      store: {
        ...e.exports,
        // Autorizada e montada com a conta aberta; o fechamento passa antes da gravação.
        put: async (key, bytes) => {
          await q(
            "update subscriptions set cancellation_id=$2,canceled_at=$3,canceled_by=$4,cancellation_reason=$5 where tenant_id=$1",
            orion.tenantId,
            ...Object.values(canceled ?? {}),
          );
          await q("update tenants set status='canceled' where id=$1", orion.tenantId);
          closed = await e.closing.closeIfEligible(orion.tenantId, generation, e.clock.now());
          await e.exports.put(key, bytes);
        },
      },
      queue: h.reprocessQueue,
      clock: createSystemClock(),
      logger: createLogger("silent"),
    });
    const job = { tenantId: orion.tenantId, exportId };
    await expect(generate(job, { retryCount: 3, retryLimit: 3 })).rejects.toMatchObject({
      reason: "closed",
    });
    expect(closed).toEqual({ status: "closed" });
    await e.drain();
    expect(await generate(job)).toBe("skipped");
    expect(await e.exports.list(orion.tenantId)).toEqual([]);
    expect((await rowsOf(orion.tenantId)).exports).toEqual([]);
    expect(await proofOf(orion.tenantId)).toMatchObject({ verified_at: new Date(D91) });
  });
});

describe("fila real", () => {
  it("a varredura retoma manifesto de conta encerrada; a limpeza que não termina alerta na DLQ", async () => {
    const memory = createInMemoryMediaStore();
    const stuckKeys = new Set<string>();
    const media: Media = {
      ...memory,
      purge: async (input) => {
        if (stuckKeys.has(input.key)) throw new Error("conteúdo-privado");
        await memory.purge(input);
      },
    };
    const good = await scene({ media });
    const bad = await scene({ media });
    for (const s of [good, bad]) {
      await s.e.deliverUntil(s.orion.tenantId);
      s.e.setQueueDown(true);
      await s.e.closing.closeDue(s.orion.tenantId);
      expect(await proofOf(s.orion.tenantId)).toMatchObject({ verified_at: null });
    }
    for (const key of await memory.list(bad.orion.tenantId)) stuckKeys.add(key);
    const onError = (error: Error) => {
      throw error;
    };
    const logs: string[] = [];
    const logger = createLogger("info", { write: (line) => logs.push(line) });
    const queue = await createPgBossQueue(h.db.urls.admin, onError);
    const purge = createPurgeFiles({
      adminDb,
      stores: { media },
      clock: good.e.clock,
      logger,
    });
    const worker = await startSubscriptionWorker({
      connectionString: h.db.urls.admin,
      logger,
      onError,
      clock: { now: () => new Date("2020-01-01T00:00:00Z") },
      processAccount: async () => undefined,
      processPackage: async () => "skipped",
      failStuckPackage: async () => "skipped",
      processPurge: purge.processPurge,
      failStuckPurge: purge.failStuckPurge,
      pollingIntervalSeconds: 0.5,
      purgeQueueConfig: { retryLimit: 1, retryDelay: 0, retryBackoff: false, expireInSeconds: 30 },
    });
    const boss = new PgBoss({ connectionString: h.db.urls.admin });
    await boss.start();
    try {
      expect(await boss.getQueue(SUBSCRIPTION_PURGE_QUEUE)).toMatchObject({
        policy: "exclusive",
        deadLetter: "subscription-purge-dlq",
      });
      await expect
        .poll(async () => (await proofOf(good.orion.tenantId))?.verified_at, { timeout: 20_000 })
        .toEqual(new Date(D91));
      await expect.poll(() => logs.join(""), { timeout: 20_000 }).toContain("purge_failed");
      expect(await proofOf(bad.orion.tenantId)).toMatchObject({ verified_at: null });
      expect(logs.join("")).not.toContain("conteúdo-privado");
      const [job] = await q(
        "select data from pgboss.job where name=$1 and data->>'tenantId'=$2 limit 1",
        SUBSCRIPTION_PURGE_QUEUE,
        bad.orion.tenantId,
      );
      expect(job?.data).toEqual({ tenantId: bad.orion.tenantId, generation: bad.generation });
    } finally {
      await boss.stop();
      await worker.stop();
      await queue.stop();
    }
  }, 60_000);
});
