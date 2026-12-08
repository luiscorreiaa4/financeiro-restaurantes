import {
  type Actor,
  createEntry,
  type ImportRepo,
  type ImportRowDraft,
  RECONCILE_NEAR_MAX_CENTS,
} from "@app/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { IMPORTS_CLIENT_REQUEST_UNIQUE, IMPORTS_INBOUND_MESSAGE_UNIQUE } from "../schema";
import { createDatabase } from "../src/client";
import { InvalidCursorError } from "../src/entry-reader";
import { createImportRepo } from "../src/import-repo";
import { isUniqueViolation } from "../src/panel-entry-writer";
import { uuidv7 } from "../src/uuid";
import { startTestDatabase, type TestDatabase } from "./database";
import { createTenant, type TenantFixture } from "./fixtures";

let db: TestDatabase;
let repo: ImportRepo;
let a: TenantFixture;
let b: TenantFixture;
let otherUnitId: string;
let payrollId: string;

beforeAll(async () => {
  db = await startTestDatabase();
  repo = createImportRepo(createDatabase(db.app));
  a = await createTenant(db.admin, "Restaurante A");
  b = await createTenant(db.admin, "Restaurante B");
  otherUnitId = uuidv7();
  await db.admin.query("insert into units (id, tenant_id, name) values ($1, $2, 'Filial')", [
    otherUnitId,
    a.tenantId,
  ]);
  payrollId = await newPayrollCategory(a);
});

afterAll(async () => {
  await db?.stop();
});

async function newPayrollCategory(f: TenantFixture): Promise<string> {
  const id = uuidv7();
  await db.admin.query(
    `insert into categories (id, tenant_id, name, kind, dre_group, is_sensitive)
     values ($1, $2, 'Folha própria', 'expense', 'pessoal', true)`,
    [id, f.tenantId],
  );
  return id;
}

const actor = (over: Partial<Actor> = {}): Actor => ({
  role: "owner",
  permissions: [],
  units: "all",
  panelAccess: true,
  ...over,
});

const owner = (f: TenantFixture) => ({ userId: f.userId, actor: actor() });

async function newUser(): Promise<string> {
  const id = uuidv7();
  await db.admin.query("insert into users (id, name, phone_e164) values ($1, 'U', $2)", [
    id,
    `+5511${String(600000000 + Math.floor(Math.random() * 1e8))}`,
  ]);
  return id;
}

const batchInput = (f: TenantFixture, over: Record<string, unknown> = {}) => ({
  id: uuidv7(),
  tenantId: f.tenantId,
  unitId: f.unitId,
  kind: "spreadsheet_entries" as const,
  source: "web" as const,
  fileKey: "imports/x",
  fileName: "planilha.csv",
  fileSha256: uuidv7(),
  fileSize: 10,
  createdBy: f.userId,
  clientRequestId: uuidv7(),
  ...over,
});

const newImport = (f: TenantFixture, over: Record<string, unknown> = {}) =>
  repo.create(batchInput(f, over));

const MAPPING = {
  headerRow: 0,
  columns: {
    date: 0,
    description: 1,
    amount: 2,
    debit: null,
    credit: null,
    type: null,
    category: null,
    paymentMethod: null,
    salesChannel: null,
    supplier: null,
    orders: null,
    paidOn: null,
  },
  direction: "all_expense" as const,
  dateOrder: "dmy" as const,
  decimalSeparator: "," as const,
};

type OkRow = Extract<ImportRowDraft, { status: "ok" | "duplicate" }>;

const row = (position: number, over: Partial<OkRow> = {}): OkRow => ({
  position,
  cells: ["01/11/2026", `Linha ${position}`, "10,00"],
  status: "ok",
  decision: "import",
  occurredOn: "2026-11-01",
  description: `Linha ${position}`,
  amountCents: 1000,
  direction: "expense",
  categoryId: null,
  paymentMethodId: null,
  salesChannelId: null,
  supplierName: null,
  orders: null,
  paidOn: null,
  flags: [],
  ...over,
});

const badRow = (position: number): ImportRowDraft => ({
  position,
  cells: ["x", "y", "z"],
  status: "error",
  errorCode: "invalid_date",
});

function analysis(rows: ImportRowDraft[], expectedVersion = 1) {
  return {
    expectedVersion,
    mapping: MAPPING,
    mappingSource: "ai" as const,
    rows,
    counts: {
      rowCount: rows.length,
      duplicateCount: rows.filter((r) => r.status === "duplicate").length,
      errorCount: rows.filter((r) => r.status === "error").length,
    },
    errorCode: null,
    preview: null,
  };
}

/** Lote analisado e esperando confirmação (versão 2). */
async function analyzed(f: TenantFixture, rows: ImportRowDraft[], over = {}) {
  const record = await newImport(f, over);
  expect(await repo.saveAnalysis(f.tenantId, record.id, analysis(rows))).toBe(true);
  return record.id;
}

/** Extrato sem mapeamento (OFX quando não há código de erro), esperando confirmação. */
async function analyzedOfx(
  f: TenantFixture,
  rows: ImportRowDraft[],
  errorCode: string | null = null,
) {
  const record = await newImport(f, { kind: "bank_statement" });
  const saved = await repo.saveAnalysis(f.tenantId, record.id, {
    ...analysis(rows),
    mapping: null,
    mappingSource: null,
    errorCode,
  });
  expect(saved).toBe(true);
  return record.id;
}

async function confirmed(f: TenantFixture, rows: ImportRowDraft[], over = {}) {
  const id = await analyzed(f, rows, over);
  expect(await repo.confirm(f.tenantId, id, 2, f.userId)).toMatchObject({ ok: true });
  return id;
}

function change(
  f: TenantFixture,
  position: number,
  over: { categoryId?: string | null; supplierId?: string | null; unitId?: string } = {},
) {
  const result = createEntry(
    {
      unitId: over.unitId ?? f.unitId,
      type: "expense",
      occurredOn: "2026-11-01",
      description: `Linha ${position}`,
      quantity: null,
      quantityUnit: null,
      amountCents: 1000 as never,
      feePercentBp: 0,
      feeFixedCents: 0,
      categoryId: over.categoryId ?? null,
      supplierId: over.supplierId ?? null,
      paymentMethodId: null,
      salesChannelId: null,
      inboundMessageId: null,
    },
    {
      id: uuidv7(),
      tenantId: f.tenantId,
      actorId: f.userId,
      channel: "import",
      at: new Date("2026-11-02T12:00:00Z"),
    },
  );
  if (!result.ok) throw new Error(result.error.code);
  return { position, change: result.value };
}

const scalar = async (sql: string, params: unknown[]) =>
  (await db.admin.query(sql, params)).rows[0]?.n;

const entryCount = (importId: string) =>
  scalar("select count(*)::int as n from entries where import_id = $1", [importId]);

const supplierCount = (name: string) =>
  scalar("select count(*)::int as n from suppliers where name = $1", [name]);

/** Segura a linha do lote numa conexão admin até `waiting` conexões ficarem esperando por trava. */
async function whileLocked<T>(importId: string, waiting: number, start: () => Promise<T>) {
  const client = await db.admin.connect();
  try {
    await client.query("begin");
    await client.query("select 1 from imports where id = $1 for update", [importId]);
    const running = start();
    let blocked = 0;
    for (let attempt = 0; attempt < 200 && blocked < waiting; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      blocked = await scalar(
        "select count(*)::int as n from pg_stat_activity where wait_event_type = 'Lock'",
        [],
      );
    }
    expect(blocked).toBeGreaterThanOrEqual(waiting);
    await client.query("commit");
    return await running;
  } finally {
    client.release();
  }
}

const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => null,
    (error: unknown) => error,
  );

