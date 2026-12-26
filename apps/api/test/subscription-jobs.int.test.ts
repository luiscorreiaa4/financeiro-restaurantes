import { readFileSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakeColumnMapper, createFakeItemCategorizer } from "@app/ai";
import { type Actor, decideAccountAction, effectiveAccount, type ImportViewer } from "@app/core";
import {
  createDatabase,
  createEntryStore,
  createFeeReapplyRepo,
  createImportRepo,
  createPanelAccessStore,
  type Database,
  type FeeReapplyRepo,
  seedSystemCategories,
  undoIn,
  uuidv7,
  withTenant,
} from "@app/db";
import type { PoolClient } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createLogger } from "../src/infra/logger";
import {
  createInMemoryMediaStore,
  createLocalMediaStore,
} from "../src/infra/media/local-media-store";
import {
  createRunFeeReapply,
  type RunFeeReapplyHooks,
} from "../src/modules/fee-reapply/run-fee-reapply";
import { createAnalyzeImport } from "../src/modules/imports/analyze-import";
import { type ApplyImportHooks, createApplyImport } from "../src/modules/imports/apply-import";
import { finishPanelNfe } from "../src/modules/imports/register-panel-nfe";
import { createUndoImport } from "../src/modules/imports/undo-import";
import { type AuthHarness, START, seedTrial, startAuthHarness } from "./support/auth-harness";
import {
  csv,
  type ImportTenant,
  clock as importClock,
  importsWorld,
  MAPPING,
  ofx,
  seedImportTenant,
  withColumns,
} from "./support/imports-world";

const logger = createLogger("silent");
const NFE_XML = readFileSync(new URL("./fixtures/nfe/nfe-simples.xml", import.meta.url), "utf8");
const BASE_KEY = "35260112345678000190550010000001011100000010";
let noteSeq = 800;

