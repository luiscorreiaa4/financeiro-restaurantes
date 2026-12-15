import { type Actor, TAX_DISCLAIMER } from "@app/core";
import {
  type EntryFilters,
  type ExportContent,
  type ExportFormat,
  entryFiltersSchema,
} from "@app/core/contracts";
import {
  createDatabase,
  createPanelAccessStore,
  createTaxRepo,
  type Database,
  exportsRepo,
  reportReader,
  uuidv7,
  withTenant,
} from "@app/db";
import { startTestDatabase, type TestDatabase } from "@app/db/testing";
import { strFromU8, unzipSync } from "fflate";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createInMemoryExportStore, exportFileKey } from "../src/infra/exports/local-export-store";
import { InMemoryQueue } from "../src/infra/in-memory-queue";
import { createLogger } from "../src/infra/logger";
import { createDeleteExportFile } from "../src/modules/exports/delete-export-file";
import { loadTaxSheet } from "../src/modules/exports/export-tax-sheet";
import { createFailStuckExport } from "../src/modules/exports/fail-stuck-export";
import { createGenerateExport } from "../src/modules/exports/generate-export";
import { DELETE_EXPORT_FILE_QUEUE } from "../src/modules/exports/queues";
import { readSheets, sheetNames } from "./support/xlsx-rows";

let db: TestDatabase;
let appDb: Database;
const logger = createLogger("silent");
const clock = { now: () => new Date("2026-11-23T12:00:00Z"), today: () => "2026-11-23" };

interface World {
  tenantId: string;
  unitId: string;
  owner: string;
  manager: string; // EXPORTAR_DADOS, sem VER_FOLHA
  managerPayroll: string; // EXPORTAR_DADOS e VER_FOLHA
  accountant: string;
  staff: string;
  payrollCategoryId: string;
  normalCategoryId: string;
  payrollEntryId: string;
}

let w: World;

beforeAll(async () => {
  db = await startTestDatabase();
  appDb = createDatabase(db.app);
});

afterAll(async () => {
  await db?.stop();
});

async function addUser(name: string): Promise<string> {
  const id = uuidv7();
  await db.admin.query("insert into users (id, name, phone_e164) values ($1, $2, $3)", [
    id,
    name,
    `+5511${String(800000000 + Math.floor(Math.random() * 1e8))}`,
  ]);
  return id;
}