describe("create e buscas por chave", () => {
  it("cria em analyzing, versão 1, e relê pela chave só na própria empresa e usuário", async () => {
    const input = batchInput(a);
    const record = await repo.create(input);
    expect(record).toMatchObject({
      id: input.id,
      status: "analyzing",
      version: 1,
      rowCount: 0,
      mapping: null,
      fileKey: "imports/x",
    });
    const key = input.clientRequestId;
    expect(await repo.findByClientRequest(a.tenantId, a.userId, key)).toMatchObject({
      id: input.id,
    });
    expect(await repo.findByClientRequest(a.tenantId, await newUser(), key)).toBeNull();
    expect(await repo.findByClientRequest(b.tenantId, a.userId, key)).toBeNull();
  });

  it("XML pelo painel nasce em importing", async () => {
    const record = await newImport(a, { kind: "nfe_xml", status: "importing" });
    expect(record.status).toBe("importing");
  });

  it("23505 sobe com o nome do índice e sem conteúdo do arquivo", async () => {
    const input = batchInput(a, { fileName: "salario-do-joao.csv" });
    await repo.create(input);
    const error = await failure(repo.create({ ...input, id: uuidv7() }));
    expect(isUniqueViolation(error, IMPORTS_CLIENT_REQUEST_UNIQUE)).toBe(true);
    expect(`${String(error)}${JSON.stringify(error)}`).not.toContain("salario");
    expect((error as Error).cause).toBeUndefined();
  });

  it("uma mensagem gera um lote só, achado pela mensagem na própria empresa", async () => {
    const over = {
      source: "whatsapp",
      clientRequestId: null,
      inboundMessageId: a.inboundMessageId,
    };
    const first = await newImport(a, over);
    const error = await failure(newImport(a, over));
    expect(isUniqueViolation(error, IMPORTS_INBOUND_MESSAGE_UNIQUE)).toBe(true);
    expect(await repo.findByInboundMessage(a.tenantId, a.inboundMessageId)).toMatchObject({
      id: first.id,
    });
    expect(await repo.findByInboundMessage(b.tenantId, a.inboundMessageId)).toBeNull();
  });
});

describe("findForActor e list", () => {
  it("outra empresa, unidade fora do acesso e id malformado são invisíveis", async () => {
    const id = await analyzed(a, [row(1)], { unitId: otherUnitId });
    expect(await repo.findForActor(a.tenantId, id, owner(a))).toMatchObject({
      canSeeRows: true,
      summary: { id, unitName: "Filial", createdByName: "Dono", mapping: MAPPING },
    });
    expect(await repo.findForActor(b.tenantId, id, owner(b))).toBeNull();
    const manager = {
      userId: await newUser(),
      actor: actor({ role: "manager", permissions: ["VER_FOLHA"], units: [a.unitId] }),
    };
    expect(await repo.findForActor(a.tenantId, id, manager)).toBeNull();
    expect((await repo.list(a.tenantId, manager)).items.map((i) => i.summary.id)).not.toContain(id);
    expect(await repo.findForActor(a.tenantId, "nada", owner(a))).toBeNull();
  });

  it("gerente sem VER_FOLHA vê só contagens do lote do dono; o resumo não leva conteúdo", async () => {
    const id = await analyzed(a, [
      row(1, { categoryId: payrollId, description: "Salário João", amountCents: 345_678 }),
      badRow(2),
    ]);
    const manager = { userId: await newUser(), actor: actor({ role: "manager" }) };
    const view = await repo.findForActor(a.tenantId, id, manager);
    expect(view?.canSeeRows).toBe(false);
    expect(view?.summary).toMatchObject({ rowCount: 2, errorCount: 1, mapping: null });
    const text = JSON.stringify([view, await repo.list(a.tenantId, manager)]);
    for (const secret of ["Salário", "345678", "imports/x", "dateOrder"]) {
      expect(text).not.toContain(secret);
    }
    const withPayroll = {
      userId: manager.userId,
      actor: actor({ role: "manager", permissions: ["VER_FOLHA"] }),
    };
    expect((await repo.findForActor(a.tenantId, id, withPayroll))?.canSeeRows).toBe(true);
  });

  it("quem criou e perdeu VER_FOLHA fica só com as contagens de um lote com folha", async () => {
    const id = await analyzed(a, [row(1), row(2, { categoryId: payrollId })]);
    const without = { userId: a.userId, actor: actor({ role: "manager" }) };
    const view = await repo.findForActor(a.tenantId, id, without);
    expect(view).toMatchObject({ canSeeRows: false, summary: { mapping: null, rowCount: 2 } });
    const listed = (await repo.list(a.tenantId, without, null, 100)).items;
    expect(listed.find((item) => item.summary.id === id)?.canSeeRows).toBe(false);
    const still = {
      userId: a.userId,
      actor: actor({ role: "manager", permissions: ["VER_FOLHA"] }),
    };
    expect((await repo.findForActor(a.tenantId, id, still))?.canSeeRows).toBe(true);
  });

  it("quem criou sem VER_FOLHA vê o lote sem folha e o que ainda não tem linhas", async () => {
    const without = { userId: a.userId, actor: actor({ role: "manager" }) };
    const ordinary = await analyzed(a, [row(1), badRow(2)]);
    expect((await repo.findForActor(a.tenantId, ordinary, without))?.canSeeRows).toBe(true);
    const empty = await newImport(a);
    expect((await repo.findForActor(a.tenantId, empty.id, without))?.canSeeRows).toBe(true);
  });

  it("categoria que não se resolve e lançamento do lote que virou folha contam como sensíveis", async () => {
    const without = { userId: a.userId, actor: actor({ role: "manager" }) };
    const sees = async (id: string) =>
      (await repo.findForActor(a.tenantId, id, without))?.canSeeRows;

    const unresolved = await analyzed(a, [row(1)]);
    const trigger = (state: string) =>
      db.admin.query(`alter table import_rows ${state} trigger import_rows_category_scope`);
    await trigger("disable");
    await db.admin.query("update import_rows set category_id = $2 where import_id = $1", [
      unresolved,
      await newPayrollCategory(b),
    ]);
    await trigger("enable");
    expect(await sees(unresolved)).toBe(false);

    const reclassified = await confirmed(a, [row(1)]);
    await repo.apply(a.tenantId, reclassified, [change(a, 1)], []);
    expect(await sees(reclassified)).toBe(true);
    await db.admin.query("update entries set category_id = $2 where import_id = $1", [
      reclassified,
      payrollId,
    ]);
    expect(await sees(reclassified)).toBe(false);
  });

  it("lista do mais novo para o mais velho, paginada, só da empresa", async () => {
    const c = await createTenant(db.admin, "Restaurante C");
    const ids = [c.importId];
    for (let i = 0; i < 3; i++) ids.push((await newImport(c)).id);
    const first = await repo.list(c.tenantId, owner(c), null, 3);
    expect(first.items.map((i) => i.summary.id)).toEqual(ids.slice(1).reverse());
    expect(first.nextCursor).not.toBeNull();
    const second = await repo.list(c.tenantId, owner(c), first.nextCursor, 3);
    expect(second.items.map((i) => i.summary.id)).toEqual([c.importId]);
    expect(second.nextCursor).toBeNull();
    await expect(repo.list(c.tenantId, owner(c), "x")).rejects.toThrow(InvalidCursorError);
    // Cursor de outra empresa não devolve nada.
    expect((await repo.list(b.tenantId, owner(b), first.nextCursor)).items).toEqual([]);
  });
});