function makeNfe(recipientCnpj?: string): { xml: string; key: string } {
  noteSeq += 1;
  const body = `${BASE_KEY.slice(0, 25)}${String(noteSeq).padStart(9, "0")}${BASE_KEY.slice(34, 43)}`;
  let sum = 0;
  let weight = 2;
  for (let i = body.length - 1; i >= 0; i -= 1) {
    sum += Number(body[i]) * weight;
    weight = weight === 9 ? 2 : weight + 1;
  }
  const rem = sum % 11;
  const dv = rem < 2 ? 0 : 11 - rem;
  const key = `${body}${dv}`;
  let xml = NFE_XML.replaceAll(BASE_KEY, key);
  if (recipientCnpj) {
    xml = xml.replace("<CNPJ>98765432000110</CNPJ>", `<CNPJ>${recipientCnpj}</CNPJ>`);
  }
  return { xml, key };
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function gate(at = 1) {
  const hit = deferred<void>();
  const go = deferred<void>();
  let n = 0;
  const pause = async () => {
    if (++n === at) {
      hit.resolve();
      await go.promise;
    }
  };
  return { pause, reached: hit.promise, open: () => go.resolve() };
}

const BY = "select 1 from pg_stat_activity where $1::int = any(pg_blocking_pids(pid))";
const SELF = "select 1 where cardinality(pg_blocking_pids($1::int)) > 0";

let h: AuthHarness;
let appDb: Database;

beforeAll(async () => {
  h = await startAuthHarness();
  await seedSystemCategories(createDatabase(h.db.admin));
  appDb = createDatabase(h.appPool);
}, 120_000);

beforeEach(() => h.reset());

afterAll(async () => {
  await h?.stop();
});

const admin = (sql: string, params: unknown[] = []) => h.db.admin.query(sql, params);
const pidOf = async (c: PoolClient) =>
  (await c.query("select pg_backend_pid() as p")).rows[0].p as number;
const waitLock = (sql: string, pid: number) =>
  expect
    .poll(async () => (await admin(sql, [pid])).rows.length, { timeout: 5000 })
    .toBeGreaterThan(0);

const footprint = (tenantId: string) =>
  Promise.all(
    ["entries", "entry_versions", "suppliers"].map(
      async (table) =>
        (await admin(`select * from ${table} where tenant_id = $1 order by id`, [tenantId])).rows,
    ),
  );

const rowsOf = async (tenantId: string, importId: string) =>
  (
    await admin(
      "select position, status, error_code, decision, match_entry_id, match_kind, match_flagged from import_rows where tenant_id = $1 and import_id = $2 order by position",
      [tenantId, importId],
    )
  ).rows;

const systemCategory = async (name: string): Promise<string> =>
  (await admin("select id from categories where tenant_id is null and name = $1", [name])).rows[0]
    .id;

async function setupCompany(name = "Orion") {
  const { email, userId } = await h.createUser();
  const {
    rows: [row],
  } = await admin(
    "select m.id as membership_id, m.tenant_id, u.id as unit_id from memberships m join units u on m.tenant_id = u.tenant_id where m.user_id = $1",
    [userId],
  );
  const tenantId = row.tenant_id as string;
  const unitId = row.unit_id as string;
  const membershipId = row.membership_id as string;
  await admin("update tenants set name = $2 where id = $1", [tenantId, name]);
  const session = await h.loginWithCode(email);
  const ctx = `${tenantId}.all`;
  const headers = {
    cookie: `${session}; __Secure-fr_ctx=${ctx}`,
    "x-context": ctx,
    origin: h.origin,
  };
  const call = (method: "GET" | "POST" | "PATCH", url: string, body?: unknown) =>
    h.app.inject({
      method,
      url,
      headers: {
        ...headers,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
    });
  const upload = (
    kind: string,
    uId: string,
    bytes: Uint8Array | string,
    options: { key?: string; fileName?: string } = {},
  ) =>
    h.app.inject({
      method: "POST",
      url: `/api/imports?kind=${kind}&unitId=${uId}&fileName=${encodeURIComponent(options.fileName ?? "planilha.csv")}`,
      headers: {
        ...headers,
        "content-type": "application/octet-stream",
        "x-client-request-id": options.key ?? crypto.randomUUID(),
      },
      payload: Buffer.from(bytes),
    });
  return { tenantId, unitId, membershipId, userId, email, session, ctx, call, upload };
}

async function seedFeeScenario() {
  const tenantId = uuidv7();
  const unitId = uuidv7();
  const ownerId = uuidv7();
  const salao = uuidv7();
  const pm = uuidv7();
  const now = new Date("2026-11-23T12:00:00Z");
  const clock = { now: () => now, today: () => "2026-11-23" };
  await admin("insert into tenants (id, name) values ($1, 'T')", [tenantId]);
  await seedTrial(h.db, tenantId, now);
  await admin("insert into units (id, tenant_id, name) values ($1, $2, 'Matriz')", [
    unitId,
    tenantId,
  ]);
  const phone = `+55119${String(70000000 + Math.floor(Math.random() * 9000000))}`;
  await admin("insert into users (id, name, phone_e164) values ($1, 'Dono', $2)", [ownerId, phone]);
  await admin(
    "insert into memberships (id, tenant_id, user_id, role, all_units) values ($1, $2, $3, 'owner', true)",
    [uuidv7(), tenantId, ownerId],
  );
  await admin(
    "insert into sales_channels (id, tenant_id, name, type, fee_percent_bp) values ($1, $2, 'Salão', 'dine_in', 0)",
    [salao, tenantId],
  );
  await admin(
    "insert into payment_methods (id, tenant_id, name, type, fee_percent_bp) values ($1, $2, 'Crédito', 'credit', 320)",
    [pm, tenantId],
  );
  const entryIds: string[] = [];
  for (let i = 0; i < 4; i += 1) {
    const id = uuidv7();
    entryIds.push(id);
    await admin(
      `insert into entries (id, tenant_id, unit_id, type, occurred_on, paid_on, description, amount_cents,
         fee_percent_bp, fee_cents, net_cents, payment_method_id, sales_channel_id, created_by)
       values ($1, $2, $3, 'revenue', '2026-10-10', '2026-10-10', 'venda', 10000, 0, 0, 10000, $4, $5, $6)`,
      [id, tenantId, unitId, pm, salao, ownerId],
    );
  }
  const repo: FeeReapplyRepo = createFeeReapplyRepo(appDb);
  const created = await repo.create(tenantId, {
    id: uuidv7(),
    createdBy: ownerId,
    targetKind: "payment_method",
    targetId: pm,
    from: "2026-10-01",
    to: "2026-10-31",
    clientRequestId: uuidv7(),
  });
  if (created.kind !== "created") throw new Error("esperava created");

  const runFee = (hooks?: RunFeeReapplyHooks) =>
    createRunFeeReapply({
      repo,
      store: createEntryStore(appDb),
      access: createPanelAccessStore(createDatabase(h.authPool), appDb, clock),
      clock,
      logger,
      batchSize: 2,
      hooks,
    })({ tenantId, reapplicationId: created.record.id });

  const feeRow = async () => {
    const rec = await repo.get(tenantId, created.record.id);
    return {
      status: rec?.status,
      errorCode: rec?.errorCode,
      progress: { matched: rec?.matched, updated: rec?.updated, skipped: rec?.skipped },
    };
  };

  return { tenantId, unitId, ownerId, pm, entryIds, id: created.record.id, repo, runFee, feeRow };
}

describe("B5 · exclusão delimitada de mídia órfã (memória e disco)", () => {
  it("remove chave própria e auxiliar .type, recusa chave de outra empresa ou path traversal", async () => {
    const tenantA = uuidv7();
    const tenantB = uuidv7();

    const mem = createInMemoryMediaStore();
    const aMem = await mem.put({
      tenantId: tenantA,
      bytes: new Uint8Array([1, 2]),
      contentType: "text/csv",
    });
    const bMem = await mem.put({
      tenantId: tenantB,
      bytes: new Uint8Array([3, 4]),
      contentType: "text/csv",
    });
    await expect(mem.delete({ tenantId: tenantA, key: bMem.key })).rejects.toThrow();
    await expect(
      mem.delete({ tenantId: tenantA, key: `${tenantA}/../${bMem.key}` }),
    ).rejects.toThrow();
    expect(await mem.get(bMem.key)).not.toBeNull();
    await mem.delete({ tenantId: tenantA, key: aMem.key });
    expect(await mem.get(aMem.key)).toBeNull();
    await expect(mem.delete({ tenantId: tenantA, key: aMem.key })).resolves.toBeUndefined();

    const dir = await mkdtemp(join(tmpdir(), "b5-media-"));
    try {
      const disk = createLocalMediaStore({ directory: dir, nodeEnv: "test" });
      const aDisk = await disk.put({
        tenantId: tenantA,
        bytes: new Uint8Array([5, 6]),
        contentType: "application/xml",
      });
      const bDisk = await disk.put({
        tenantId: tenantB,
        bytes: new Uint8Array([7, 8]),
        contentType: "application/xml",
      });
      await expect(disk.delete({ tenantId: tenantA, key: bDisk.key })).rejects.toThrow();
      await disk.delete({ tenantId: tenantA, key: aDisk.key });
      expect(await disk.get(aDisk.key)).toBeNull();
      expect(await readdir(join(dir, "store", tenantA))).toEqual([]);
      expect(await disk.get(bDisk.key)).not.toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("B5 · painel de importações sob trava da assinatura e limpeza de órfãos", () => {
  it("conta bloqueada barra upload antes do corpo (zero mídia gravada) e barra escrita em lote existente", async () => {
    const c = await setupCompany();
    const importId = uuidv7();
    await admin(
      `insert into imports (id, tenant_id, unit_id, kind, status, source, client_request_id,
         file_key, file_name, file_sha256, file_size, mapping, mapping_source, created_by)
       values ($1, $2, $3, 'spreadsheet_entries', 'awaiting_confirmation', 'web', $4, $5, 'a.csv', 'sha', 10, $6::jsonb, 'ai', $7)`,
      [
        importId,
        c.tenantId,
        c.unitId,
        crypto.randomUUID(),
        `${c.tenantId}/a.csv`,
        JSON.stringify(MAPPING),
        c.userId,
      ],
    );
    await admin("update tenants set status = 'read_only' where id = $1", [c.tenantId]);
    const filesBefore = h.media.files.size;

    const up = await c.upload(
      "spreadsheet_entries",
      c.unitId,
      "Data;Descrição;Valor\r\n01/11/2026;Gás;10,00",
    );
    expect([up.statusCode, up.json()]).toEqual([403, { code: "account_read_only" }]);
    expect(h.media.files.size).toBe(filesBefore);

    const mapRes = await c.call("PATCH", `/api/imports/${importId}/mapping`, {
      mapping: MAPPING,
      expectedVersion: 1,
    });
    expect([mapRes.statusCode, mapRes.json()]).toEqual([403, { code: "account_read_only" }]);

    const decRes = await c.call("PATCH", `/api/imports/${importId}/rows/1`, { decision: "skip" });
    expect([decRes.statusCode, decRes.json()]).toEqual([403, { code: "account_read_only" }]);

    const confRes = await c.call("POST", `/api/imports/${importId}/confirm`, {
      expectedVersion: 1,
    });
    expect([confRes.statusCode, confRes.json()]).toEqual([403, { code: "account_read_only" }]);

    const undoRes = await c.call("POST", `/api/imports/${importId}/undo`);
    expect([undoRes.statusCode, undoRes.json()]).toEqual([403, { code: "account_read_only" }]);
  });

  it("conta bloqueada entre leitura e commit da criação não cria lote e remove o arquivo órfão", async () => {
    const c = await setupCompany();
    const filesBefore = h.media.files.size;
    const lockConn = await h.db.admin.connect();
    try {
      await lockConn.query("begin");
      await lockConn.query("select 1 from subscriptions where tenant_id = $1 for update", [
        c.tenantId,
      ]);
      const pending = c.upload(
        "spreadsheet_entries",
        c.unitId,
        "Data;Descrição;Valor\r\n01/11/2026;Gás;10,00",
      );
      await waitLock(BY, await pidOf(lockConn));
      await lockConn.query("update tenants set status = 'read_only' where id = $1", [c.tenantId]);
      await lockConn.query("commit");
      const res = await pending;
      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual({ code: "account_read_only" });
    } finally {
      await lockConn.query("rollback");
      lockConn.release();
    }
    const { rows } = await admin("select id from imports where tenant_id = $1", [c.tenantId]);
    expect(rows).toHaveLength(0);
    expect(h.media.files.size).toBe(filesBefore);
  });

  it("sessão revogada entre leitura e commit da criação retorna 401 e remove o arquivo órfão", async () => {
    const c = await setupCompany();
    const filesBefore = h.media.files.size;
    const lockConn = await h.db.admin.connect();
    try {
      await lockConn.query("begin");
      await lockConn.query("select 1 from subscriptions where tenant_id = $1 for update", [
        c.tenantId,
      ]);
      const pending = c.upload(
        "spreadsheet_entries",
        c.unitId,
        "Data;Descrição;Valor\r\n01/11/2026;Gás;10,00",
      );
      await waitLock(BY, await pidOf(lockConn));
      await lockConn.query("delete from sessions where user_id = $1", [c.userId]);
      await lockConn.query("commit");
      const res = await pending;
      expect(res.statusCode).toBe(401);
    } finally {
      await lockConn.query("rollback");
      lockConn.release();
    }
    expect(
      (await admin("select id from imports where tenant_id = $1", [c.tenantId])).rows,
    ).toHaveLength(0);
    expect(h.media.files.size).toBe(filesBefore);
  });

  it("corrida pela mesma chave de upload devolve o vencedor e remove só o arquivo da tentativa rejeitada", async () => {
    const c = await setupCompany();
    const key = crypto.randomUUID();
    const filesBefore = h.media.files.size;
    const winnerId = uuidv7();
    const winnerStored = await h.media.put({
      tenantId: c.tenantId,
      bytes: new TextEncoder().encode("Data;Descrição;Valor\r\n01/11/2026;A;1,00"),
      contentType: "text/csv",
    });
    const lockConn = await h.db.admin.connect();
    try {
      await lockConn.query("begin");
      await lockConn.query(
        `insert into imports (id, tenant_id, unit_id, kind, status, source, client_request_id,
           file_key, file_name, file_sha256, file_size, created_by)
         values ($1, $2, $3, 'spreadsheet_entries', 'analyzing', 'web', $4, $5, 'planilha.csv', 'sha', 10, $6)`,
        [winnerId, c.tenantId, c.unitId, key, winnerStored.key, c.userId],
      );
      const pending = c.upload(
        "spreadsheet_entries",
        c.unitId,
        "Data;Descrição;Valor\r\n01/11/2026;B;2,00",
        { key },
      );
      await waitLock(BY, await pidOf(lockConn));
      await lockConn.query("commit");
      const res = await pending;
      expect(res.statusCode).toBe(200);
      expect(res.json().item.id).toBe(winnerId);
    } finally {
      await lockConn.query("rollback");
      lockConn.release();
    }
    expect(h.media.files.has(winnerStored.key)).toBe(true);
    expect(h.media.files.size).toBe(filesBefore + 1);
  });

  it("mudança de situação sob trava bloqueia mapeamento, decisão, confirmação e desfazer", async () => {
    const c = await setupCompany();
    const importId = uuidv7();
    await admin(
      `insert into imports (id, tenant_id, unit_id, kind, status, source, client_request_id,
         file_key, file_name, file_sha256, file_size, mapping, mapping_source, created_by)
       values ($1, $2, $3, 'spreadsheet_entries', 'awaiting_confirmation', 'web', $4, $5, 'a.csv', 'sha', 10, $6::jsonb, 'ai', $7)`,
      [
        importId,
        c.tenantId,
        c.unitId,
        crypto.randomUUID(),
        `${c.tenantId}/a.csv`,
        JSON.stringify(MAPPING),
        c.userId,
      ],
    );
    await admin(
      `insert into import_rows (id, tenant_id, import_id, position, cells, status, decision,
         occurred_on, description, amount_cents, direction)
       values ($1, $2, $3, 2, '["01/11/2026","Gás","10,00"]'::jsonb, 'ok', 'import', '2026-11-01', 'Gás', 1000, 'expense')`,
      [uuidv7(), c.tenantId, importId],
    );

    for (const op of [
      () =>
        c.call("PATCH", `/api/imports/${importId}/mapping`, {
          mapping: MAPPING,
          expectedVersion: 1,
        }),
      () => c.call("PATCH", `/api/imports/${importId}/rows/2`, { decision: "skip" }),
      () => c.call("POST", `/api/imports/${importId}/confirm`, { expectedVersion: 1 }),
    ]) {
      await admin("update tenants set status = 'active' where id = $1", [c.tenantId]);
      const lockConn = await h.db.admin.connect();
      try {
        await lockConn.query("begin");
        await lockConn.query("select 1 from subscriptions where tenant_id = $1 for update", [
          c.tenantId,
        ]);
        const pending = op();
        await waitLock(BY, await pidOf(lockConn));
        await lockConn.query("update tenants set status = 'read_only' where id = $1", [c.tenantId]);
        await lockConn.query("commit");
        const res = await pending;
        expect(res.statusCode).toBe(403);
        expect(res.json()).toEqual({ code: "account_read_only" });
      } finally {
        await lockConn.query("rollback");
        lockConn.release();
      }
    }
    const { rows } = await admin("select status, version from imports where id = $1", [importId]);
    expect(rows[0]).toEqual({ status: "awaiting_confirmation", version: 1 });
    expect((await rowsOf(c.tenantId, importId))[0]).toMatchObject({ decision: "import" });

    // Desfazer via HTTP sob trava da assinatura também bloqueia sem alterar o lote nem os lançamentos.
    await admin("update tenants set status = 'active' where id = $1", [c.tenantId]);
    await admin("update imports set status = 'completed', completed_at = now() where id = $1", [
      importId,
    ]);
    const entryId = uuidv7();
    await admin(
      `insert into entries (id, tenant_id, unit_id, import_id, position, type, occurred_on, paid_on,
         description, amount_cents, net_cents, created_by)
       values ($1, $2, $3, $4, 2, 'expense', '2026-11-01', '2026-11-01', 'Gás', 1000, 1000, $5)`,
      [entryId, c.tenantId, c.unitId, importId, c.userId],
    );
    const undoLock = await h.db.admin.connect();
    try {
      await undoLock.query("begin");
      const lockPid = await pidOf(undoLock);
      await undoLock.query("select 1 from subscriptions where tenant_id = $1 for update", [
        c.tenantId,
      ]);
      const pending = c.call("POST", `/api/imports/${importId}/undo`);
      await waitLock(BY, lockPid);
      await undoLock.query("update tenants set status = 'read_only' where id = $1", [c.tenantId]);
      await undoLock.query("commit");
      const res = await pending;
      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual({ code: "account_read_only" });
    } finally {
      await undoLock.query("rollback");
      undoLock.release();
    }
    expect(
      (await admin("select status from imports where id = $1", [importId])).rows[0].status,
    ).toBe("completed");
    expect(
      (await admin("select deleted_at from entries where id = $1", [entryId])).rows[0].deleted_at,
    ).toBeNull();
  });

  it("commit incerto com arquivo já referenciado por lote não remove o arquivo", async () => {
    const c = await setupCompany();
    const key = crypto.randomUUID();
    const first = await c.upload(
      "spreadsheet_entries",
      c.unitId,
      "Data;Descrição;Valor\r\n01/11/2026;Gás;10,00",
      { key },
    );
    expect(first.statusCode).toBe(202);
    const importId = first.json().item.id as string;
    const fileKey = (await admin("select file_key from imports where id = $1", [importId])).rows[0]
      .file_key as string;
    expect(h.media.files.has(fileKey)).toBe(true);

    // Simula reenvio com mesma chave enquanto a fila falha (erro pós-commit): o arquivo do lote
    // referenciado precisa continuar intacto no armazenamento.
    h.exports.failNext = true;
    const retry = await c.upload(
      "spreadsheet_entries",
      c.unitId,
      "Data;Descrição;Valor\r\n01/11/2026;Gás;10,00",
      { key },
    );
    expect(retry.statusCode).toBe(503);
    expect(h.media.files.has(fileKey)).toBe(true);
  });
});

describe("B5 · workers de importação sob corrida, revogação, IA medida e perda de folha", () => {
  it("análise nega antes de ler o arquivo quando conta está bloqueada; sem mídia nem IA", async () => {
    const t = await seedImportTenant(h.db);
    const w = importsWorld(h.db, { mappings: [MAPPING] });
    const record = await w.upload(t, csv(["Data;Descrição;Valor", "01/11/2026;Gás;10,00"]));
    await admin("update tenants set status = 'read_only' where id = $1", [t.tenantId]);

    let mediaReads = 0;
    const analyze = createAnalyzeImport({
      ...w.analyzeDeps,
      media: {
        async get(key) {
          mediaReads += 1;
          return w.media.get(key);
        },
      },
    });
    expect(await analyze({ tenantId: t.tenantId, importId: record.id })).toBe("done");
    expect(mediaReads).toBe(0);
    expect(w.mapper.calls).toHaveLength(0);
    expect(await w.read(t, record.id)).toMatchObject({
      status: "failed",
      error_code: "not_allowed",
    });
  });

  it("suspensão entre leitura/IA e saveAnalysis mede IA consumida, não salva linhas e troca de plano não promove trabalho recusado", async () => {
    const t = await seedImportTenant(h.db);
    const w = importsWorld(h.db, { mappings: [MAPPING] });
    const record = await w.upload(t, csv(["Data;Descrição;Valor", "01/11/2026;Gás;10,00"]));
    const job = { tenantId: t.tenantId, importId: record.id };

    const g = gate();
    const analyze = createAnalyzeImport({
      ...w.analyzeDeps,
      beforeSave: g.pause,
    });
    const run = analyze(job, { retryCount: 2, retryLimit: 2 });
    const L = await h.db.admin.connect();
    try {
      await g.reached;
      await L.query("begin");
      await L.query("select 1 from subscriptions where tenant_id = $1 for update", [t.tenantId]);
      await L.query("update tenants set status = 'read_only' where id = $1", [t.tenantId]);
      g.open();
      await waitLock(BY, await pidOf(L));
      await L.query("commit");
      expect(await run).toBe("done");
    } finally {
      g.open();
      await L.query("rollback");
      L.release();
      await run.catch(() => {});
    }

    expect(await rowsOf(t.tenantId, record.id)).toHaveLength(0);
    expect(await w.read(t, record.id)).toMatchObject({
      status: "failed",
      error_code: "not_allowed",
    });
    // Custo de IA já consumido antes da recusa continua medido (RNF08).
    const usage = await admin("select id from ai_usage where tenant_id = $1", [t.tenantId]);
    expect(usage.rows.length).toBeGreaterThan(0);

    // Troca posterior de plano / reativação da conta não promove trabalho recusado.
    await admin("update tenants set status = 'active', plan = 'essential' where id = $1", [
      t.tenantId,
    ]);
    expect(await w.analyze(job)).toBe("skipped");
    expect(await w.read(t, record.id)).toMatchObject({
      status: "failed",
      error_code: "not_allowed",
    });
  });

  async function seedApplyScenario(t: ImportTenant, withPayrollPerm = false) {
    if (withPayrollPerm) {
      await admin(
        "update memberships set permissions = '[\"VER_FOLHA\"]'::jsonb where tenant_id = $1 and user_id = $2",
        [t.tenantId, t.managerId],
      );
    }
    const w = importsWorld(h.db, {
      mappings: [withColumns({ salesChannel: 3 }, { direction: "all_revenue" })],
    });
    await w.runAll(t, csv(["Data;Descrição;Valor;Canal", "01/11/2026;Venda;100,00;iFood"]));
    const record = await w.upload(
      t,
      ofx([
        { fit: "A1", date: "20261101", amount: "77.01", memo: "REPASSE" },
        { fit: "B1", date: "20261101", amount: "-50.00", memo: "GAS" },
      ]),
      { kind: "bank_statement", fileName: "extrato.ofx", userId: t.managerId },
    );
    const job = { tenantId: t.tenantId, importId: record.id };
    await w.analyze(job);
    await w.confirm(t, record.id, t.managerId);
    return { w, record, job };
  }

  function applyWithHooks(hooks: ApplyImportHooks) {
    const imports = createImportRepo(appDb);
    const store = createEntryStore(appDb);
    const access = createPanelAccessStore(createDatabase(h.authPool), appDb, importClock);
    return createApplyImport({
      imports,
      store,
      access,
      clock: importClock,
      newId: uuidv7,
      logger,
      hooks,
    });
  }

  it("controle positivo: o mesmo OFX sem bloqueio concilia a venda próxima e cria lançamento com footprint não vazio", async () => {
    const t = await seedImportTenant(h.db);
    const { w, record, job } = await seedApplyScenario(t);
    const before = await footprint(t.tenantId);
    expect(await w.apply(job)).toBe("done");
    expect(await footprint(t.tenantId)).not.toEqual(before);
    expect(await w.read(t, record.id)).toMatchObject({ status: "completed", imported_count: 1 });
    const sale = (
      await admin("select flags from entries where tenant_id = $1 and description = 'Venda'", [
        t.tenantId,
      ])
    ).rows[0];
    expect(sale.flags).toContain("amount_to_review");
  });

  it.each(["suspend", "revoke_without_sub_lock"] as const)(
    "%s entre leitura e gravação na aplicação não aplica nada e encerra o lote",
    async (kind) => {
      const t = await seedImportTenant(h.db);
      const { w, record, job } = await seedApplyScenario(t);
      const before = await footprint(t.tenantId);
      const rowsBefore = await rowsOf(t.tenantId, record.id);
      const g = gate();
      const run = applyWithHooks({ afterRead: g.pause })(job, { retryCount: 2, retryLimit: 2 });
      const L = await h.db.admin.connect();
      try {
        await g.reached;
        await L.query("begin");
        if (kind === "suspend") {
          await L.query("select 1 from subscriptions where tenant_id = $1 for update", [
            t.tenantId,
          ]);
          await L.query("update tenants set status = 'read_only' where id = $1", [t.tenantId]);
        } else {
          // Revogação real trava apenas memberships (sem travar subscriptions):
          // accountAuthorityIn precisa serializar via FOR SHARE no vínculo.
          await L.query(
            "update memberships set status = 'deactivated', deactivated_at = now() where tenant_id = $1 and user_id = $2",
            [t.tenantId, t.managerId],
          );
        }
        g.open();
        await waitLock(BY, await pidOf(L));
        await L.query("commit");
        expect(await run).toBe("done");
      } finally {
        g.open();
        await L.query("rollback");
        L.release();
        await run.catch(() => {});
      }
      expect(await footprint(t.tenantId)).toEqual(before);
      expect(await rowsOf(t.tenantId, record.id)).toEqual(rowsBefore);
      expect(await w.read(t, record.id)).toMatchObject({
        status: "failed",
        error_code: "not_allowed",
      });
    },
  );

  it("perda de VER_FOLHA entre leitura e commit na aplicação recusa linha de folha, não cria fornecedor dela e solta conciliação de folha", async () => {
    const t = await seedImportTenant(h.db);
    await admin(
      "update memberships set permissions = '[\"VER_FOLHA\"]'::jsonb where tenant_id = $1 and user_id = $2",
      [t.tenantId, t.managerId],
    );
    const w = importsWorld(h.db, {
      mappings: [
        withColumns({ category: 3, supplier: 4 }),
        withColumns({ category: 3, supplier: 4 }),
      ],
    });
    const record = await w.upload(
      t,
      csv([
        "Data;Descrição;Valor;Categoria;Fornecedor",
        "04/11/2026;Maria;2000,00;Salários;RH Exclusivo",
        "04/11/2026;Arroz;15,00;Mercearia;Atacadão",
      ]),
      { userId: t.managerId },
    );
    const job = { tenantId: t.tenantId, importId: record.id };
    await w.analyze(job);
    await w.confirm(t, record.id, t.managerId);

    const g = gate();
    const run = applyWithHooks({ afterRead: g.pause })(job);
    const L = await h.db.admin.connect();
    try {
      await g.reached;
      await L.query("begin");
      await L.query(
        "update memberships set permissions = '[]'::jsonb where tenant_id = $1 and user_id = $2",
        [t.tenantId, t.managerId],
      );
      g.open();
      await waitLock(BY, await pidOf(L));
      await L.query("commit");
      expect(await run).toBe("done");
    } finally {
      g.open();
      await L.query("rollback");
      L.release();
      await run.catch(() => {});
    }

    const saved = (await admin("select description from entries where import_id = $1", [record.id]))
      .rows;
    expect(saved).toEqual([{ description: "Arroz" }]);
    const sup = (
      await admin("select name from suppliers where tenant_id = $1 order by name", [t.tenantId])
    ).rows;
    expect(sup).toEqual([{ name: "Atacadão" }]);
    expect(await rowsOf(t.tenantId, record.id)).toMatchObject([
      { position: 2, status: "error", error_code: "category_not_allowed" },
      { position: 3, status: "ok" },
    ]);

    // Também em extrato bancário: conciliação com lançamento de folha é solta (match_lost) ao perder VER_FOLHA.
    const t2 = await seedImportTenant(h.db);
    await admin(
      "update memberships set permissions = '[\"VER_FOLHA\"]'::jsonb where tenant_id = $1 and user_id = $2",
      [t2.tenantId, t2.managerId],
    );
    const w2 = importsWorld(h.db, { mappings: [withColumns({ category: 3 })] });
    await w2.runAll(
      t2,
      csv(["Data;Descrição;Valor;Categoria", "01/11/2026;Maria;2000,00;Salários"]),
    );
    const bank = await w2.upload(
      t2,
      ofx([{ fit: "S1", date: "20261101", amount: "-2000.01", memo: "SALARIO" }]),
      { kind: "bank_statement", fileName: "extrato.ofx", userId: t2.managerId },
    );
    const bankJob = { tenantId: t2.tenantId, importId: bank.id };
    await w2.analyze(bankJob);
    await w2.confirm(t2, bank.id, t2.managerId);

    const g2 = gate();
    const run2 = applyWithHooks({ afterRead: g2.pause })(bankJob);
    const L2 = await h.db.admin.connect();
    try {
      await g2.reached;
      await L2.query("begin");
      const l2Pid = await pidOf(L2);
      await L2.query(
        "update memberships set permissions = '[]'::jsonb where tenant_id = $1 and user_id = $2",
        [t2.tenantId, t2.managerId],
      );
      g2.open();
      await waitLock(BY, l2Pid);
      await L2.query("commit");
      expect(await run2).toBe("done");
    } finally {
      g2.open();
      await L2.query("rollback");
      L2.release();
      await run2.catch(() => {});
    }
    expect(await rowsOf(t2.tenantId, bank.id)).toMatchObject([
      { position: 1, status: "error", error_code: "match_lost", match_entry_id: null },
    ]);
    const salary = (
      await admin("select flags from entries where tenant_id = $1 and description = 'Maria'", [
        t2.tenantId,
      ])
    ).rows[0];
    expect(salary.flags).not.toContain("amount_to_review");
  });

  it("gerente que perde VER_FOLHA antes do commit do undoIn tem o lote inteiro recusado e flag do conciliado preservada", async () => {
    const t = await seedImportTenant(h.db);
    await admin(
      "update memberships set permissions = '[\"VER_FOLHA\"]'::jsonb where tenant_id = $1 and user_id = $2",
      [t.tenantId, t.managerId],
    );
    const w = importsWorld(h.db, { mappings: [withColumns({ category: 3 })] });
    await w.runAll(t, csv(["Data;Descrição;Valor;Categoria", "01/11/2026;Maria;2000,00;Salários"]));
    const bank = await w.upload(
      t,
      ofx([
        { fit: "P1", date: "20261101", amount: "-2000.01", memo: "SALARIO" },
        { fit: "P2", date: "20261101", amount: "-30.00", memo: "GELO" },
      ]),
      { kind: "bank_statement", fileName: "extrato.ofx", userId: t.managerId },
    );
    const job = { tenantId: t.tenantId, importId: bank.id };
    await w.analyze(job);
    await w.confirm(t, bank.id, t.managerId);
    await w.apply(job);

    await admin(
      "update memberships set permissions = '[]'::jsonb where tenant_id = $1 and user_id = $2",
      [t.tenantId, t.managerId],
    );
    const staleViewer: ImportViewer = {
      userId: t.managerId,
      actor: {
        role: "manager",
        permissions: ["VER_FOLHA"],
        units: [t.unitId],
        panelAccess: true,
      },
    };
    const outcome = await withTenant(appDb, t.tenantId, (tx) =>
      undoIn(tx, {
        tenantId: t.tenantId,
        importId: bank.id,
        viewer: staleViewer,
        now: importClock.now(),
      }),
    );
    expect(outcome).toEqual({ ok: false, code: "import_has_restricted" });
    expect(await w.read(t, bank.id)).toMatchObject({ status: "completed" });
    const salaryEntry = (
      await admin(
        "select flags, deleted_at from entries where tenant_id = $1 and description = 'Maria'",
        [t.tenantId],
      )
    ).rows[0];
    expect(salaryEntry.flags).toContain("amount_to_review");
    expect(salaryEntry.deleted_at).toBeNull();
    const createdEntry = (
      await admin("select deleted_at from entries where import_id = $1", [bank.id])
    ).rows[0];
    expect(createdEntry.deleted_at).toBeNull();
  });

  it("desfazer atômico repete em conflito de versão, respeita prazo de 30 dias e barra conta bloqueada", async () => {
    const t = await seedImportTenant(h.db);
    const w = importsWorld(h.db, { mappings: [MAPPING] });
    const { record } = await w.runAll(
      t,
      csv(["Data;Descrição;Valor", "01/11/2026;A;10,00", "01/11/2026;B;20,00"]),
    );
    const ownerViewer: ImportViewer = {
      userId: t.ownerId,
      actor: { role: "owner", permissions: [], units: "all", panelAccess: true },
    };
    let attempts = 0;
    const realImports = createImportRepo(appDb);
    const undo = createUndoImport({
      imports: {
        ...realImports,
        async undo(input) {
          attempts += 1;
          if (attempts === 1) return { ok: false, code: "conflict" };
          if (!realImports.undo) throw new Error("undo ausente");
          return realImports.undo(input);
        },
      },
      store: createEntryStore(appDb),
      clock: importClock,
    });
    expect(await undo({ tenantId: t.tenantId, importId: record.id, viewer: ownerViewer })).toEqual({
      ok: true,
      value: { removed: 2 },
    });
    expect(attempts).toBe(2);
    expect(await w.read(t, record.id)).toMatchObject({ status: "undone" });

    // Conta bloqueada na transação do undoIn recusa sem tocar nos lançamentos.
    const t2 = await seedImportTenant(h.db);
    const w2 = importsWorld(h.db, { mappings: [MAPPING] });
    const { record: r2 } = await w2.runAll(t2, csv(["Data;Descrição;Valor", "01/11/2026;C;10,00"]));
    await admin("update tenants set status = 'read_only' where id = $1", [t2.tenantId]);
    await expect(
      withTenant(appDb, t2.tenantId, (tx) =>
        undoIn(tx, {
          tenantId: t2.tenantId,
          importId: r2.id,
          viewer: {
            userId: t2.ownerId,
            actor: { role: "owner", permissions: [], units: "all", panelAccess: true },
          },
          now: importClock.now(),
        }),
      ),
    ).rejects.toThrow();
    expect(await w2.read(t2, r2.id)).toMatchObject({ status: "completed" });
    expect(
      (await admin("select deleted_at from entries where import_id = $1", [r2.id])).rows[0]
        .deleted_at,
    ).toBeNull();
  });
});

describe("B5 · XML de NF-e direto: recuperação vs nova criação bloqueada e unidade por CNPJ", () => {
  it("recupera e conclui lote XML com lançamento já gravado mesmo após conta bloqueada", async () => {
    const c = await setupCompany();
    const note = makeNfe();
    const first = await c.upload("nfe_xml", c.unitId, note.xml, { fileName: "nota.xml" });
    expect(first.statusCode, first.body).toBe(201);
    const importId = first.json().item.id as string;
    const importedCount = first.json().item.importedCount as number;
    expect(importedCount).toBeGreaterThan(0);

    // Simula queda entre store.register e a conclusão do lote, seguida de bloqueio da conta.
    await admin("update imports set status = 'importing', completed_at = null where id = $1", [
      importId,
    ]);
    await admin("update tenants set status = 'read_only' where id = $1", [c.tenantId]);

    const imports = createImportRepo(appDb);
    const record = await imports.findRecord(c.tenantId, importId);
    if (!record) throw new Error("lote não encontrado");
    const outcome = await finishPanelNfe(
      {
        imports,
        store: createEntryStore(appDb),
        media: h.media,
        appDb,
        itemCategorizer: null,
        clock: { now: () => START, today: () => "2026-11-09" },
        newId: uuidv7,
      },
      {
        record,
        viewer: {
          userId: c.userId,
          actor: { role: "owner", permissions: [], units: "all", panelAccess: true },
        },
      },
    );
    expect(outcome).toEqual({ kind: "completed", missingCnpj: false });
    expect(
      (await admin("select status, imported_count from imports where id = $1", [importId])).rows[0],
    ).toEqual({ status: "completed", imported_count: importedCount });
    expect(
      (await admin("select id from entries where import_id = $1", [importId])).rows,
    ).toHaveLength(importedCount);
  });

  it("conta bloqueada depois da criação do lote XML barra nova gravação, mede IA e marca failed", async () => {
    const c = await setupCompany();
    const note = makeNfe();
    const stored = await h.media.put({
      tenantId: c.tenantId,
      bytes: new TextEncoder().encode(note.xml),
      contentType: "application/xml",
    });
    const importId = uuidv7();
    await admin(
      `insert into imports (id, tenant_id, unit_id, kind, status, source, client_request_id,
         file_key, file_name, file_sha256, file_size, created_by)
       values ($1, $2, $3, 'nfe_xml', 'importing', 'web', $4, $5, 'nota.xml', 'sha', 100, $6)`,
      [importId, c.tenantId, c.unitId, crypto.randomUUID(), stored.key, c.userId],
    );
    await admin("update tenants set status = 'read_only' where id = $1", [c.tenantId]);
    const imports = createImportRepo(appDb);
    const record = await imports.findRecord(c.tenantId, importId);
    if (!record) throw new Error("lote não encontrado");
    const categorizer = createFakeItemCategorizer([["Mercearia"]]);
    await expect(
      finishPanelNfe(
        {
          imports,
          store: createEntryStore(appDb),
          media: h.media,
          appDb,
          itemCategorizer: categorizer,
          clock: { now: () => START, today: () => "2026-11-09" },
          newId: uuidv7,
        },
        {
          record,
          viewer: {
            userId: c.userId,
            actor: { role: "owner", permissions: [], units: "all", panelAccess: true },
          },
        },
      ),
    ).rejects.toThrow();
    expect(
      (await admin("select id from entries where import_id = $1", [importId])).rows,
    ).toHaveLength(0);
    expect(
      (await admin("select id from fiscal_documents where import_id = $1", [importId])).rows,
    ).toHaveLength(0);
    expect(
      (await admin("select status, error_code from imports where id = $1", [importId])).rows[0],
    ).toEqual({ status: "failed", error_code: "not_allowed" });
    expect(
      (await admin("select id from ai_usage where tenant_id = $1", [c.tenantId])).rows.length,
    ).toBeGreaterThan(0);
  });

  it("unidade real resolvida por CNPJ inativada antes do commit barra a gravação do XML", async () => {
    const c = await setupCompany();
    const unit2 = uuidv7();
    await admin(
      "insert into units (id, tenant_id, name, cnpj) values ($1, $2, 'Filial', '98765432000110')",
      [unit2, c.tenantId],
    );
    const note = makeNfe("98765432000110");
    const stored = await h.media.put({
      tenantId: c.tenantId,
      bytes: new TextEncoder().encode(note.xml),
      contentType: "application/xml",
    });
    const importId = uuidv7();
    await admin(
      `insert into imports (id, tenant_id, unit_id, kind, status, source, client_request_id,
         file_key, file_name, file_sha256, file_size, created_by)
       values ($1, $2, $3, 'nfe_xml', 'importing', 'web', $4, $5, 'nota.xml', 'sha', 100, $6)`,
      [importId, c.tenantId, c.unitId, crypto.randomUUID(), stored.key, c.userId],
    );
    const imports = createImportRepo(appDb);
    const record = await imports.findRecord(c.tenantId, importId);
    if (!record) throw new Error("lote não encontrado");
    const realStore = createEntryStore(appDb);
    // Inativa a unidade resolvida por CNPJ entre a leitura do catálogo e o commit de register.
    const racingStore = {
      ...realStore,
      async register(registration: Parameters<typeof realStore.register>[0]) {
        await admin("update units set status = 'inactive' where id = $1", [unit2]);
        return realStore.register(registration);
      },
    };
    await expect(
      finishPanelNfe(
        {
          imports,
          store: racingStore,
          media: h.media,
          appDb,
          itemCategorizer: null,
          clock: { now: () => START, today: () => "2026-11-09" },
          newId: uuidv7,
        },
        {
          record,
          viewer: {
            userId: c.userId,
            actor: { role: "owner", permissions: [], units: "all", panelAccess: true },
          },
        },
      ),
    ).rejects.toThrow();
    expect(
      (await admin("select id from entries where import_id = $1", [importId])).rows,
    ).toHaveLength(0);
    expect(
      (await admin("select id from fiscal_documents where import_id = $1", [importId])).rows,
    ).toHaveLength(0);
  });
});

describe("B5 · reaplicação de taxas sob suspensão, retry e rollback atômico", () => {
  it("suspensão espera o lote 1, barra o lote 2, preserva o progresso e reentrega é no-op", async () => {
    const s = await seedFeeScenario();
    const effect = gate();
    const next = gate(2);
    const run = s.runFee({ afterEffect: effect.pause, afterRead: next.pause });
    const S = await h.db.admin.connect();
    try {
      await effect.reached;
      await S.query("begin");
      const sPid = await pidOf(S);
      // O UPDATE na assinatura disputa a trava com a transação do lote 1.
      const suspended = S.query(
        "update subscriptions set version = version + 1 where tenant_id = $1",
        [s.tenantId],
      );
      await waitLock(SELF, sPid);
      effect.open();
      await suspended;
      await S.query("update tenants set status = 'read_only' where id = $1", [s.tenantId]);
      await next.reached; // lote 1 já confirmado
      const before = await footprint(s.tenantId);
      const rowAfterBatch1 = await s.feeRow();
      expect(rowAfterBatch1.progress).toEqual({ matched: 2, updated: 2, skipped: 0 });
      await S.query("commit");
      next.open();
      expect(await run).toBe("done");

      expect(await footprint(s.tenantId)).toEqual(before);
      const final = await s.feeRow();
      expect(final).toEqual({
        status: "failed",
        errorCode: "not_allowed",
        progress: rowAfterBatch1.progress,
      });
      // Reentrega posterior não aplica nada nem altera a linha terminal.
      expect(await s.runFee()).toBe("skipped");
      expect(await footprint(s.tenantId)).toEqual(before);
      expect(await s.feeRow()).toEqual(final);
    } finally {
      effect.open();
      next.open();
      await S.query("rollback");
      S.release();
      await run.catch(() => {});
    }
  });

  it("falha depois do efeito do lote 2 faz rollback atômico sem deixar versão nem progresso parcial", async () => {
    const s = await seedFeeScenario();
    let batch = 0;
    let before: unknown;
    let rowBeforeBatch2: Awaited<ReturnType<typeof s.feeRow>> | undefined;
    await expect(
      s.runFee({
        afterRead: async () => {
          if (batch === 1) {
            before = await footprint(s.tenantId);
            rowBeforeBatch2 = await s.feeRow();
          }
        },
        afterEffect: async () => {
          batch += 1;
          if (batch === 2) throw new Error("falha injetada antes do commit");
        },
      }),
    ).rejects.toThrow("falha injetada");
    expect(batch).toBe(2);
    expect(await footprint(s.tenantId)).toEqual(before);
    expect((await s.feeRow()).progress).toEqual(rowBeforeBatch2?.progress);
    expect(rowBeforeBatch2?.progress).toEqual({ matched: 2, updated: 2, skipped: 0 });
  });

  it("bloqueio da conta durante retry de conflito de versão interrompe sem gravar e marca not_allowed", async () => {
    const s = await seedFeeScenario();
    let attempts = 0;
    expect(
      await s.runFee({
        beforeApply: async () => {
          attempts += 1;
          if (attempts === 1) {
            // Causa conflito de versão no 1º lote e bloqueia a conta antes do retry.
            await admin("update entries set version = version + 1 where id = $1", [s.entryIds[0]]);
            await admin("update tenants set status = 'read_only' where id = $1", [s.tenantId]);
          }
        },
      }),
    ).toBe("done");
    expect(await s.feeRow()).toEqual({
      status: "failed",
      errorCode: "not_allowed",
      progress: { matched: null, updated: null, skipped: null },
    });
    expect(
      (await admin("select id from entry_versions where tenant_id = $1", [s.tenantId])).rows,
    ).toHaveLength(0);
  });
});

describe("B5 · intenção da política A2 para E13 futura (recorrências e resumos)", () => {
  const owner: Actor = { role: "owner", permissions: [], units: "all", panelAccess: true };
  const managerWithSummary: Actor = {
    role: "manager",
    permissions: ["RECEBER_RESUMO_SEMANAL"],
    units: ["u1"],
    panelAccess: true,
  };
  const staff: Actor = { role: "staff", permissions: [], units: ["u1"], panelAccess: false };
  const accountant: Actor = {
    role: "accountant",
    permissions: [],
    units: "all",
    panelAccess: true,
  };
  const now = new Date("2026-11-20T12:00:00Z");

  const states = {
    activeUpToDate: effectiveAccount(
      {
        status: "active",
        restrictionReason: null,
        canceledAt: null,
        billing: {
          kind: "contract",
          plan: "essential",
          billingCycle: "monthly",
          contractedUnits: 1,
          oldestOpenDueOn: null,
        },
      },
      now,
    ),
    activePendingD5: effectiveAccount(
      {
        status: "active",
        restrictionReason: null,
        canceledAt: null,
        billing: {
          kind: "contract",
          plan: "essential",
          billingCycle: "monthly",
          contractedUnits: 1,
          oldestOpenDueOn: "2026-11-15",
        },
      },
      now,
    ),
    readOnlyTrialExpired: effectiveAccount(
      {
        status: "active",
        restrictionReason: null,
        canceledAt: null,
        billing: {
          kind: "trial",
          trialStartedAt: new Date("2026-11-01T00:00:00Z"),
          trialEndsAt: new Date("2026-11-15T00:00:00Z"),
        },
      },
      now,
    ),
    readOnlyOverdueD8: effectiveAccount(
      {
        status: "active",
        restrictionReason: null,
        canceledAt: null,
        billing: {
          kind: "contract",
          plan: "essential",
          billingCycle: "monthly",
          contractedUnits: 1,
          oldestOpenDueOn: "2026-11-12",
        },
      },
      now,
    ),
    canceledD30: effectiveAccount(
      {
        status: "canceled",
        restrictionReason: null,
        canceledAt: new Date("2026-10-21T12:00:00Z"),
        billing: { kind: "unresolved" },
      },
      now,
    ),
    canceledD91: effectiveAccount(
      {
        status: "canceled",
        restrictionReason: null,
        canceledAt: new Date("2026-08-21T12:00:00Z"),
        billing: { kind: "unresolved" },
      },
      now,
    ),
    closed: effectiveAccount(
      {
        status: "closed",
        restrictionReason: null,
        canceledAt: null,
        billing: { kind: "unresolved" },
      },
      now,
    ),
  };

  it("gera recorrência (business_write) apenas em conta ativa (inclusive pending D+1..D+7) e nunca em read_only/canceled/closed", () => {
    for (const active of [states.activeUpToDate, states.activePendingD5]) {
      expect(decideAccountAction(active, owner, "business_write").allowed).toBe(true);
      expect(decideAccountAction(active, managerWithSummary, "business_write").allowed).toBe(true);
      expect(decideAccountAction(active, accountant, "business_write").allowed).toBe(false);
    }
    for (const ro of [states.readOnlyTrialExpired, states.readOnlyOverdueD8]) {
      expect(decideAccountAction(ro, owner, "business_write")).toEqual({
        allowed: false,
        reason: "read_only",
      });
      expect(decideAccountAction(ro, managerWithSummary, "business_write")).toEqual({
        allowed: false,
        reason: "read_only",
      });
    }
    for (const blocked of [states.canceledD30, states.canceledD91, states.closed]) {
      expect(decideAccountAction(blocked, owner, "business_write").allowed).toBe(false);
      expect(decideAccountAction(blocked, managerWithSummary, "business_write").allowed).toBe(
        false,
      );
    }
  });

  it("envio de resumo semanal (channel_query) exige permissão, vale em ativa/read_only e cessa em canceled/closed", () => {
    for (const readable of [
      states.activeUpToDate,
      states.activePendingD5,
      states.readOnlyTrialExpired,
      states.readOnlyOverdueD8,
    ]) {
      expect(decideAccountAction(readable, owner, "channel_query").allowed).toBe(true);
      expect(decideAccountAction(readable, managerWithSummary, "channel_query").allowed).toBe(true);
      expect(decideAccountAction(readable, staff, "channel_query").allowed).toBe(false);
      expect(decideAccountAction(readable, accountant, "channel_query").allowed).toBe(false);
    }
    for (const stopped of [states.canceledD30, states.canceledD91, states.closed]) {
      expect(decideAccountAction(stopped, owner, "channel_query").allowed).toBe(false);
      expect(decideAccountAction(stopped, managerWithSummary, "channel_query").allowed).toBe(false);
    }
    expect(systemCategory).toBeDefined();
    expect(createFakeColumnMapper).toBeDefined();
  });
});
