import { createDatabase, createImportRepo, seedSystemCategories, uuidv7 } from "@app/db";
import { startTestDatabase, type TestDatabase } from "@app/db/testing";
import { PgBoss } from "pg-boss";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ANALYZE_IMPORT_DLQ,
  APPLY_IMPORT_DLQ,
  ensureImportQueues,
  type ImportQueueConfig,
} from "../src/infra/imports-queue";
import { startImportsWorker } from "../src/infra/imports-worker";
import { createLogger } from "../src/infra/logger";
import { createPgBossQueue } from "../src/infra/pg-boss-queue";
import { createFailStuckImport } from "../src/modules/imports/fail-stuck-import";
import {
  ANALYZE_IMPORT_QUEUE,
  APPLY_IMPORT_QUEUE,
  enqueueAnalyzeImport,
  enqueueApplyImport,
} from "../src/modules/imports/queues";
import { expenseCsv, importsWorld, MAPPING, seedImportTenant } from "./support/imports-world";

const FAST: ImportQueueConfig = {
  retryLimit: 1,
  retryDelay: 0,
  retryBackoff: false,
  expireInSeconds: 30,
};

let db: TestDatabase;
const logger = createLogger("silent");
const onError = (e: Error) => {
  throw e;
};

beforeAll(async () => {
  db = await startTestDatabase();
  await seedSystemCategories(createDatabase(db.admin));
});
afterAll(async () => {
  await db?.stop();
});

async function waitFor(check: () => Promise<boolean>) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

const jobs = async (name: string) =>
  (
    await db.admin.query("select data, state, singleton_key from pgboss.job where name = $1", [
      name,
    ])
  ).rows;

function start(w: ReturnType<typeof importsWorld>) {
  const repo = createImportRepo(createDatabase(db.app));
  return startImportsWorker({
    connectionString: db.urls.admin,
    analyzeImport: w.analyze,
    applyImport: w.apply,
    failStuckAnalysis: createFailStuckImport({ imports: repo, from: "analyzing", logger }),
    failStuckApply: createFailStuckImport({ imports: repo, from: "importing", logger }),
    logger,
    onError,
    queueConfig: { analyze: FAST, apply: FAST },
    pollingIntervalSeconds: 0.5,
  });
}

describe("filas de importação", () => {
  it("cria as duas filas e DLQs, de forma idempotente", async () => {
    const boss = new PgBoss({ connectionString: db.urls.admin });
    await boss.start();
    await ensureImportQueues(boss);
    await ensureImportQueues(boss);
    expect(await boss.getQueue(ANALYZE_IMPORT_QUEUE)).toMatchObject({
      deadLetter: ANALYZE_IMPORT_DLQ,
    });
    expect(await boss.getQueue(APPLY_IMPORT_QUEUE)).toMatchObject({
      deadLetter: APPLY_IMPORT_DLQ,
    });
    await boss.stop({ graceful: false });
  });

  it("a chave do job leva a versão: repetir não duplica, remapear enfileira de novo", async () => {
    const queue = await createPgBossQueue(db.urls.admin, onError);
    const job = { tenantId: uuidv7(), importId: uuidv7() };
    try {
      await enqueueAnalyzeImport(queue, job, 1);
      await enqueueAnalyzeImport(queue, job, 1);
      await enqueueAnalyzeImport(queue, job, 3);
      const keys = (await jobs(ANALYZE_IMPORT_QUEUE))
        .filter((r) => r.data.importId === job.importId)
        .map((r) => r.singleton_key)
        .sort();
      expect(keys).toEqual([`${job.importId}:1`, `${job.importId}:3`]);
    } finally {
      await db.admin.query("delete from pgboss.job");
      await queue.stop();
    }
  });

  it("payload inválido vai para a DLQ; dois workers com o mesmo job não duplicam", async () => {
    const t = await seedImportTenant(db);
    const w = importsWorld(db, { mappings: [MAPPING, MAPPING] });
    const record = await w.upload(t, expenseCsv(3));
    const job = { tenantId: t.tenantId, importId: record.id };
    const queue = await createPgBossQueue(db.urls.admin, onError);
    const first = await start(w);
    const second = await start(w);
    try {
      await queue.enqueue(ANALYZE_IMPORT_QUEUE, { lixo: "a" });
      await queue.enqueue(APPLY_IMPORT_QUEUE, { lixo: "b" });
      await enqueueAnalyzeImport(queue, job, record.version);
      expect(
        await waitFor(async () => (await w.read(t, record.id)).status === "awaiting_confirmation"),
      ).toBe(true);
      expect(await waitFor(async () => (await jobs(ANALYZE_IMPORT_DLQ)).length === 1)).toBe(true);
      expect(await waitFor(async () => (await jobs(APPLY_IMPORT_DLQ)).length === 1)).toBe(true);

      const version = await w.confirm(t, record.id);
      // Duas chaves diferentes: o mesmo trabalho chega aos dois workers.
      await enqueueApplyImport(queue, job, version);
      await enqueueApplyImport(queue, job, version + 1);
      expect(
        await waitFor(
          async () =>
            (await jobs(APPLY_IMPORT_QUEUE)).filter((r) => r.state === "completed").length === 2,
        ),
      ).toBe(true);
      const { rows } = await db.admin.query(
        "select count(*)::int as n from entries where tenant_id = $1",
        [t.tenantId],
      );
      expect(rows[0].n).toBe(3);
      expect(await w.read(t, record.id)).toMatchObject({ status: "completed", imported_count: 3 });
    } finally {
      await first.stop({ graceful: false });
      await second.stop({ graceful: false });
      await queue.stop();
    }
  });
});