describe("análise", () => {
  it("claim só devolve o lote na situação certa e na empresa certa", async () => {
    const record = await newImport(a);
    expect(await repo.claimForAnalysis(a.tenantId, record.id)).toMatchObject({
      id: record.id,
      version: 1,
    });
    expect(await repo.claimForAnalysis(b.tenantId, record.id)).toBeNull();
    expect(await repo.claimForApply(a.tenantId, record.id)).toBeNull();
  });

  it("grava as linhas, as contagens e passa a esperar confirmação", async () => {
    const record = await newImport(a);
    const rows = [
      row(1, { externalId: "F1" }),
      row(2, { status: "duplicate", decision: "skip" }),
      badRow(3),
    ];
    expect(await repo.saveAnalysis(b.tenantId, record.id, analysis(rows))).toBe(false);
    expect(await repo.saveAnalysis(a.tenantId, record.id, analysis(rows))).toBe(true);
    const view = await repo.findForActor(a.tenantId, record.id, owner(a));
    expect(view?.summary).toMatchObject({
      status: "awaiting_confirmation",
      version: 2,
      rowCount: 3,
      duplicateCount: 1,
      errorCount: 1,
      mappingSource: "ai",
    });
    const page = await repo.rows(a.tenantId, record.id, { limit: 10 });
    expect(page.rows.map((r) => [r.position, r.status, r.decision])).toEqual([
      [1, "ok", "import"],
      [2, "duplicate", "skip"],
      [3, "error", "skip"],
    ]);
    expect(page.rows[0]).toMatchObject({ amountCents: 1000, externalId: "F1" });
    expect(page.rows[2]).toMatchObject({ amountCents: null, errorCode: "invalid_date" });
  });

  it("segundo worker e worker atrasado não regravam", async () => {
    const id = await analyzed(a, [row(1)]);
    expect(await repo.saveAnalysis(a.tenantId, id, analysis([row(9)]))).toBe(false);
    expect(await repo.setMapping(a.tenantId, id, { mapping: MAPPING }, 2)).toEqual({
      ok: true,
      version: 3,
    });
    // Voltou a analyzing, mas o worker da versão 1 já não vale.
    expect(await repo.saveAnalysis(a.tenantId, id, analysis([row(9)], 1))).toBe(false);
    expect(await repo.markFailed(a.tenantId, id, "file_missing", "analyzing", 1)).toBe(false);
    expect(await repo.saveAnalysis(a.tenantId, id, analysis([row(5)], 3))).toBe(true);
    const page = await repo.rows(a.tenantId, id, { limit: 10 });
    expect(page.rows.map((r) => r.position)).toEqual([5]);
  });

  it("duas análises ao mesmo tempo: uma grava, a outra não faz nada", async () => {
    const record = await newImport(a);
    const run = () => repo.saveAnalysis(a.tenantId, record.id, analysis([row(1)]));
    const results = await whileLocked(record.id, 2, () => Promise.all([run(), run()]));
    expect(results.sort()).toEqual([false, true]);
  });

  it("aceita o arquivo no limite de 5.000 linhas, na análise e na gravação", async () => {
    const rows = Array.from({ length: 5000 }, (_, i) => row(i + 1));
    const id = await confirmed(a, rows);
    expect((await repo.claimForApply(a.tenantId, id))?.rows).toHaveLength(5000);
    const result = await repo.apply(
      a.tenantId,
      id,
      rows.map((r) => change(a, r.position)),
      [],
    );
    expect(result).toEqual({ applied: true, importedCount: 5000, errorCount: 0 });
  }, 60_000);
});

describe("rows e monthlyTotals", () => {
  it("pagina por posição, filtra por situação e não cruza empresas", async () => {
    const id = await analyzed(a, [row(1), badRow(2), row(3), row(4)]);
    const first = await repo.rows(a.tenantId, id, { limit: 2 });
    expect(first.rows.map((r) => r.position)).toEqual([1, 2]);
    expect(first.nextCursor).toBe(2);
    const second = await repo.rows(a.tenantId, id, { limit: 2, cursor: first.nextCursor });
    expect(second.rows.map((r) => r.position)).toEqual([3, 4]);
    expect(second.nextCursor).toBeNull();
    const errors = await repo.rows(a.tenantId, id, { status: "error", limit: 10 });
    expect(errors.rows.map((r) => r.position)).toEqual([2]);
    expect((await repo.rows(b.tenantId, id, { limit: 10 })).rows).toEqual([]);
  });

  it("prende o tamanho da página entre 1 e 100", async () => {
    const id = await analyzed(
      a,
      Array.from({ length: 101 }, (_, i) => row(i + 1)),
    );
    expect((await repo.rows(a.tenantId, id, { limit: 5000 })).rows).toHaveLength(100);
    expect((await repo.rows(a.tenantId, id, { limit: 0 })).rows).toHaveLength(1);
  });

  it("soma por mês e direção só o que vai ser importado", async () => {
    const id = await analyzed(a, [
      row(1, { amountCents: 9_007_199_254_000 }),
      row(2, { amountCents: 1 }),
      row(3, { occurredOn: "2026-10-31", direction: "revenue", amountCents: 500 }),
      row(4, { decision: "skip", status: "duplicate" }),
      badRow(5),
    ]);
    expect(await repo.monthlyTotals(a.tenantId, id)).toEqual([
      { month: "2026-10", direction: "revenue", count: 1, totalCents: 500 },
      { month: "2026-11", direction: "expense", count: 2, totalCents: 9_007_199_254_001 },
    ]);
    expect(await repo.monthlyTotals(b.tenantId, id)).toEqual([]);
  });
});

describe("setDecision, setMapping e confirm", () => {
  it("muda a decisão e sobe a versão; recusa linha com erro e versão velha", async () => {
    const id = await analyzed(a, [row(1), badRow(2)]);
    const refused = (reason: string) => ({ ok: false, reason });
    expect(await repo.setDecision(a.tenantId, id, 1, { decision: "skip" }, owner(a))).toEqual({
      ok: true,
      version: 3,
    });
    expect(await repo.setDecision(a.tenantId, id, 2, { decision: "import" }, owner(a))).toEqual(
      refused("row_has_error"),
    );
    expect(await repo.setDecision(a.tenantId, id, 99, { decision: "skip" }, owner(a))).toEqual(
      refused("not_found"),
    );
    expect(await repo.setDecision(b.tenantId, id, 1, { decision: "import" }, owner(b))).toEqual(
      refused("not_found"),
    );
    // A tela que ainda tem a versão 2 não confirma.
    expect(await repo.confirm(a.tenantId, id, 2, a.userId)).toEqual(refused("stale_version"));
    expect(await repo.confirm(b.tenantId, id, 3, b.userId)).toEqual(refused("not_found"));
    expect(await repo.confirm(a.tenantId, id, 3, a.userId)).toEqual({ ok: true, version: 4 });
    expect(await repo.confirm(a.tenantId, id, 4, a.userId)).toEqual(refused("invalid_state"));
    expect(await repo.setDecision(a.tenantId, id, 1, { decision: "import" }, owner(a))).toEqual(
      refused("invalid_state"),
    );
    expect(await repo.setMapping(a.tenantId, id, { mapping: MAPPING }, 4)).toEqual(
      refused("invalid_state"),
    );
  });

  it("setMapping: versão velha, outra empresa, troca de tipo", async () => {
    const id = await analyzed(a, [row(1)]);
    expect(await repo.setMapping(a.tenantId, id, { mapping: MAPPING }, 1)).toEqual({
      ok: false,
      reason: "stale_version",
    });
    expect(await repo.setMapping(b.tenantId, id, { mapping: MAPPING }, 2)).toEqual({
      ok: false,
      reason: "not_found",
    });
    await repo.setMapping(a.tenantId, id, { mapping: MAPPING, kind: "sales_report" }, 2);
    expect(await repo.claimForAnalysis(a.tenantId, id)).toMatchObject({
      status: "analyzing",
      kind: "sales_report",
      mappingSource: "user",
      mapping: MAPPING,
    });
  });

  it("setMapping vale para planilha, vendas e extrato CSV, não para XML nem OFX", async () => {
    const refused = { ok: false, reason: "invalid_state" };
    const nfe = await analyzed(a, [row(1)], { kind: "nfe_xml" });
    expect(await repo.setMapping(a.tenantId, nfe, { mapping: MAPPING }, 2)).toEqual(refused);
    const id = await analyzed(a, [row(1)]);
    const toNfe = { mapping: MAPPING, kind: "nfe_xml" as "sales_report" };
    expect(await repo.setMapping(a.tenantId, id, toNfe, 2)).toEqual(refused);
    const statement = { mapping: MAPPING, kind: "bank_statement" as const };
    expect(await repo.setMapping(a.tenantId, id, statement, 2)).toMatchObject({ ok: true });
    const csv = await analyzed(a, [row(1)], { kind: "bank_statement" });
    expect(await repo.setMapping(a.tenantId, csv, { mapping: MAPPING }, 2)).toMatchObject({
      ok: true,
    });
    const ofx = await analyzedOfx(a, [row(1)]);
    expect(await repo.setMapping(a.tenantId, ofx, { mapping: MAPPING }, 2)).toEqual(refused);
    // Extrato CSV que ainda precisa de mapeamento aceita o da pessoa.
    const unmapped = await analyzedOfx(a, [], "mapping_needed");
    expect(await repo.setMapping(a.tenantId, unmapped, { mapping: MAPPING }, 2)).toMatchObject({
      ok: true,
    });
  });

  it("confirma o OFX, que não tem mapeamento; com erro de leitura não", async () => {
    const ofx = await analyzedOfx(a, [row(1)]);
    expect(await repo.confirm(a.tenantId, ofx, 2, a.userId)).toMatchObject({ ok: true });
    const unmapped = await analyzedOfx(a, [], "mapping_needed");
    expect(await repo.confirm(a.tenantId, unmapped, 2, a.userId)).toEqual({
      ok: false,
      reason: "invalid_state",
    });
  });

  it("não confirma sem mapeamento", async () => {
    const record = await newImport(a);
    await repo.saveAnalysis(a.tenantId, record.id, {
      ...analysis([]),
      mapping: null,
      mappingSource: null,
      errorCode: "mapping_needed",
    });
    expect(await repo.confirm(a.tenantId, record.id, 2, a.userId)).toEqual({
      ok: false,
      reason: "invalid_state",
    });
  });
});