async function addMembership(
  tenantId: string,
  unitId: string,
  userId: string,
  role: string,
  permissions: string[] = [],
  panelAccess = true,
) {
  const id = uuidv7();
  const allUnits = role === "owner" || role === "accountant";
  await db.admin.query(
    `insert into memberships (id, tenant_id, user_id, role, all_units, panel_access, permissions)
     values ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
    [id, tenantId, userId, role, allUnits, panelAccess, JSON.stringify(permissions)],
  );
  if (!allUnits) {
    await db.admin.query(
      "insert into membership_units (id, tenant_id, membership_id, unit_id) values ($1, $2, $3, $4)",
      [uuidv7(), tenantId, id, unitId],
    );
  }
  return id;
}

async function addEntry(
  tenantId: string,
  unitId: string,
  createdBy: string,
  categoryId: string,
  description: string,
  amountCents: number,
  deleted = false,
): Promise<string> {
  const id = uuidv7();
  await db.admin.query(
    `insert into entries (id, tenant_id, unit_id, type, occurred_on, paid_on, description, amount_cents,
       net_cents, category_id, created_by, deleted_at)
     values ($1, $2, $3, 'expense', '2026-10-15', '2026-10-15', $4, $5, $5, $6, $7, $8)`,
    [
      id,
      tenantId,
      unitId,
      description,
      amountCents,
      categoryId,
      createdBy,
      deleted ? new Date("2026-10-20T10:00:00Z") : null,
    ],
  );
  return id;
}

async function buildWorld(): Promise<World> {
  const tenantId = uuidv7();
  const unitId = uuidv7();
  await db.admin.query("insert into tenants (id, name) values ($1, 'Restaurante T10')", [tenantId]);
  await db.admin.query("insert into units (id, tenant_id, name) values ($1, $2, 'Matriz')", [
    unitId,
    tenantId,
  ]);
  const owner = await addUser("Dono");
  const manager = await addUser("Gerente");
  const managerPayroll = await addUser("Gerente Folha");
  const accountant = await addUser("Contador");
  const staff = await addUser("Lançador");
  await addMembership(tenantId, unitId, owner, "owner");
  await addMembership(tenantId, unitId, manager, "manager", ["EXPORTAR_DADOS"]);
  await addMembership(tenantId, unitId, managerPayroll, "manager", ["EXPORTAR_DADOS", "VER_FOLHA"]);
  await addMembership(tenantId, unitId, accountant, "accountant");
  await addMembership(tenantId, unitId, staff, "staff");
  const normalCategoryId = uuidv7();
  const payrollCategoryId = uuidv7();
  await db.admin.query(
    `insert into categories (id, tenant_id, name, kind, dre_group) values ($1, $2, 'Mercado', 'expense', 'cmv')`,
    [normalCategoryId, tenantId],
  );
  await db.admin.query(
    `insert into categories (id, tenant_id, name, kind, dre_group, is_sensitive)
     values ($1, $2, 'Salários', 'expense', 'pessoal', true)`,
    [payrollCategoryId, tenantId],
  );
  await addEntry(tenantId, unitId, owner, normalCategoryId, "Compra de arroz", 5000);
  await addEntry(tenantId, unitId, owner, normalCategoryId, "Compra de feijão", 3000);
  await addEntry(tenantId, unitId, owner, normalCategoryId, "Compra apagada", 1000, true);
  const payrollEntryId = await addEntry(
    tenantId,
    unitId,
    owner,
    payrollCategoryId,
    "Salario do Joao",
    123456,
  );
  await db.admin.query(
    `insert into entry_versions (id, tenant_id, entry_id, version, action, before, after, changed_by, channel)
     values ($1, $2, $3, 1, 'create', null, $4::jsonb, $5, 'web'),
            ($6, $2, $3, 2, 'update', $4::jsonb, $7::jsonb, $5, 'web')`,
    [
      uuidv7(),
      tenantId,
      payrollEntryId,
      JSON.stringify({
        description: "Salario",
        amountCents: 123456,
        categoryId: payrollCategoryId,
      }),
      owner,
      uuidv7(),
      JSON.stringify({
        description: "Salario do Joao",
        amountCents: 123456,
        categoryId: payrollCategoryId,
      }),
    ],
  );
  return {
    tenantId,
    unitId,
    owner,
    manager,
    managerPayroll,
    accountant,
    staff,
    payrollCategoryId,
    normalCategoryId,
    payrollEntryId,
  };
}

beforeEach(async () => {
  w = await buildWorld();
});

const FILTERS: EntryFilters = entryFiltersSchema.parse({ from: "2026-10-01", to: "2026-10-31" });

async function request(
  requestedBy: string,
  format: ExportFormat,
  content: ExportContent,
  over: { tenantId?: string; filters?: EntryFilters; unitChoice?: string } = {},
): Promise<string> {
  const id = uuidv7();
  await withTenant(appDb, over.tenantId ?? w.tenantId, (tx) =>
    exportsRepo.insert(tx, {
      id,
      tenantId: over.tenantId ?? w.tenantId,
      requestedBy,
      unitChoice:
        over.unitChoice ??
        (requestedBy === w.owner || requestedBy === w.accountant ? "all" : w.unitId),
      format,
      content,
      filters: over.filters ?? FILTERS,
      clientRequestId: uuidv7(),
    }),
  );
  return id;
}

function setup(over: { maxRows?: number } = {}) {
  const store = createInMemoryExportStore();
  const puts: string[] = [];
  const countingStore = {
    ...store,
    async put(key: string, bytes: Uint8Array) {
      puts.push(key);
      await store.put(key, bytes);
    },
  };
  const queue = new InMemoryQueue();
  const access = createPanelAccessStore(createDatabase(db.auth), appDb);
  const generate = createGenerateExport({
    appDb,
    access,
    store: countingStore,
    queue,
    clock,
    logger,
    ...(over.maxRows === undefined ? {} : { maxRows: over.maxRows }),
  });
  return { store, countingStore, puts, queue, generate };
}

const getRecord = (id: string) =>
  withTenant(appDb, w.tenantId, (tx) => exportsRepo.get(tx, id)).then(
    (r) => r as NonNullable<typeof r>,
  );

const auditActions = async (id: string) =>
  (
    await db.admin.query<{ action: string; metadata: Record<string, unknown> }>(
      "select action, metadata from audit_log where target = $1 order by created_at",
      [id],
    )
  ).rows;

/** Texto de todos os arquivos do pacote (xlsx é um zip de XML). */
function allText(bytes: Uint8Array): string {
  const files = unzipSync(bytes);
  return Object.values(files)
    .map((f) => strFromU8(f))
    .join("\n");
}

describe("generate-export: caminho feliz", () => {
  it("dono, XLSX de lançamentos: pronto, rowCount 3 (folha inclusa, lixeira fora) e chave .xlsx", async () => {
    const { generate, store, queue } = setup();
    const id = await request(w.owner, "xlsx", "entries");
    expect(await generate({ tenantId: w.tenantId, exportId: id })).toBe("done");
    const rec = await getRecord(id);
    expect(rec).toMatchObject({ status: "ready", rowCount: 3 });
    const key = exportFileKey(w.tenantId, id, "xlsx");
    expect(rec.fileKey).toBe(key);
    const bytes = await store.get(key);
    expect(bytes?.length).toBe(rec.fileSize);
    const text = allText(bytes as Uint8Array);
    expect(text).toContain("Compra de arroz");
    expect(text).toContain("Salario do Joao");
    expect(text).not.toContain("Compra apagada");
    const audit = await auditActions(id);
    expect(audit.map((a) => a.action)).toEqual(["export_ready"]);
    expect(audit[0]?.metadata).toEqual({ rowCount: 3 });
    expect(queue.jobs).toHaveLength(1);
    expect(queue.jobs[0]).toMatchObject({
      queue: DELETE_EXPORT_FILE_QUEUE,
      payload: { tenantId: w.tenantId, exportId: id },
    });
  });

  it("dono, CSV de lançamentos: BOM e ; e sem a lixeira", async () => {
    const { generate, store } = setup();
    const id = await request(w.owner, "csv", "entries");
    await generate({ tenantId: w.tenantId, exportId: id });
    const bytes = (await store.get(exportFileKey(w.tenantId, id, "csv"))) as Uint8Array;
    const text = strFromU8(bytes);
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(text).toContain(";");
    expect(text).not.toContain("Compra apagada");
    expect((await getRecord(id)).rowCount).toBe(3);
  });

  it("dono, XLSX completo: lixeira, coluna Situação e aba Histórico com a folha completa", async () => {
    const { generate, store } = setup();
    const id = await request(w.owner, "xlsx", "full");
    await generate({ tenantId: w.tenantId, exportId: id });
    const rec = await getRecord(id);
    expect(rec).toMatchObject({ status: "ready", rowCount: 4 });
    const text = allText((await store.get(exportFileKey(w.tenantId, id, "xlsx"))) as Uint8Array);
    expect(text).toContain("Compra apagada");
    expect(text).toContain("Excluído");
    expect(text).toContain("Lançamentos");
    expect(text).toContain("Histórico");
    expect(text).toContain("Salario do Joao");
    expect(text).not.toContain("(restrito)");
  });

  it("dono, CSV completo: zip com lancamentos.csv e historico.csv", async () => {
    const { generate, store } = setup();
    const id = await request(w.owner, "csv", "full");
    await generate({ tenantId: w.tenantId, exportId: id });
    const bytes = (await store.get(exportFileKey(w.tenantId, id, "zip"))) as Uint8Array;
    const files = unzipSync(bytes);
    expect(Object.keys(files).sort()).toEqual(["historico.csv", "lancamentos.csv"]);
    const lanc = strFromU8(files["lancamentos.csv"] as Uint8Array);
    const hist = strFromU8(files["historico.csv"] as Uint8Array);
    expect(lanc).toContain("Compra apagada");
    expect(hist).toContain("Salario do Joao");
    expect(hist).not.toContain("(restrito)");
    expect((await getRecord(id)).rowCount).toBe(4);
  });

  it("contador exporta os lançamentos com a folha", async () => {
    const { generate, store } = setup();
    const id = await request(w.accountant, "csv", "entries");
    expect(await generate({ tenantId: w.tenantId, exportId: id })).toBe("done");
    expect((await getRecord(id)).rowCount).toBe(3);
    const text = strFromU8((await store.get(exportFileKey(w.tenantId, id, "csv"))) as Uint8Array);
    expect(text).toContain("Salario do Joao");
  });

  it("gerente com VER_FOLHA exporta a folha", async () => {
    const { generate } = setup();
    const id = await request(w.managerPayroll, "csv", "entries");
    await generate({ tenantId: w.tenantId, exportId: id });
    expect((await getRecord(id)).rowCount).toBe(3);
  });
});

describe("generate-export: folha (RF06.R3, falha fechado)", () => {
  it("gerente sem VER_FOLHA: sem linha sensível no arquivo e rowCount não as conta (CSV e XLSX)", async () => {
    const { generate, store } = setup();
    for (const format of ["csv", "xlsx"] as const) {
      const id = await request(w.manager, format, "entries");
      expect(await generate({ tenantId: w.tenantId, exportId: id })).toBe("done");
      const rec = await getRecord(id);
      expect(rec).toMatchObject({ status: "ready", rowCount: 2 });
      const bytes = (await store.get(exportFileKey(w.tenantId, id, format))) as Uint8Array;
      const text = format === "csv" ? strFromU8(bytes) : allText(bytes);
      expect(text).toContain("Compra de arroz");
      expect(text).not.toContain("Salario");
      expect(text).not.toContain("Joao");
      expect(text).not.toContain("1234,56");
      expect(text).not.toContain("1234.56");
      expect(text).not.toContain("Salários");
    }
  });

  it("gerente sem VER_FOLHA pedindo o COMPLETO falha com forbidden (só o dono)", async () => {
    const { generate, puts } = setup();
    const id = await request(w.manager, "csv", "full");
    expect(await generate({ tenantId: w.tenantId, exportId: id })).toBe("done");
    expect(await getRecord(id)).toMatchObject({ status: "failed", errorCode: "forbidden" });
    expect(puts).toEqual([]);
  });
});

describe("generate-export: o ator é recalculado na geração", () => {
  it("gerente perde EXPORTAR_DADOS entre o pedido e a geração: forbidden, nenhum put, export_failed", async () => {
    const { generate, puts, queue } = setup();
    const id = await request(w.manager, "csv", "entries");
    await db.admin.query(
      "update memberships set permissions = '[]'::jsonb where user_id = $1 and tenant_id = $2",
      [w.manager, w.tenantId],
    );
    expect(await generate({ tenantId: w.tenantId, exportId: id })).toBe("done");
    expect(await getRecord(id)).toMatchObject({ status: "failed", errorCode: "forbidden" });
    expect(puts).toEqual([]);
    expect(queue.jobs).toEqual([]);
    const audit = await auditActions(id);
    expect(audit.map((a) => a.action)).toEqual(["export_failed"]);
    expect(audit[0]?.metadata).toEqual({ errorCode: "forbidden" });
  });

  it("lançador não exporta", async () => {
    const { generate, puts } = setup();
    const id = await request(w.staff, "csv", "entries");
    await generate({ tenantId: w.tenantId, exportId: id });
    expect(await getRecord(id)).toMatchObject({ status: "failed", errorCode: "forbidden" });
    expect(puts).toEqual([]);
  });

  it("vínculo desativado depois do pedido: forbidden", async () => {
    const { generate, puts } = setup();
    const id = await request(w.owner, "csv", "entries");
    await db.admin.query("update memberships set status = 'deactivated' where user_id = $1", [
      w.owner,
    ]);
    await generate({ tenantId: w.tenantId, exportId: id });
    expect(await getRecord(id)).toMatchObject({ status: "failed", errorCode: "forbidden" });
    expect(puts).toEqual([]);
  });
});

describe("generate-export: idempotência e limites", () => {
  it("job repetido depois de ready devolve skipped, sem segundo put", async () => {
    const { generate, puts, queue } = setup();
    const id = await request(w.owner, "csv", "entries");
    expect(await generate({ tenantId: w.tenantId, exportId: id })).toBe("done");
    expect(await generate({ tenantId: w.tenantId, exportId: id })).toBe("skipped");
    expect(puts).toHaveLength(1);
    expect(queue.jobs).toHaveLength(1);
  });

  it("job repetido depois de failed devolve skipped", async () => {
    const { generate, puts } = setup();
    const id = await request(w.staff, "csv", "entries");
    await generate({ tenantId: w.tenantId, exportId: id });
    expect(await generate({ tenantId: w.tenantId, exportId: id })).toBe("skipped");
    expect(puts).toEqual([]);
  });

  it("retry de um pedido já generating continua e termina pronto", async () => {
    const { generate } = setup();
    const id = await request(w.owner, "csv", "entries");
    await withTenant(appDb, w.tenantId, (tx) => exportsRepo.markGenerating(tx, id));
    expect(await generate({ tenantId: w.tenantId, exportId: id })).toBe("done");
    expect((await getRecord(id)).status).toBe("ready");
  });

  it("maxRows injetado: acima do teto vira too_many_rows, sem put", async () => {
    const { generate, puts } = setup({ maxRows: 2 });
    const id = await request(w.owner, "csv", "entries");
    expect(await generate({ tenantId: w.tenantId, exportId: id })).toBe("done");
    expect(await getRecord(id)).toMatchObject({ status: "failed", errorCode: "too_many_rows" });
    expect(puts).toEqual([]);
    const audit = await auditActions(id);
    expect(audit.map((a) => a.action)).toEqual(["export_failed"]);
  });

  it("no teto exato (3 linhas, maxRows 3) gera normalmente", async () => {
    const { generate } = setup({ maxRows: 3 });
    const id = await request(w.owner, "csv", "entries");
    await generate({ tenantId: w.tenantId, exportId: id });
    expect((await getRecord(id)).status).toBe("ready");
  });

  it("payload com o tenantId de outra empresa não lê nem escreve nada", async () => {
    const other = await buildWorld();
    const { generate, puts, queue } = setup();
    const id = await request(w.owner, "csv", "entries");
    expect(await generate({ tenantId: other.tenantId, exportId: id })).toBe("skipped");
    expect(puts).toEqual([]);
    expect(queue.jobs).toEqual([]);
    expect((await getRecord(id)).status).toBe("queued");
  });

  it("payload inválido devolve skipped", async () => {
    const { generate, puts } = setup();
    expect(await generate({ tenantId: "x", exportId: "y" } as never)).toBe("skipped");
    expect(puts).toEqual([]);
  });

  it("falha inesperada: sobe o erro; na última tentativa vira failed/generation_failed sem a mensagem", async () => {
    const { generate, queue } = setup();
    const access = createPanelAccessStore(createDatabase(db.auth), appDb);
    const boom = createGenerateExport({
      appDb,
      access,
      store: {
        put: async () => {
          throw new Error("SEGREDO: select ... params Salario do Joao");
        },
        get: async () => null,
        delete: async () => {},
      },
      queue,
      clock,
      logger,
    });
    const id = await request(w.owner, "csv", "entries");
    await expect(
      boom({ tenantId: w.tenantId, exportId: id }, { retryCount: 0, retryLimit: 3 }),
    ).rejects.toThrow();
    expect((await getRecord(id)).status).toBe("generating");
    await expect(
      boom({ tenantId: w.tenantId, exportId: id }, { retryCount: 3, retryLimit: 3 }),
    ).rejects.toThrow();
    const rec = await getRecord(id);
    expect(rec).toMatchObject({ status: "failed", errorCode: "generation_failed" });
    const audit = await auditActions(id);
    expect(audit.map((a) => a.action)).toEqual(["export_failed"]);
    expect(JSON.stringify(audit)).not.toContain("SEGREDO");
    void generate;
  });
});

describe("generate-export: arquivo órfão na falha terminal", () => {
  it("put OK e enqueue falhando na última tentativa: failed/generation_failed e o store sem a chave", async () => {
    const { generate, store, queue } = setup();
    const id = await request(w.owner, "csv", "entries");
    queue.failWith = new Error("fila fora do ar");
    await expect(
      generate({ tenantId: w.tenantId, exportId: id }, { retryCount: 3, retryLimit: 3 }),
    ).rejects.toThrow();
    expect(await getRecord(id)).toMatchObject({ status: "failed", errorCode: "generation_failed" });
    expect(store.keys()).toEqual([]);
  });

  it("fora da última tentativa o arquivo fica (o retry sobrescreve)", async () => {
    const { generate, store, queue } = setup();
    const id = await request(w.owner, "csv", "entries");
    queue.failWith = new Error("fila fora do ar");
    await expect(
      generate({ tenantId: w.tenantId, exportId: id }, { retryCount: 0, retryLimit: 3 }),
    ).rejects.toThrow();
    expect(store.keys()).toHaveLength(1);
    expect((await getRecord(id)).status).toBe("generating");
  });

  it("o delete do arquivo que falha não mascara o erro original", async () => {
    const { store } = setup();
    const queue = new InMemoryQueue();
    queue.failWith = new Error("fila fora do ar");
    const generate = createGenerateExport({
      appDb,
      access: createPanelAccessStore(createDatabase(db.auth), appDb),
      store: {
        ...store,
        delete: async () => {
          throw new Error("disco cheio");
        },
      },
      queue,
      clock,
      logger,
    });
    const id = await request(w.owner, "csv", "entries");
    await expect(
      generate({ tenantId: w.tenantId, exportId: id }, { retryCount: 3, retryLimit: 3 }),
    ).rejects.toThrow("fila fora do ar");
    expect((await getRecord(id)).status).toBe("failed");
  });
});

describe("fail-stuck-export (consumidor da DLQ de generate-export)", () => {
  it("pedido preso em generating vira failed, audita uma vez e limpa o arquivo", async () => {
    const store = createInMemoryExportStore();
    const fail = createFailStuckExport({ appDb, store, logger });
    const id = await request(w.owner, "csv", "entries");
    await withTenant(appDb, w.tenantId, (tx) => exportsRepo.markGenerating(tx, id));
    const key = exportFileKey(w.tenantId, id, "csv");
    await store.put(key, new Uint8Array([1]));
    expect(await fail({ tenantId: w.tenantId, exportId: id })).toBe("done");
    expect(await getRecord(id)).toMatchObject({ status: "failed", errorCode: "generation_failed" });
    expect(store.keys()).toEqual([]);
    expect(await fail({ tenantId: w.tenantId, exportId: id })).toBe("skipped");
    const audit = await auditActions(id);
    expect(audit.map((a) => a.action)).toEqual(["export_failed"]);
    expect(audit[0]?.metadata).toEqual({ errorCode: "generation_failed" });
  });

  it("pedido ainda queued também falha; o COMPLETO em CSV limpa a chave .zip", async () => {
    const store = createInMemoryExportStore();
    const fail = createFailStuckExport({ appDb, store, logger });
    const id = await request(w.owner, "csv", "full");
    const key = exportFileKey(w.tenantId, id, "zip");
    await store.put(key, new Uint8Array([1]));
    expect(await fail({ tenantId: w.tenantId, exportId: id })).toBe("done");
    expect((await getRecord(id)).status).toBe("failed");
    expect(store.keys()).toEqual([]);
  });

  it("pedido ready, tenant de outra empresa e payload inválido não mudam nada", async () => {
    const { generate, store } = setup();
    const fail = createFailStuckExport({ appDb, store, logger });
    const id = await request(w.owner, "csv", "entries");
    await generate({ tenantId: w.tenantId, exportId: id });
    expect(await fail({ tenantId: w.tenantId, exportId: id })).toBe("skipped");
    expect((await getRecord(id)).status).toBe("ready");
    expect(store.keys()).toHaveLength(1);
    const other = await buildWorld();
    const id2 = await request(w.owner, "csv", "entries");
    expect(await fail({ tenantId: other.tenantId, exportId: id2 })).toBe("skipped");
    expect((await getRecord(id2)).status).toBe("queued");
    expect(await fail({ tenantId: "x" } as never)).toBe("skipped");
  });
});

describe("delete-export-file", () => {
  it("apaga a chave, marca file_deleted_at e o segundo job devolve skipped", async () => {
    const { generate, store } = setup();
    const id = await request(w.owner, "csv", "entries");
    await generate({ tenantId: w.tenantId, exportId: id });
    const key = exportFileKey(w.tenantId, id, "csv");
    expect(await store.get(key)).not.toBeNull();
    const del = createDeleteExportFile({ appDb, store, logger });
    expect(await del({ tenantId: w.tenantId, exportId: id })).toBe("done");
    expect(await store.get(key)).toBeNull();
    expect((await getRecord(id)).fileDeletedAt).not.toBeNull();
    expect(await del({ tenantId: w.tenantId, exportId: id })).toBe("skipped");
  });

  it("pedido sem arquivo (failed) ou de outra empresa devolve skipped", async () => {
    const { store } = setup();
    const del = createDeleteExportFile({ appDb, store, logger });
    const id = await request(w.owner, "csv", "entries");
    expect(await del({ tenantId: w.tenantId, exportId: id })).toBe("skipped");
    const other = await buildWorld();
    expect(await del({ tenantId: other.tenantId, exportId: id })).toBe("skipped");
  });
});

// ---------------------------------------------------------------------------------------------
// Aba "Imposto estimado" do XLSX (F12, RF39, desenho 6.5). Valores à mão, em reais na planilha.
// ---------------------------------------------------------------------------------------------

interface TaxSetting {
  validFrom: string;
  regime: string;
  enabled?: boolean;
  params?: Record<string, number>;
}

async function setTax(tenantId: string, rows: TaxSetting[]): Promise<void> {
  await db.admin.query("delete from tax_settings where tenant_id = $1", [tenantId]);
  for (const row of rows) {
    await db.admin.query(
      `insert into tax_settings (id, tenant_id, valid_from, enabled, regime, params)
       values ($1, $2, $3, $4, $5, $6::jsonb)`,
      [
        uuidv7(),
        tenantId,
        row.validFrom,
        row.enabled ?? true,
        row.regime,
        JSON.stringify(row.params ?? {}),
      ],
    );
  }
}

async function addRevenue(
  tenantId: string,
  unitId: string,
  createdBy: string,
  occurredOn: string,
  amountCents: number,
  deleted = false,
): Promise<void> {
  // Receita exige canal de venda (CHECK `entries_revenue_channel_check`).
  const found = await db.admin.query<{ id: string }>(
    "select id from sales_channels where tenant_id = $1 and name = 'Salão'",
    [tenantId],
  );
  let channelId = found.rows[0]?.id;
  if (channelId === undefined) {
    channelId = uuidv7();
    await db.admin.query(
      "insert into sales_channels (id, tenant_id, name) values ($1, $2, 'Salão')",
      [channelId, tenantId],
    );
  }
  await db.admin.query(
    `insert into entries (id, tenant_id, unit_id, type, occurred_on, paid_on, description, amount_cents,
       net_cents, sales_channel_id, created_by, deleted_at)
     values ($1, $2, $3, 'revenue', $4, $4, 'Vendas', $5, $5, $6, $7, $8)`,
    [
      uuidv7(),
      tenantId,
      unitId,
      occurredOn,
      amountCents,
      channelId,
      createdBy,
      deleted ? new Date("2026-10-20T10:00:00Z") : null,
    ],
  );
}

async function launchedTaxCategoryId(): Promise<string> {
  const found = await db.admin.query<{ id: string }>(
    "select id from categories where tenant_id is null and parent_id is null and name = 'Impostos sobre faturamento'",
  );
  if (found.rows[0] !== undefined) return found.rows[0].id;
  const id = uuidv7();
  await db.admin.query(
    `insert into categories (id, tenant_id, name, kind, dre_group)
     values ($1, null, 'Impostos sobre faturamento', 'deduction', 'deducoes')`,
    [id],
  );
  return id;
}

/** Imposto já pago: despesa de dedução na categoria do sistema ou em subcategoria da empresa. */
async function addLaunchedTax(
  tenantId: string,
  unitId: string,
  createdBy: string,
  occurredOn: string,
  amountCents: number,
  opts: { sensitive?: boolean; deleted?: boolean } = {},
): Promise<void> {
  const systemId = await launchedTaxCategoryId();
  let categoryId = systemId;
  if (opts.sensitive === true) {
    categoryId = uuidv7();
    await db.admin.query(
      `insert into categories (id, tenant_id, name, kind, dre_group, is_sensitive, parent_id)
       values ($1, $2, 'Imposto sigiloso', 'deduction', 'deducoes', true, $3)`,
      [categoryId, tenantId, systemId],
    );
  }
  await db.admin.query(
    `insert into entries (id, tenant_id, unit_id, type, occurred_on, paid_on, description, amount_cents,
       net_cents, category_id, created_by, deleted_at)
     values ($1, $2, $3, 'expense', $4, $4, 'Imposto pago', $5, $5, $6, $7, $8)`,
    [
      uuidv7(),
      tenantId,
      unitId,
      occurredOn,
      amountCents,
      categoryId,
      createdBy,
      opts.deleted === true ? new Date("2026-10-20T10:00:00Z") : null,
    ],
  );
}

const TAX_SHEET = "Imposto estimado";
const PRESUMIDO: TaxSetting = { validFrom: "2026-01-01", regime: "lucro_presumido" };

function filtersOf(from: string, to: string): EntryFilters {
  return entryFiltersSchema.parse({ from, to });
}

async function generateXlsx(
  who: string,
  over: { content?: ExportContent; filters?: EntryFilters } = {},
): Promise<Uint8Array> {
  const { generate, store } = setup();
  const id = await request(who, "xlsx", over.content ?? "entries", {
    ...(over.filters === undefined ? {} : { filters: over.filters }),
  });
  expect(await generate({ tenantId: w.tenantId, exportId: id })).toBe("done");
  expect(await getRecord(id)).toMatchObject({ status: "ready" });
  return (await store.get(exportFileKey(w.tenantId, id, "xlsx"))) as Uint8Array;
}

describe("generate-export: aba Imposto estimado (RF39)", () => {
  // Presumido, receita de R$ 10.000,00 em outubro: PIS 0,65% = 65,00; COFINS 3% = 300,00;
  // IRPJ (8% presumido x 15%) = 120,00; CSLL (12% presumido x 9%) = 108,00; total 593,00.
  // Setembro, R$ 5.000,00: 32,50 + 150,00 + 60,00 + 54,00 = 296,50. Novembro sem receita: 0.
  async function presumidoWorld() {
    await setTax(w.tenantId, [PRESUMIDO]);
    await addRevenue(w.tenantId, w.unitId, w.owner, "2026-09-10", 500_000);
    await addRevenue(w.tenantId, w.unitId, w.owner, "2026-10-10", 1_000_000);
    await addRevenue(w.tenantId, w.unitId, w.owner, "2026-10-12", 777_000, true);
    await addLaunchedTax(w.tenantId, w.unitId, w.owner, "2026-10-20", 5_000);
    await addLaunchedTax(w.tenantId, w.unitId, w.owner, "2026-10-21", 9_999, { deleted: true });
  }
  const QUARTER = filtersOf("2026-09-01", "2026-11-30");

  it("opção ligada: XLSX tem a aba 'Imposto estimado' com aviso na 1ª linha e uma linha por mês", async () => {
    await presumidoWorld();
    const bytes = await generateXlsx(w.owner, { filters: QUARTER });
    expect(sheetNames(bytes)).toEqual(["Lançamentos", TAX_SHEET]);
    const rows = readSheets(bytes)[TAX_SHEET] as string[][];
    expect(rows[0]?.[0]).toBe(TAX_DISCLAIMER);
    // aviso, cabeçalho e três meses (set, out e nov)
    expect(rows).toHaveLength(5);
    expect(rows.slice(2).map((r) => r[0])).toEqual(["09/2026", "10/2026", "11/2026"]);
  });

  it("colunas: Mês, Regime, componentes, Total estimado, Imposto lançado e Situação, com os valores à mão", async () => {
    await presumidoWorld();
    const rows = (
      readSheets(await generateXlsx(w.owner, { filters: QUARTER }))[TAX_SHEET] as string[][]
    ).map((r) => Array.from({ length: 9 }, (_, i) => r[i] ?? ""));
    expect(rows[1]).toEqual([
      "Mês",
      "Regime",
      "PIS",
      "COFINS",
      "IRPJ",
      "CSLL",
      "Total estimado",
      "Imposto lançado",
      "Situação",
    ]);
    expect(rows[2]).toEqual([
      "09/2026",
      "Lucro Presumido",
      "32.5",
      "150",
      "60",
      "54",
      "296.5",
      "0",
      "",
    ]);
    // Outubro: a receita e o imposto lançado apagados ficam de fora.
    expect(rows[3]).toEqual([
      "10/2026",
      "Lucro Presumido",
      "65",
      "300",
      "120",
      "108",
      "593",
      "50",
      "",
    ]);
    // Mês sem receita: estimativa 0 (não vazia), situação vazia.
    expect(rows[4]).toEqual(["11/2026", "Lucro Presumido", "0", "0", "0", "0", "0", "0", ""]);
  });

  it("opção desligada (ou sem configuração): sem a aba", async () => {
    await presumidoWorld();
    expect(sheetNames(await generateXlsx(w.owner, { filters: QUARTER }))).toContain(TAX_SHEET);
    await setTax(w.tenantId, [
      { ...PRESUMIDO, validFrom: "2026-01-01" },
      { ...PRESUMIDO, validFrom: "2026-10-01", enabled: false },
    ]);
    expect(sheetNames(await generateXlsx(w.owner, { filters: QUARTER }))).toEqual(["Lançamentos"]);
    await setTax(w.tenantId, []);
    expect(sheetNames(await generateXlsx(w.owner, { filters: QUARTER }))).toEqual(["Lançamentos"]);
  });

  it("CSV e ZIP do completo inalterados com a opção ligada; o XLSX completo ganha a aba por último", async () => {
    await presumidoWorld();
    const { generate, store } = setup();
    const bytesOf = async (format: ExportFormat, content: ExportContent, ext: "csv" | "zip") => {
      const id = await request(w.owner, format, content, { filters: QUARTER });
      await generate({ tenantId: w.tenantId, exportId: id });
      return (await store.get(exportFileKey(w.tenantId, id, ext))) as Uint8Array;
    };
    const csvOn = await bytesOf("csv", "entries", "csv");
    const zipOn = unzipSync(await bytesOf("csv", "full", "zip"));
    await setTax(w.tenantId, []);
    const csvOff = await bytesOf("csv", "entries", "csv");
    const zipOff = unzipSync(await bytesOf("csv", "full", "zip"));
    expect(csvOn).toEqual(csvOff);
    expect(strFromU8(csvOn)).not.toContain(TAX_DISCLAIMER);
    expect(Object.keys(zipOn).sort()).toEqual(["historico.csv", "lancamentos.csv"]);
    expect(zipOn["lancamentos.csv"]).toEqual(zipOff["lancamentos.csv"]);
    expect(zipOn["historico.csv"]).toEqual(zipOff["historico.csv"]);

    await setTax(w.tenantId, [PRESUMIDO]);
    expect(sheetNames(await generateXlsx(w.owner, { content: "full", filters: QUARTER }))).toEqual([
      "Lançamentos",
      "Histórico",
      TAX_SHEET,
    ]);
  });

  it("mês com issue mostra o motivo e o total vazio, não zero (MEI em jan/2027 sem regra)", async () => {
    await setTax(w.tenantId, [{ validFrom: "2026-06-01", regime: "mei" }]);
    await addLaunchedTax(w.tenantId, w.unitId, w.owner, "2027-01-15", 7_000);
    const rows = (
      readSheets(await generateXlsx(w.owner, { filters: filtersOf("2026-12-01", "2027-01-31") }))[
        TAX_SHEET
      ] as string[][]
    ).map((r) => Array.from({ length: 6 }, (_, i) => r[i] ?? ""));
    expect(rows[1]).toEqual([
      "Mês",
      "Regime",
      "DAS",
      "Total estimado",
      "Imposto lançado",
      "Situação",
    ]);
    // MEI 2026: DAS fixo de R$ 82,05, mesmo sem receita.
    expect(rows[2]).toEqual(["12/2026", "MEI", "82.05", "82.05", "0", ""]);
    // 2027 não tem regra: motivo escrito, total e componente vazios (nunca 0), lançado preservado.
    expect(rows[3]).toEqual(["01/2027", "", "", "", "70", "Sem regra de cálculo"]);
  });

  it("parâmetro ausente (Simples sem histórico nem RBT12 informado) vira o motivo, não zero", async () => {
    await setTax(w.tenantId, [{ validFrom: "2026-01-01", regime: "simples_nacional" }]);
    await addRevenue(w.tenantId, w.unitId, w.owner, "2026-10-10", 1_000_000);
    const rows = readSheets(await generateXlsx(w.owner))[TAX_SHEET] as string[][];
    expect(rows[1]).toEqual(["Mês", "Regime", "Total estimado", "Imposto lançado", "Situação"]);
    expect(rows[2]).toEqual(["10/2026", "", "", "0", "Parâmetro ausente"]);
  });

  describe("gerente exporta a estimativa só do recorte dele", () => {
    // Simples com RBT12 informado (histórico incompleto). O RBT12 é da empresa e nunca vai ao arquivo.
    const RBT12_CENTS = 12_345_678;
    let unit2: string;

    beforeEach(async () => {
      unit2 = uuidv7();
      await db.admin.query("insert into units (id, tenant_id, name) values ($1, $2, 'Filial')", [
        unit2,
        w.tenantId,
      ]);
      await setTax(w.tenantId, [
        {
          validFrom: "2026-01-01",
          regime: "simples_nacional",
          params: { rbt12Cents: RBT12_CENTS },
        },
      ]);
      // Matriz R$ 10.000,00 e Filial R$ 5.000,00; faixa de 4,00%.
      await addRevenue(w.tenantId, w.unitId, w.owner, "2026-10-10", 1_000_000);
      await addRevenue(w.tenantId, unit2, w.owner, "2026-10-11", 500_000);
      await addLaunchedTax(w.tenantId, w.unitId, w.owner, "2026-10-20", 5_000);
      await addLaunchedTax(w.tenantId, unit2, w.owner, "2026-10-21", 3_000);
      await addLaunchedTax(w.tenantId, w.unitId, w.owner, "2026-10-22", 4_444, { sensitive: true });
    });

    const component = "Simples Nacional (Anexo I)";

    it("dono: empresa inteira e imposto lançado completo; sem o RBT12 no arquivo", async () => {
      const bytes = await generateXlsx(w.owner);
      const rows = readSheets(bytes)[TAX_SHEET] as string[][];
      expect(rows[1]).toEqual([
        "Mês",
        "Regime",
        component,
        "Total estimado",
        "Imposto lançado",
        "Situação",
      ]);
      // 4% de R$ 15.000,00 = 600,00; lançado 50,00 + 30,00 + 44,44.
      expect(rows[2]).toEqual(["10/2026", "Simples Nacional", "600", "600", "124.44"]);
      const text = allText(bytes);
      expect(text).not.toContain("12345678");
      expect(text).not.toContain("123456.78");
    });

    it("gerente sem VER_FOLHA, só na Matriz: receita e imposto lançado do recorte, sem o sensível e sem o RBT12", async () => {
      const bytes = await generateXlsx(w.manager);
      const rows = readSheets(bytes)[TAX_SHEET] as string[][];
      // 4% de R$ 10.000,00 = 400,00; lançado só a Matriz e sem a subcategoria sensível.
      expect(rows[2]).toEqual(["10/2026", "Simples Nacional", "400", "400", "50"]);
      const text = allText(bytes);
      expect(text).not.toContain("12345678");
      expect(text).not.toContain("123456.78");
      expect(text).not.toContain("Imposto sigiloso");
      expect(text).not.toContain("44.44");
    });

    it("gerente com VER_FOLHA, só na Matriz: o lançado sensível da Matriz entra, a Filial não", async () => {
      const rows = readSheets(await generateXlsx(w.managerPayroll))[TAX_SHEET] as string[][];
      expect(rows[2]).toEqual(["10/2026", "Simples Nacional", "400", "400", "94.44"]);
    });

    it("contador (todas as unidades, sem escrita) recebe a aba da empresa inteira", async () => {
      const rows = readSheets(await generateXlsx(w.accountant))[TAX_SHEET] as string[][];
      expect(rows[2]).toEqual(["10/2026", "Simples Nacional", "600", "600", "124.44"]);
    });

    // A aba usa o MESMO recorte do pedido: o dono (todas as unidades) pede só a Filial. Estimativa
    // de 4% sobre R$ 5.000,00 = 200,00 e lançado só da Filial (30,00), não o total da empresa.
    it("dono com o filtro de unidade (filters.unitIds) na Filial: a aba traz só a Filial", async () => {
      const filters = entryFiltersSchema.parse({
        from: "2026-10-01",
        to: "2026-10-31",
        unitIds: [unit2],
      });
      const bytes = await generateXlsx(w.owner, { filters });
      const rows = readSheets(bytes)[TAX_SHEET] as string[][];
      expect(rows[2]).toEqual(["10/2026", "Simples Nacional", "200", "200", "30"]);
      const text = allText(bytes);
      expect(text).not.toContain("12345678");
      expect(text).not.toContain("123456.78");
    });

    it("dono com a unidade escolhida no pedido (unitChoice) na Filial: a aba traz só a Filial", async () => {
      const { generate, store } = setup();
      const id = await request(w.owner, "xlsx", "entries", { unitChoice: unit2 });
      expect(await generate({ tenantId: w.tenantId, exportId: id })).toBe("done");
      expect(await getRecord(id)).toMatchObject({ status: "ready" });
      const bytes = (await store.get(exportFileKey(w.tenantId, id, "xlsx"))) as Uint8Array;
      const rows = readSheets(bytes)[TAX_SHEET] as string[][];
      expect(rows[2]).toEqual(["10/2026", "Simples Nacional", "200", "200", "30"]);
    });
  });

  it("duas empresas: a outra empresa não entra na estimativa nem no lançado", async () => {
    await presumidoWorld();
    const other = await buildWorld();
    await setTax(other.tenantId, [PRESUMIDO]);
    await addRevenue(other.tenantId, other.unitId, other.owner, "2026-10-10", 2_000_000);
    await addLaunchedTax(other.tenantId, other.unitId, other.owner, "2026-10-20", 8_888);
    const rows = readSheets(await generateXlsx(w.owner))[TAX_SHEET] as string[][];
    expect(rows[2]?.slice(0, 2)).toEqual(["10/2026", "Lucro Presumido"]);
    expect(rows[2]?.slice(2, 8)).toEqual(["65", "300", "120", "108", "593", "50"]);
    // Nada da outra empresa (receita de R$ 20.000,00 daria 1186 de total; lançado 88,88).
    const text = allText(await generateXlsx(w.owner));
    expect(text).not.toContain("<v>1186</v>");
    expect(text).not.toContain("88.88");
    // Mexer na configuração da outra empresa não muda o arquivo desta.
    await setTax(other.tenantId, []);
    const again = readSheets(await generateXlsx(w.owner))[TAX_SHEET] as string[][];
    expect(again[2]?.slice(2, 8)).toEqual(["65", "300", "120", "108", "593", "50"]);
  });

  // Mês parcial: a receita e o lançado são só dos dias do filtro (15/10 a 10/11), como no dashboard.
  it("mês parcial (Presumido, 15/10 a 10/11): só a receita e o imposto lançado dos dias dentro do filtro", async () => {
    await setTax(w.tenantId, [PRESUMIDO]);
    await addRevenue(w.tenantId, w.unitId, w.owner, "2026-10-10", 1_000_000); // antes do filtro
    await addRevenue(w.tenantId, w.unitId, w.owner, "2026-10-20", 500_000);
    await addRevenue(w.tenantId, w.unitId, w.owner, "2026-11-05", 200_000);
    await addRevenue(w.tenantId, w.unitId, w.owner, "2026-11-15", 900_000); // depois do filtro
    await addLaunchedTax(w.tenantId, w.unitId, w.owner, "2026-10-10", 1_000); // fora
    await addLaunchedTax(w.tenantId, w.unitId, w.owner, "2026-10-20", 2_000);
    await addLaunchedTax(w.tenantId, w.unitId, w.owner, "2026-11-05", 400);
    await addLaunchedTax(w.tenantId, w.unitId, w.owner, "2026-11-20", 700); // fora
    const rows = readSheets(
      await generateXlsx(w.owner, { filters: filtersOf("2026-10-15", "2026-11-10") }),
    )[TAX_SHEET] as string[][];
    // Outubro: R$ 5.000,00 (32,50 + 150,00 + 60,00 + 54,00). Novembro: R$ 2.000,00 (13,00 + 60,00 + 24,00 + 21,60).
    expect(rows.slice(2)).toEqual([
      ["10/2026", "Lucro Presumido", "32.5", "150", "60", "54", "296.5", "20"],
      ["11/2026", "Lucro Presumido", "13", "60", "24", "21.6", "118.6", "4"],
    ]);
  });

  it("mês parcial (MEI, 15/10 a 10/11): o DAS fixo vale o mês inteiro nas duas linhas", async () => {
    await setTax(w.tenantId, [{ validFrom: "2026-01-01", regime: "mei" }]);
    await addRevenue(w.tenantId, w.unitId, w.owner, "2026-10-20", 500_000);
    const rows = readSheets(
      await generateXlsx(w.owner, { filters: filtersOf("2026-10-15", "2026-11-10") }),
    )[TAX_SHEET] as string[][];
    expect(rows[1]).toEqual([
      "Mês",
      "Regime",
      "DAS",
      "Total estimado",
      "Imposto lançado",
      "Situação",
    ]);
    expect(rows.slice(2)).toEqual([
      ["10/2026", "MEI", "82.05", "82.05", "0"],
      ["11/2026", "MEI", "82.05", "82.05", "0"],
    ]);
  });

  it("troca de regime no período (Simples até set., Presumido desde out.): cada linha com o seu regime e as colunas dos dois", async () => {
    await setTax(w.tenantId, [
      { validFrom: "2026-01-01", regime: "simples_nacional", params: { rbt12Cents: 12_345_678 } },
      { validFrom: "2026-10-01", regime: "lucro_presumido" },
    ]);
    await addRevenue(w.tenantId, w.unitId, w.owner, "2026-09-10", 500_000);
    await addRevenue(w.tenantId, w.unitId, w.owner, "2026-10-10", 1_000_000);
    const rows = (
      readSheets(await generateXlsx(w.owner, { filters: filtersOf("2026-09-01", "2026-10-31") }))[
        TAX_SHEET
      ] as string[][]
    ).map((r) => Array.from({ length: 10 }, (_, i) => r[i] ?? ""));
    expect(rows[1]).toEqual([
      "Mês",
      "Regime",
      "Simples Nacional (Anexo I)",
      "PIS",
      "COFINS",
      "IRPJ",
      "CSLL",
      "Total estimado",
      "Imposto lançado",
      "Situação",
    ]);
    // Setembro (Simples, 4% de R$ 5.000,00) não tem PIS, COFINS, IRPJ e CSLL; outubro não tem o Simples.
    expect(rows[2]).toEqual(["09/2026", "Simples Nacional", "200", "", "", "", "", "200", "0", ""]);
    expect(rows[3]).toEqual([
      "10/2026",
      "Lucro Presumido",
      "",
      "65",
      "300",
      "120",
      "108",
      "593",
      "0",
      "",
    ]);
  });

  it("período acima de 24 meses nos filtros: o pedido falha (filtros inválidos), sem arquivo e sem aba", async () => {
    await presumidoWorld();
    const { generate, puts } = setup();
    const id = await request(w.owner, "xlsx", "entries", {
      filters: { from: "2024-01-01", to: "2026-12-31" } as EntryFilters,
    });
    await generate({ tenantId: w.tenantId, exportId: id });
    expect(await getRecord(id)).toMatchObject({ status: "failed", errorCode: "generation_failed" });
    expect(puts).toEqual([]);
  });
});

describe("loadTaxSheet (guardas da aba Imposto estimado)", () => {
  const taxDeps = () => ({ taxRepo: createTaxRepo(appDb), reportReader });
  const actorOf = (over: Partial<Actor>): Actor => ({
    role: "owner",
    permissions: [],
    units: "all",
    panelAccess: true,
    ...over,
  });
  const input = (actor: Actor, period = { from: "2026-10-01", to: "2026-10-31" }) => ({
    tenantId: w.tenantId,
    actor,
    activeUnitId: "all",
    requestedUnitIds: undefined,
    period,
  });

  it("ator sem report:view não recebe a aba, mesmo com a opção ligada", async () => {
    await setTax(w.tenantId, [PRESUMIDO]);
    await addRevenue(w.tenantId, w.unitId, w.owner, "2026-10-10", 1_000_000);
    // Nenhum papel real tem `export:data` sem `report:view`, e `PERMISSIONS_BY_ROLE` impede um ator
    // sintético com `EXPORTAR_DADOS` fora do gerente: usa o lançador (sem `report:view`).
    const staff = actorOf({ role: "staff", units: [w.unitId] });
    const sheet = await withTenant(appDb, w.tenantId, (tx) =>
      loadTaxSheet(tx, taxDeps(), input(staff)),
    );
    expect(sheet).toBeNull();
    // O mesmo pedido pelo dono devolve a aba (a opção está ligada).
    const owner = await withTenant(appDb, w.tenantId, (tx) =>
      loadTaxSheet(tx, taxDeps(), input(actorOf({}))),
    );
    expect(owner?.name).toBe(TAX_SHEET);
  });

  it("unidade fora do acesso derruba a aba (falha fechado)", async () => {
    await setTax(w.tenantId, [PRESUMIDO]);
    const manager = actorOf({ role: "manager", units: [w.unitId] });
    const sheet = await withTenant(appDb, w.tenantId, (tx) =>
      loadTaxSheet(tx, taxDeps(), { ...input(manager), requestedUnitIds: [uuidv7()] }),
    );
    expect(sheet).toBeNull();
  });

  it("período acima de 24 meses: só o aviso e a linha 'não calculada', sem número", async () => {
    await setTax(w.tenantId, [PRESUMIDO]);
    await addRevenue(w.tenantId, w.unitId, w.owner, "2026-10-10", 1_000_000);
    const sheet = await withTenant(appDb, w.tenantId, (tx) =>
      loadTaxSheet(tx, taxDeps(), input(actorOf({}), { from: "2024-01-01", to: "2026-12-31" })),
    );
    expect(sheet?.notice).toBe(TAX_DISCLAIMER);
    expect(sheet?.rows).toHaveLength(1);
    expect(sheet?.rows[0]).toMatchObject({
      totalCents: null,
      launchedCents: null,
      situation: "Período acima de 24 meses: estimativa não calculada",
    });
    expect(sheet?.rows[0]?.components).toEqual({});
  });

  it("opção ligada, mas nenhum mês dentro de um regime já iniciado: só o aviso", async () => {
    await setTax(w.tenantId, [{ validFrom: "2027-06-01", regime: "lucro_presumido" }]);
    const sheet = await withTenant(appDb, w.tenantId, (tx) =>
      loadTaxSheet(tx, taxDeps(), input(actorOf({}))),
    );
    expect(sheet?.notice).toBe(TAX_DISCLAIMER);
    expect(sheet?.rows).toEqual([]);
  });
});