describe("prévia do arquivo guardada na análise", () => {
  it("fica no lote, também sem mapeamento, e nunca vai no resumo", async () => {
    const preview = { headerRow: 0, header: ["Data", "Segredo"], sample: [["x", "y"]] };
    const record = await newImport(a);
    expect(record.preview).toBeNull();
    await repo.saveAnalysis(a.tenantId, record.id, {
      ...analysis([]),
      mapping: null,
      mappingSource: null,
      errorCode: "mapping_needed",
      preview,
    });
    expect((await repo.findRecord(a.tenantId, record.id))?.preview).toEqual(preview);
    const view = await repo.findForActor(a.tenantId, record.id, owner(a));
    expect(JSON.stringify(view)).not.toContain("Segredo");
  });
});

describe("existingForDuplicates", () => {
  it("só o que o ator vê: sem folha invisível, sem lixeira, sem outra unidade ou empresa", async () => {
    const c = await createTenant(db.admin, "Restaurante D");
    const payroll = await newPayrollCategory(c);
    const insert = (description: string, category: string | null, deleted: boolean, on: string) =>
      db.admin.query(
        `insert into entries (id, tenant_id, unit_id, type, occurred_on, paid_on, description,
           amount_cents, net_cents, category_id, created_by, deleted_at)
         values ($1, $2, $3, 'expense', $4, $4, $5, 700, 700, $6, $7, $8)`,
        [
          uuidv7(),
          c.tenantId,
          c.unitId,
          on,
          description,
          category,
          c.userId,
          deleted ? new Date() : null,
        ],
      );
    await insert("comum", null, false, "2026-11-10");
    await insert("salario", payroll, false, "2026-11-10");
    await insert("apagado", null, true, "2026-11-10");
    await insert("fora do periodo", null, false, "2026-12-01");

    const find = (viewer: { userId: string; actor: Actor }, tenantId = c.tenantId) =>
      repo.existingForDuplicates(tenantId, viewer, c.unitId, "2026-11-01", "2026-11-30");
    const names = async (viewer: { userId: string; actor: Actor }) =>
      (await find(viewer)).map((e) => e.description).sort();

    expect(await names(owner(c))).toEqual(["comum", "salario"]);
    const manager = { userId: c.userId, actor: actor({ role: "manager" }) };
    expect(await names(manager)).toEqual(["comum"]);
    expect(await find(manager)).toEqual([
      {
        entryId: expect.any(String),
        occurredOn: "2026-11-10",
        description: "comum",
        amountCents: 700,
      },
    ]);
    expect(
      await names({ userId: c.userId, actor: actor({ role: "manager", units: [uuidv7()] }) }),
    ).toEqual([]);
    expect(await names({ userId: await newUser(), actor: actor({ role: "staff" }) })).toEqual([]);
    expect(await find(owner(b), b.tenantId)).toEqual([]);
  });
});

describe("previousSameFile", () => {
  it("acha lote a confirmar, gravando ou concluído, não desfeito, da própria empresa", async () => {
    const sha = uuidv7();
    await newImport(a, { fileSha256: sha });
    // Em análise ainda não conta.
    expect(await repo.previousSameFile(a.tenantId, sha)).toBeNull();
    const id = await analyzed(a, [row(1)], { fileSha256: sha });
    const pending = { id, unitId: a.unitId, completedAt: null };
    expect(await repo.previousSameFile(a.tenantId, sha)).toEqual({
      ...pending,
      status: "awaiting_confirmation",
    });
    expect(await repo.previousSameFile(a.tenantId, sha, id)).toBeNull();
    expect(await repo.previousSameFile(b.tenantId, sha)).toBeNull();
    await repo.confirm(a.tenantId, id, 2, a.userId);
    expect(await repo.previousSameFile(a.tenantId, sha)).toEqual({
      ...pending,
      status: "importing",
    });
    await repo.apply(a.tenantId, id, [change(a, 1)], []);
    const later = await analyzed(a, [row(1)], { fileSha256: sha });
    // O concluído vale mais que o pendente.
    expect(await repo.previousSameFile(a.tenantId, sha, uuidv7())).toMatchObject({
      id,
      status: "completed",
    });
    expect(await repo.previousSameFile(a.tenantId, sha, id)).toMatchObject({ id: later });
    await db.admin.query("update imports set status = 'failed' where id = $1", [later]);
    expect(await repo.previousSameFile(a.tenantId, sha)).toMatchObject({ id, unitId: a.unitId });
    expect(await repo.previousSameFile(b.tenantId, sha)).toBeNull();
    expect(await repo.previousSameFile(a.tenantId, sha, id)).toBeNull();
    await repo.markUndone(a.tenantId, id, a.userId);
    expect(await repo.previousSameFile(a.tenantId, sha)).toBeNull();
  });
});

describe("gravação: o que a conferência de duplicidade precisa", () => {
  it("claimForApply traz também as duplicatas puladas", async () => {
    const id = await confirmed(a, [
      row(1),
      row(2, { status: "duplicate", decision: "skip" }),
      row(3, { decision: "skip" }),
      row(4, { status: "duplicate" }),
    ]);
    const claim = await repo.claimForApply(a.tenantId, id);
    expect(claim?.rows.map((r) => r.position)).toEqual([1, 4]);
    expect(claim?.skippedDuplicates).toEqual([
      {
        position: 2,
        status: "duplicate",
        occurredOn: "2026-11-01",
        amountCents: 1000,
        description: "Linha 2",
      },
    ]);
  });

  it("existingForDuplicates deixa de fora os lançamentos do próprio lote", async () => {
    const c = await createTenant(db.admin, "Restaurante E");
    const id = await confirmed(c, [row(1)]);
    await repo.apply(c.tenantId, id, [change(c, 1)], []);
    const find = (exclude?: string) =>
      repo.existingForDuplicates(
        c.tenantId,
        owner(c),
        c.unitId,
        "2026-11-01",
        "2026-11-01",
        exclude,
      );
    expect((await find()).map((e) => e.description)).toContain("Linha 1");
    expect((await find(id)).map((e) => e.description)).not.toContain("Linha 1");
  });
});

describe("apply", () => {
  it("grava lançamentos, versões e fornecedor; marca as linhas recusadas; conclui", async () => {
    const supplierId = uuidv7();
    const id = await confirmed(a, [row(1), row(2), row(3, { decision: "skip" }), badRow(4)]);
    const claim = await repo.claimForApply(a.tenantId, id);
    expect(claim?.record).toMatchObject({ confirmedBy: a.userId, status: "importing" });
    expect(await repo.claimForApply(b.tenantId, id)).toBeNull();
    expect(claim?.rows.map((r) => r.position)).toEqual([1, 2]);
    expect(claim?.rows[0]).toEqual({
      position: 1,
      occurredOn: "2026-11-01",
      description: "Linha 1",
      amountCents: 1000,
      direction: "expense",
      categoryId: null,
      paymentMethodId: null,
      salesChannelId: null,
      supplierName: null,
      orders: null,
      paidOn: null,
      flags: [],
      status: "ok",
    });
    const result = await repo.apply(
      a.tenantId,
      id,
      // A posição 3 foi marcada para pular: mesmo que o chamador mande, não entra.
      [change(a, 1, { supplierId }), change(a, 3)],
      [{ id: supplierId, name: "Atacado Novo" }],
      [{ position: 2, errorCode: "fee_exceeds_amount" }],
    );
    expect(result).toEqual({ applied: true, importedCount: 1, errorCount: 2 });
    expect(await entryCount(id)).toBe(1);
    const saved = await db.admin.query(
      `select e.position, e.inbound_message_id, v.channel, v.action, s.origin
         from entries e
         join entry_versions v on v.entry_id = e.id
         join suppliers s on s.id = e.supplier_id
        where e.import_id = $1`,
      [id],
    );
    expect(saved.rows).toEqual([
      {
        position: 1,
        inbound_message_id: null,
        channel: "import",
        action: "create",
        origin: "import",
      },
    ]);
    const view = await repo.findForActor(a.tenantId, id, owner(a));
    expect(view?.summary).toMatchObject({ status: "completed", importedCount: 1, errorCount: 2 });
    expect(view?.summary.completedAt).not.toBeNull();
    expect((await repo.rows(a.tenantId, id, { status: "error", limit: 10 })).rows).toMatchObject([
      { position: 2, errorCode: "fee_exceeds_amount", decision: "skip" },
      { position: 4, errorCode: "invalid_date" },
    ]);
  });

  it("posição pendente sem lançamento nem recusa é erro de quem chama: nada é gravado", async () => {
    const id = await confirmed(a, [row(1), row(2)]);
    await expect(
      repo.apply(a.tenantId, id, [change(a, 1)], [{ id: uuidv7(), name: "Esquecido" }]),
    ).rejects.toThrow("sem lançamento nem recusa");
    expect(await entryCount(id)).toBe(0);
    expect(await supplierCount("Esquecido")).toBe(0);
    expect(await repo.claimForApply(a.tenantId, id)).not.toBeNull();
  });

  it("repetido não duplica e outra empresa não grava", async () => {
    const id = await confirmed(a, [row(1)]);
    expect(await repo.apply(b.tenantId, id, [change(b, 1)], [])).toEqual({ applied: false });
    expect(await repo.apply(a.tenantId, id, [change(a, 1)], [])).toMatchObject({ applied: true });
    const again = await repo.apply(
      a.tenantId,
      id,
      [change(a, 1)],
      [{ id: uuidv7(), name: "Nunca criado" }],
    );
    expect(again).toEqual({ applied: false });
    expect(await entryCount(id)).toBe(1);
    expect(await supplierCount("Nunca criado")).toBe(0);
    expect(await repo.claimForApply(a.tenantId, id)).toBeNull();
  });

  it("dois applies ao mesmo tempo gravam uma vez só", async () => {
    const id = await confirmed(a, [row(1), row(2)]);
    const run = () => repo.apply(a.tenantId, id, [change(a, 1), change(a, 2)], []);
    const results = await whileLocked(id, 2, () => Promise.all([run(), run()]));
    expect(results.map((r) => r.applied).sort()).toEqual([false, true]);
    expect(await entryCount(id)).toBe(2);
    expect(
      await scalar(
        `select count(*)::int as n from entry_versions v
           join entries e on e.id = v.entry_id where e.import_id = $1`,
        [id],
      ),
    ).toBe(2);
  });

  it("erro no meio desfaz tudo e não carrega o conteúdo", async () => {
    const id = await confirmed(a, [row(1)]);
    const bad = change(a, 1, { categoryId: uuidv7() });
    const error = await failure(
      repo.apply(a.tenantId, id, [bad], [{ id: uuidv7(), name: "Some junto" }]),
    );
    expect(error).toBeInstanceOf(Error);
    expect(`${String(error)}${JSON.stringify(error)}`).not.toContain("Linha 1");
    expect((error as Error).cause).toBeUndefined();
    expect(await scalar("select status as n from imports where id = $1", [id])).toBe("importing");
    expect(await supplierCount("Some junto")).toBe(0);
    await expect(
      repo.apply(a.tenantId, id, [change(a, 1, { unitId: otherUnitId })], []),
    ).rejects.toThrow("unidade");
  });

  it("conclui o lote de XML contando os lançamentos já gravados", async () => {
    const record = await newImport(a, { kind: "nfe_xml", status: "importing" });
    await db.admin.query(
      `insert into entries (id, tenant_id, unit_id, type, occurred_on, paid_on, description,
         amount_cents, net_cents, created_by, import_id)
       values ($1, $2, $3, 'expense', '2026-11-01', '2026-11-01', 'NF', 1, 1, $4, $5)`,
      [uuidv7(), a.tenantId, a.unitId, a.userId, record.id],
    );
    expect(await repo.apply(a.tenantId, record.id, [], [])).toEqual({
      applied: true,
      importedCount: 1,
      errorCount: 0,
    });
  });
});

describe("desfazer", () => {
  it("devolve os ativos com a marca de sensível e marca desfeita uma vez", async () => {
    const id = await confirmed(a, [row(1), row(2), row(3)]);
    expect(await repo.markUndone(a.tenantId, id, a.userId)).toBe(false);
    await repo.apply(
      a.tenantId,
      id,
      [change(a, 1), change(a, 2, { categoryId: payrollId }), change(a, 3)],
      [],
    );
    await db.admin.query(
      "update entries set deleted_at = now(), deleted_by = $2 where import_id = $1 and position = 3",
      [id, a.userId],
    );
    const found = await repo.entriesForUndo(a.tenantId, id);
    expect(found.map((f) => [f.entry.description, f.categoryIsSensitive, f.reconciled])).toEqual([
      ["Linha 1", false, false],
      ["Linha 2", true, false],
    ]);
    expect(found[0]?.entry).toMatchObject({ amountCents: 1000, version: 1, deletedAt: null });
    expect(await repo.entriesForUndo(b.tenantId, id)).toEqual([]);

    expect(await repo.markUndone(b.tenantId, id, b.userId)).toBe(false);
    expect(await repo.markUndone(a.tenantId, id, a.userId)).toBe(true);
    expect(await repo.markUndone(a.tenantId, id, a.userId)).toBe(false);
    const view = await repo.findForActor(a.tenantId, id, owner(a));
    expect(view?.summary).toMatchObject({ status: "undone", undoneBy: a.userId });
    expect(view?.summary.undoneAt).not.toBeNull();
  });
});

describe("markFailed", () => {
  it("só de analyzing ou importing, e só na própria empresa", async () => {
    const record = await newImport(a);
    expect(await repo.markFailed(b.tenantId, record.id, "x", "analyzing")).toBe(false);
    expect(await repo.markFailed(a.tenantId, record.id, "too_many_rows", "analyzing")).toBe(true);
    expect(await repo.markFailed(a.tenantId, record.id, "other", "analyzing")).toBe(false);
    expect((await repo.findForActor(a.tenantId, record.id, owner(a)))?.summary).toMatchObject({
      status: "failed",
      errorCode: "too_many_rows",
    });
    const waiting = await analyzed(a, [row(1)]);
    expect(await repo.markFailed(a.tenantId, waiting, "x", "analyzing")).toBe(false);
  });

  it("o job de análise não derruba um lote que já está gravando", async () => {
    const id = await confirmed(a, [row(1)]);
    expect(await repo.markFailed(a.tenantId, id, "x", "analyzing")).toBe(false);
    expect(await repo.claimForApply(a.tenantId, id)).not.toBeNull();
    expect(await repo.markFailed(a.tenantId, id, "x", "importing")).toBe(true);
  });
});

describe("findRecord, countEntries e lote com lançamento (XML pelo painel)", () => {
  it("lote com lançamento gravado nunca vira falha; a contagem inclui a lixeira", async () => {
    const record = await newImport(a, { kind: "nfe_xml", status: "importing" });
    expect(await repo.countEntries(a.tenantId, record.id)).toBe(0);
    const entryId = uuidv7();
    await db.admin.query(
      `insert into entries (id, tenant_id, unit_id, type, occurred_on, description, amount_cents,
         net_cents, created_by, import_id, position, deleted_at, deleted_by, restorable_until, paid_on)
       values ($1, $2, $3, 'expense', '2026-11-01', 'x', 1, 1, $4, $5, 0, now(), $4, current_date, '2026-11-01')`,
      [entryId, a.tenantId, a.unitId, a.userId, record.id],
    );
    expect(await repo.countEntries(a.tenantId, record.id)).toBe(1);
    expect(await repo.countEntries(b.tenantId, record.id)).toBe(0);
    expect(await repo.markFailed(a.tenantId, record.id, "x", "importing")).toBe(false);
    expect((await repo.findRecord(a.tenantId, record.id))?.status).toBe("importing");
    expect(await repo.findRecord(b.tenantId, record.id)).toBeNull();
    expect(await repo.findRecord(a.tenantId, "nao-e-uuid")).toBeNull();
  });
});

/** Lançamento já existente (do WhatsApp ou do painel), pago em 01/11. */
async function existing(
  f: TenantFixture,
  over: {
    type?: "expense" | "revenue";
    amount?: number;
    net?: number;
    categoryId?: string | null;
    unitId?: string;
    occurredOn?: string;
    paidOn?: string;
    flags?: string[];
    deleted?: boolean;
  } = {},
): Promise<string> {
  const id = uuidv7();
  const amount = over.amount ?? 1000;
  const net = over.net ?? amount;
  await db.admin.query(
    `insert into entries (id, tenant_id, unit_id, type, occurred_on, paid_on, description,
       amount_cents, fee_cents, net_cents, category_id, sales_channel_id, flags, created_by,
       deleted_at)
     values ($1, $2, $3, $4, $5, $6, 'Existente', $7, $8, $9, $10, $11, $12, $13, $14)`,
    [
      id,
      f.tenantId,
      over.unitId ?? f.unitId,
      over.type ?? "expense",
      over.occurredOn ?? "2026-11-01",
      over.paidOn ?? over.occurredOn ?? "2026-11-01",
      amount,
      amount - net,
      net,
      over.categoryId ?? null,
      over.type === "revenue" ? f.salesChannelId : null,
      over.flags ?? [],
      f.userId,
      over.deleted ? new Date() : null,
    ],
  );
  return id;
}

/** Linha de extrato que casou com um lançamento: exata fica "skip", próxima "reconcile". */
const exactRow = (position: number, entryId: string, over: Partial<OkRow> = {}) =>
  row(position, { decision: "skip", matchEntryId: entryId, matchKind: "exact", ...over });
const nearRow = (position: number, entryId: string, over: Partial<OkRow> = {}) =>
  row(position, { decision: "reconcile", matchEntryId: entryId, matchKind: "near", ...over });

const at = new Date("2026-11-03T12:00:00Z");

/** Extrato OFX analisado e confirmado. */
async function statement(f: TenantFixture, rows: ImportRowDraft[]) {
  const id = await analyzedOfx(f, rows);
  expect(await repo.confirm(f.tenantId, id, 2, f.userId)).toMatchObject({ ok: true });
  return id;
}

const applyStatement = (f: TenantFixture, id: string, viewer = owner(f)) =>
  repo.apply(f.tenantId, id, [], [], [], { viewer, at });

const entryState = async (entryId: string) =>
  (await db.admin.query("select flags, version from entries where id = $1", [entryId])).rows[0];

const versionsOf = async (entryId: string) =>
  (
    await db.admin.query(
      `select version, action, channel, changed_by from entry_versions
        where entry_id = $1 order by version`,
      [entryId],
    )
  ).rows;

const links = async (f: TenantFixture, importId: string) =>
  (await repo.rows(f.tenantId, importId, { limit: 100 })).rows.map((r) => [
    r.position,
    r.decision,
    r.matchKind,
    r.matchEntryId,
  ]);

const manager = (f: TenantFixture, permissions: Actor["permissions"] = []) => ({
  userId: f.userId,
  actor: actor({ role: "manager", permissions }),
});

describe("conciliação: linhas e candidatos", () => {
  it("guarda e devolve o casamento e os candidatos de cada linha", async () => {
    const c = await createTenant(db.admin, "Conciliação 1");
    const one = await existing(c);
    const two = await existing(c);
    const id = await analyzedOfx(c, [
      exactRow(1, one),
      row(2, { decision: "skip", candidateEntryIds: [one, two] }),
      row(3),
    ]);
    const rows = (await repo.rows(c.tenantId, id, { limit: 10 })).rows;
    expect(rows.map((r) => [r.matchEntryId, r.matchKind, r.candidateEntryIds])).toEqual([
      [one, "exact", []],
      [null, null, [one, two]],
      [null, null, []],
    ]);
    expect(rows[0]).not.toHaveProperty("matchFlagged");
  });

  it("candidatos respeitam recorte, unidade, lixeira, período e usam o líquido na receita", async () => {
    const c = await createTenant(db.admin, "Conciliação 2");
    const payroll = await newPayrollCategory(c);
    const branch = uuidv7();
    await db.admin.query("insert into units (id, tenant_id, name) values ($1, $2, 'Filial')", [
      branch,
      c.tenantId,
    ]);
    const plain = await existing(c, { amount: 700 });
    const secret = await existing(c, { categoryId: payroll });
    const revenue = await existing(c, { type: "revenue", amount: 1000, net: 968 });
    const paidLater = await existing(c, { occurredOn: "2026-10-01", paidOn: "2026-11-02" });
    await existing(c, { paidOn: "2026-12-01" });
    await existing(c, { deleted: true });
    await existing(c, { unitId: branch });

    const find = (viewer = owner(c), tenantId = c.tenantId) =>
      repo.reconcileCandidates(tenantId, viewer, c.unitId, "2026-11-01", "2026-11-30");
    const ids = async (viewer = owner(c)) => (await find(viewer)).map((e) => e.entryId).sort();
    // O fixture tem um lançamento de 27/10, fora do período.
    expect(await ids()).toEqual([plain, secret, revenue, paidLater].sort());
    expect(await ids(manager(c))).toEqual([plain, revenue, paidLater].sort());
    expect(await ids(manager(c, ["VER_FOLHA"]))).toContain(secret);
    expect(await find()).toContainEqual({
      entryId: revenue,
      settledOn: "2026-11-01",
      comparableCents: 968,
      direction: "revenue",
    });
    expect(await find()).toContainEqual({
      entryId: paidLater,
      settledOn: "2026-11-02",
      comparableCents: 1000,
      direction: "expense",
    });
    expect(await find({ userId: await newUser(), actor: actor({ role: "staff" }) })).toEqual([]);
    expect(await find(owner(b), b.tenantId)).toEqual([]);
  });

  it("ficam de fora os já conciliados e os criados por extrato concluído", async () => {
    const c = await createTenant(db.admin, "Conciliação 3");
    const exact = await existing(c);
    const near = await existing(c, { amount: 900 });
    const free = await existing(c);
    const find = async () =>
      (
        await repo.reconcileCandidates(c.tenantId, owner(c), c.unitId, "2026-11-01", "2026-11-01")
      ).map((e) => e.entryId);
    const id = await statement(c, [exactRow(1, exact), nearRow(2, near), row(3)]);
    // Antes de concluir ninguém está tomado.
    expect((await find()).sort()).toEqual([exact, near, free].sort());
    const created = change(c, 3);
    await repo.apply(c.tenantId, id, [created], [], [], { viewer: owner(c), at });
    expect(await find()).toEqual([free]);
    // Desfeito o lote, os conciliados voltam; o criado volta se restaurado.
    await repo.markUndone(c.tenantId, id, c.userId);
    expect((await find()).sort()).toEqual([exact, near, free, created.change.entry.id].sort());
    // Lançamento de planilha continua sendo candidato.
    const sheet = await confirmed(c, [row(1)]);
    const fromSheet = change(c, 1);
    await repo.apply(c.tenantId, sheet, [fromSheet], []);
    expect(await find()).toContain(fromSheet.change.entry.id);
  });
});

describe("previousFitIds", () => {
  it("acha o FITID de importação concluída com lançamento ativo, na própria unidade", async () => {
    const c = await createTenant(db.admin, "Conciliação 4");
    const target = await existing(c);
    const id = await statement(c, [
      row(1, { externalId: "CRIADO" }),
      exactRow(2, target, { externalId: "CASADO" }),
      row(3, { externalId: "PULADO", decision: "skip" }),
    ]);
    const asked = ["CRIADO", "CASADO", "PULADO", "NUNCA"];
    const find = (unitId = c.unitId, tenantId = c.tenantId, viewer = owner(c)) =>
      repo.previousFitIds(tenantId, viewer, unitId, asked);
    expect(await find()).toEqual(new Set());
    const created = change(c, 1);
    await repo.apply(c.tenantId, id, [created], [], [], { viewer: owner(c), at });
    expect(await find()).toEqual(new Set(["CRIADO", "CASADO"]));
    expect(await find(uuidv7())).toEqual(new Set());
    expect(await find(c.unitId, b.tenantId)).toEqual(new Set());
    expect(await repo.previousFitIds(c.tenantId, owner(c), c.unitId, [])).toEqual(new Set());
    // Lançamento de folha só conta para quem a vê, criado ou conciliado.
    const payroll = await newPayrollCategory(c);
    const both = [created.change.entry.id, target];
    await db.admin.query("update entries set category_id = $1 where id = any($2)", [payroll, both]);
    expect(await find(c.unitId, c.tenantId, manager(c))).toEqual(new Set());
    expect(await find(c.unitId, c.tenantId, manager(c, ["VER_FOLHA"]))).toEqual(
      new Set(["CRIADO", "CASADO"]),
    );
    const staff = { userId: await newUser(), actor: actor({ role: "staff" }) };
    expect(await find(c.unitId, c.tenantId, staff)).toEqual(new Set());

    const remove = (entryId: string) =>
      db.admin.query("update entries set deleted_at = now(), deleted_by = $2 where id = $1", [
        entryId,
        c.userId,
      ]);
    await remove(created.change.entry.id);
    expect(await find()).toEqual(new Set(["CASADO"]));
    await remove(target);
    expect(await find()).toEqual(new Set());
    await db.admin.query("update entries set deleted_at = null where tenant_id = $1", [c.tenantId]);
    await repo.markUndone(c.tenantId, id, c.userId);
    expect(await find()).toEqual(new Set());
  });
});

describe("setDecision com reconcile", () => {
  it("só aceita o casado ou um candidato ativo, no recorte, e um para um", async () => {
    const c = await createTenant(db.admin, "Conciliação 5");
    const payroll = await newPayrollCategory(c);
    const first = await existing(c);
    const second = await existing(c, { amount: 800 });
    const outside = await existing(c);
    const secret = await existing(c, { categoryId: payroll });
    const gone = await existing(c, { deleted: true });
    const id = await analyzedOfx(c, [
      row(1, { decision: "skip", candidateEntryIds: [first, second, secret, gone] }),
      row(2, { decision: "skip", candidateEntryIds: [first, second] }),
      badRow(3),
    ]);
    const set = (position: number, entryId?: string, viewer = owner(c), tenantId = c.tenantId) =>
      repo.setDecision(tenantId, id, position, { decision: "reconcile", entryId }, viewer);
    const refused = (reason: string) => ({ ok: false, reason });
    expect(await set(1)).toEqual(refused("invalid_entry"));
    expect(await set(1, "nada")).toEqual(refused("invalid_entry"));
    expect(await set(1, outside)).toEqual(refused("invalid_entry"));
    expect(await set(1, gone)).toEqual(refused("invalid_entry"));
    expect(await set(1, secret, manager(c))).toEqual(refused("invalid_entry"));
    expect(await set(3, first)).toEqual(refused("row_has_error"));
    expect(await set(1, first, owner(b), b.tenantId)).toEqual(refused("not_found"));

    expect(await set(1, first)).toEqual({ ok: true, version: 3 });
    expect(await set(2, first)).toEqual(refused("entry_taken"));
    expect(await set(2, second)).toEqual({ ok: true, version: 4 });
    // Trocar a própria linha não conta como tomada.
    expect(await set(2, second)).toEqual({ ok: true, version: 5 });
    expect((await links(c, id)).slice(0, 2)).toEqual([
      [1, "reconcile", "exact", first],
      [2, "reconcile", "near", second],
    ]);
  });

  it("recusa lançamento de outra direção, de outra unidade ou de outra empresa", async () => {
    const c = await createTenant(db.admin, "Conciliação 6");
    const branch = uuidv7();
    await db.admin.query("insert into units (id, tenant_id, name) values ($1, $2, 'Filial')", [
      branch,
      c.tenantId,
    ]);
    const revenue = await existing(c, { type: "revenue" });
    const away = await existing(c, { unitId: branch });
    const foreign = await existing(b);
    const id = await analyzedOfx(c, [
      row(1, { decision: "skip", candidateEntryIds: [revenue, away, foreign] }),
    ]);
    for (const entryId of [revenue, away, foreign]) {
      expect(
        await repo.setDecision(c.tenantId, id, 1, { decision: "reconcile", entryId }, owner(c)),
      ).toEqual({ ok: false, reason: "invalid_entry" });
    }
  });
});

describe("apply com conciliação", () => {
  it("com diferença põe o sinal e uma versão do canal import, sem criar lançamento", async () => {
    const c = await createTenant(db.admin, "Conciliação 7");
    const target = await existing(c, { amount: 900, flags: ["old_date"] });
    const id = await statement(c, [nearRow(1, target)]);
    // Sem quem confirma, nada é concluído.
    await expect(repo.apply(c.tenantId, id, [], [])).rejects.toThrow("sem quem confirma");
    expect(await applyStatement(c, id)).toEqual({
      applied: true,
      importedCount: 0,
      errorCount: 0,
    });
    expect(await entryState(target)).toEqual({
      flags: ["old_date", "amount_to_review"],
      version: 2,
    });
    expect(await versionsOf(target)).toEqual([
      { version: 2, action: "update", channel: "import", changed_by: c.userId },
    ]);
    expect(await entryCount(id)).toBe(0);
    expect(await applyStatement(c, id)).toEqual({ applied: false });
    expect(await versionsOf(target)).toHaveLength(1);
    const undo = await repo.entriesForUndo(c.tenantId, id);
    expect(undo.map((u) => [u.entry.id, u.reconciled, u.entry.version])).toEqual([
      [target, true, 2],
    ]);
    expect(await repo.entriesForUndo(b.tenantId, id)).toEqual([]);
    // Sinal tirado depois (revisado): nada a desfazer.
    await db.admin.query("update entries set flags = '{}' where id = $1", [target]);
    expect(await repo.entriesForUndo(c.tenantId, id)).toEqual([]);
  });

  it("exata não gera versão e o sinal que já existia não volta no desfazer", async () => {
    const c = await createTenant(db.admin, "Conciliação 8");
    const exact = await existing(c);
    const flagged = await existing(c, { amount: 900, flags: ["amount_to_review"] });
    const id = await statement(c, [exactRow(1, exact), nearRow(2, flagged)]);
    expect(await applyStatement(c, id)).toMatchObject({ applied: true });
    expect(await entryState(exact)).toEqual({ flags: [], version: 1 });
    expect(await entryState(flagged)).toEqual({ flags: ["amount_to_review"], version: 1 });
    expect(await versionsOf(exact)).toEqual([]);
    expect(await versionsOf(flagged)).toEqual([]);
    expect(await repo.entriesForUndo(c.tenantId, id)).toEqual([]);
    expect(await links(c, id)).toEqual([
      [1, "skip", "exact", exact],
      [2, "reconcile", "near", flagged],
    ]);
  });

  it("solta a linha que já não vale: excluído, fora do recorte, valor mudado, repetido", async () => {
    const c = await createTenant(db.admin, "Conciliação 9");
    const payroll = await newPayrollCategory(c);
    const deleted = await existing(c);
    const secret = await existing(c);
    const changed = await existing(c);
    const shared = await existing(c);
    const flipped = await existing(c);
    const id = await statement(c, [
      exactRow(1, deleted),
      exactRow(2, secret),
      exactRow(3, changed),
      exactRow(4, shared),
      nearRow(5, shared),
      nearRow(6, flipped),
    ]);
    await db.admin.query("update entries set deleted_at = now(), deleted_by = $2 where id = $1", [
      deleted,
      c.userId,
    ]);
    await db.admin.query("update entries set category_id = $2 where id = $1", [secret, payroll]);
    await db.admin.query("update entries set amount_cents = 1200, net_cents = 1200 where id = $1", [
      changed,
    ]);
    await db.admin.query(
      "update entries set type = 'revenue', sales_channel_id = $2 where id = $1",
      [flipped, c.salesChannelId],
    );
    expect(await applyStatement(c, id, manager(c))).toMatchObject({
      applied: true,
      importedCount: 0,
    });
    expect(await links(c, id)).toEqual([
      [1, "skip", null, null],
      [2, "skip", null, null],
      [3, "skip", null, null],
      [4, "skip", "exact", shared],
      [5, "skip", null, null],
      [6, "skip", null, null],
    ]);
    for (const entryId of [deleted, secret, changed, shared, flipped]) {
      expect(await versionsOf(entryId)).toEqual([]);
    }
    // A linha solta não some: fica com erro no lote, para a pessoa ver.
    const released = await db.admin.query(
      `select position, status, error_code from import_rows
        where import_id = $1 and status = 'error' order by position`,
      [id],
    );
    expect(released.rows).toEqual(
      [1, 2, 3, 5, 6].map((position) => ({ position, status: "error", error_code: "match_lost" })),
    );
    expect((await repo.findRecord(c.tenantId, id))?.errorCount).toBe(5);
  });

  it("dois lotes no mesmo lançamento, ao mesmo tempo: o segundo solta a linha", async () => {
    const c = await createTenant(db.admin, "Conciliação 10");
    const target = await existing(c, { amount: 900 });
    const one = await statement(c, [nearRow(1, target)]);
    const two = await statement(c, [nearRow(1, target)]);
    const client = await db.admin.connect();
    try {
      await client.query("begin");
      await client.query("select 1 from entries where id = $1 for update", [target]);
      const running = Promise.all([applyStatement(c, one), applyStatement(c, two)]);
      let blocked = 0;
      for (let attempt = 0; attempt < 200 && blocked < 2; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        blocked = await scalar(
          "select count(*)::int as n from pg_stat_activity where wait_event_type = 'Lock'",
          [],
        );
      }
      expect(blocked).toBeGreaterThanOrEqual(2);
      await client.query("commit");
      expect((await running).map((r) => r.applied)).toEqual([true, true]);
    } finally {
      client.release();
    }
    const kinds = [...(await links(c, one)), ...(await links(c, two))].map((l) => l[2]);
    expect(kinds.sort()).toEqual(["near", null].sort());
    expect(await versionsOf(target)).toHaveLength(1);
  });

  it("linha recusada pelo domínio não fica casada", async () => {
    const c = await createTenant(db.admin, "Conciliação 11");
    const target = await existing(c);
    const id = await statement(c, [row(1, { matchEntryId: target, matchKind: "exact" })]);
    await repo.apply(c.tenantId, id, [], [], [{ position: 1, errorCode: "fee_exceeds_amount" }], {
      viewer: owner(c),
      at,
    });
    expect(await links(c, id)).toEqual([[1, "skip", null, null]]);
  });
});

describe("lote com lançamento sensível casado ou candidato", () => {
  it("conta como sensível; id que não se resolve também", async () => {
    const c = await createTenant(db.admin, "Conciliação 12");
    const payroll = await newPayrollCategory(c);
    const plain = await existing(c);
    const secret = await existing(c, { categoryId: payroll });
    const without = manager(c);
    const sees = async (rows: ImportRowDraft[]) => {
      const id = await analyzedOfx(c, rows);
      return (await repo.findForActor(c.tenantId, id, without))?.canSeeRows;
    };
    expect(await sees([exactRow(1, plain)])).toBe(true);
    expect(await sees([row(1, { decision: "skip", candidateEntryIds: [plain] })])).toBe(true);
    expect(await sees([exactRow(1, secret)])).toBe(false);
    expect(await sees([row(1, { decision: "skip", candidateEntryIds: [plain, secret] })])).toBe(
      false,
    );
    expect(await sees([row(1, { decision: "skip", candidateEntryIds: [uuidv7()] })])).toBe(false);
  });
});

describe("conciliação: correções da revisão", () => {
  it("voltar para import ou skip desfaz a escolha entre candidatos, e não o casado da análise", async () => {
    const c = await createTenant(db.admin, "Revisão 1");
    const first = await existing(c);
    const second = await existing(c);
    const matched = await existing(c);
    const id = await analyzedOfx(c, [
      row(1, { decision: "skip", candidateEntryIds: [first, second] }),
      row(2, { decision: "skip", candidateEntryIds: [first, second] }),
      exactRow(3, matched),
    ]);
    const set = (position: number, decision: "import" | "skip" | "reconcile", entryId?: string) =>
      repo.setDecision(c.tenantId, id, position, { decision, entryId }, owner(c));
    for (const back of ["skip", "import"] as const) {
      expect(await set(1, "reconcile", first)).toMatchObject({ ok: true });
      expect(await set(1, back)).toMatchObject({ ok: true });
      expect((await links(c, id))[0]).toEqual([1, back, null, null]);
    }
    expect(await set(2, "reconcile", first)).toMatchObject({ ok: true });
    expect(await set(1, "skip")).toMatchObject({ ok: true });
    expect(await set(3, "import")).toMatchObject({ ok: true });
    expect(await set(3, "skip")).toMatchObject({ ok: true });
    expect(await links(c, id)).toEqual([
      [1, "skip", null, null],
      [2, "reconcile", "exact", first],
      [3, "skip", "exact", matched],
    ]);
  });

  it("lançamento já conciliado em outro lote, ou criado por extrato, está tomado", async () => {
    const c = await createTenant(db.admin, "Revisão 2");
    const target = await existing(c);
    const done = await statement(c, [exactRow(1, target), row(2)]);
    const created = change(c, 2);
    const createdId = created.change.entry.id;
    const id = await analyzedOfx(c, [
      row(1, {
        occurredOn: "2026-11-01",
        decision: "skip",
        candidateEntryIds: [target, createdId],
      }),
    ]);
    await repo.apply(c.tenantId, done, [created], [], [], { viewer: owner(c), at });
    const set = (entryId: string) =>
      repo.setDecision(c.tenantId, id, 1, { decision: "reconcile", entryId }, owner(c));
    expect(await set(target)).toEqual({ ok: false, reason: "entry_taken" });
    expect(await set(createdId)).toEqual({ ok: false, reason: "entry_taken" });
    await repo.markUndone(c.tenantId, done, c.userId);
    expect(await set(target)).toMatchObject({ ok: true });
  });

  it("solta a linha cuja diferença passou do limite; no limite, concilia", async () => {
    const c = await createTenant(db.admin, "Revisão 3");
    const within = await existing(c, { amount: 1000 + RECONCILE_NEAR_MAX_CENTS });
    const beyond = await existing(c, { amount: 1001 + RECONCILE_NEAR_MAX_CENTS });
    const id = await statement(c, [nearRow(1, within), nearRow(2, beyond)]);
    expect(await applyStatement(c, id)).toMatchObject({ applied: true });
    expect(await links(c, id)).toEqual([
      [1, "reconcile", "near", within],
      [2, "skip", null, null],
    ]);
    expect(await entryState(beyond)).toEqual({ flags: [], version: 1 });
    expect(await versionsOf(beyond)).toEqual([]);
  });

  it("a gravação não espera quem só referencia o lançamento (chave estrangeira)", async () => {
    const c = await createTenant(db.admin, "Revisão 4");
    const target = await existing(c, { amount: 900 });
    const id = await statement(c, [nearRow(1, target)]);
    const client = await db.admin.connect();
    try {
      await client.query("begin");
      // A trava que a checagem de uma FK para o lançamento segura até o commit.
      await client.query("select 1 from entries where id = $1 for key share", [target]);
      const running = applyStatement(c, id);
      const waited = await Promise.race([
        running.then(() => false),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 3000)),
      ]);
      await client.query("commit");
      await running;
      expect(waited).toBe(false);
    } finally {
      client.release();
    }
  });
});
