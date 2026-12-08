import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { uuidv7 } from "../src/uuid";
import { asTenant, attempt, startTestDatabase, type TestDatabase } from "./database";
import { createTenant, type TenantFixture } from "./fixtures";

const UNIQUE_VIOLATION = "23505";
const FK_VIOLATION = "23503";
const CHECK_VIOLATION = "23514";

let db: TestDatabase;
let a: TenantFixture;
let b: TenantFixture;

beforeAll(async () => {
  db = await startTestDatabase();
  a = await createTenant(db.admin, "Restaurante A");
  b = await createTenant(db.admin, "Restaurante B");
});

afterAll(async () => {
  await db?.stop();
});

/** Insere uma linha com as colunas informadas (nomes fixos do teste, valores parametrizados). */
function insert(table: string, values: Record<string, unknown>) {
  const columns = Object.keys(values);
  return db.admin.query(
    `insert into ${table} (${columns.join(", ")})
     values (${columns.map((_, index) => `$${index + 1}`).join(", ")})`,
    Object.values(values),
  );
}

const entry = (f: TenantFixture, extra: Record<string, unknown>) =>
  insert("entries", {
    id: uuidv7(),
    tenant_id: f.tenantId,
    unit_id: f.unitId,
    type: "expense",
    occurred_on: "2026-10-27",
    paid_on: "2026-10-27",
    description: "Importado",
    amount_cents: 100,
    net_cents: 100,
    created_by: f.userId,
    ...extra,
  });

const batch = (f: TenantFixture, extra: Record<string, unknown> = {}) =>
  insert("imports", {
    id: uuidv7(),
    tenant_id: f.tenantId,
    unit_id: f.unitId,
    kind: "spreadsheet_entries",
    status: "analyzing",
    source: "web",
    file_key: "imports/k",
    file_name: "planilha.csv",
    file_sha256: "0".repeat(64),
    file_size: 10,
    created_by: f.userId,
    ...extra,
  });

const row = (f: TenantFixture, extra: Record<string, unknown> = {}) =>
  insert("import_rows", {
    id: uuidv7(),
    tenant_id: f.tenantId,
    import_id: f.importId,
    position: 50,
    cells: "[]",
    status: "ok",
    decision: "import",
    ...extra,
  });

const document = (f: TenantFixture, key: string, extra: Record<string, unknown>) =>
  insert("fiscal_documents", {
    id: uuidv7(),
    tenant_id: f.tenantId,
    access_key: key.padStart(44, "7"),
    source: "ai_reading",
    created_by: f.userId,
    ...extra,
  });

describe("lançamento com origem de importação (migration 0029, RF35)", () => {
  it("recusa lançamento com importação e mensagem de origem ao mesmo tempo", async () => {
    await expect(
      entry(a, { import_id: a.importId, inbound_message_id: a.inboundMessageId, position: 7 }),
    ).rejects.toMatchObject({
      code: CHECK_VIOLATION,
      constraint: "entries_origin_exclusive_check",
    });
  });

  it("recusa lançamento com importação e chave de tentativa do painel", async () => {
    await expect(
      entry(a, { import_id: a.importId, client_request_id: uuidv7(), position: 8 }),
    ).rejects.toMatchObject({
      code: CHECK_VIOLATION,
      constraint: "entries_origin_exclusive_check",
    });
  });

  it("a mesma linha da importação não gera dois lançamentos", async () => {
    await entry(a, { import_id: a.importId, position: 1 });
    await expect(entry(a, { import_id: a.importId, position: 1 })).rejects.toMatchObject({
      code: UNIQUE_VIOLATION,
      constraint: "entries_import_position_unique",
    });
  });

  it("recusa lançamento apontando para importação de outra empresa", async () => {
    await expect(entry(a, { import_id: b.importId, position: 2 })).rejects.toMatchObject({
      code: FK_VIOLATION,
      constraint: "entries_import_fk",
    });
  });
});

describe("tabelas de importação", () => {
  it.each([
    ["unidade", () => ({ unit_id: b.unitId }), "imports_unit_fk"],
    ["mensagem", () => ({ inbound_message_id: b.inboundMessageId }), "imports_inbound_message_fk"],
  ])("recusa importação com %s de outra empresa", async (_, extra, constraint) => {
    await expect(batch(a, extra())).rejects.toMatchObject({ code: FK_VIOLATION, constraint });
  });

  it.each([
    ["importação", () => ({ import_id: b.importId }), "import_rows_import_fk"],
    [
      "forma de pagamento",
      () => ({ payment_method_id: b.paymentMethodId }),
      "import_rows_payment_method_fk",
    ],
    [
      "canal de venda",
      () => ({ sales_channel_id: b.salesChannelId }),
      "import_rows_sales_channel_fk",
    ],
  ])("recusa linha com %s de outra empresa", async (_, extra, constraint) => {
    await expect(row(a, extra())).rejects.toMatchObject({ code: FK_VIOLATION, constraint });
  });

  it("recusa linha com categoria própria de outra empresa", async () => {
    await expect(row(a, { category_id: b.categoryId })).rejects.toMatchObject({
      code: FK_VIOLATION,
    });
  });

  it("aceita linha com categoria do sistema ou da própria empresa", async () => {
    const systemId = uuidv7();
    await insert("categories", {
      id: systemId,
      tenant_id: null,
      name: "Do sistema",
      kind: "expense",
      dre_group: "outras",
    });
    for (const [position, categoryId] of [
      [80, systemId],
      [81, a.categoryId],
    ] as const) {
      await expect(row(a, { position, category_id: categoryId })).resolves.toMatchObject({
        rowCount: 1,
      });
    }
  });

  it("recusa posição repetida na mesma importação", async () => {
    await row(a, { position: 60 });
    await expect(row(a, { position: 60 })).rejects.toMatchObject({
      code: UNIQUE_VIOLATION,
      constraint: "import_rows_import_position_unique",
    });
  });

  it.each([
    ["kind", "pdf"],
    ["status", "done"],
    ["source", "email"],
    ["mapping_source", "sistema"],
  ])("recusa importação com %s fora da lista", async (column, value) => {
    await expect(batch(a, { [column]: value })).rejects.toMatchObject({ code: CHECK_VIOLATION });
  });

  it.each([
    ["status", "novo"],
    ["decision", "merge"],
    ["match_kind", "far"],
    ["direction", "transfer"],
  ])("recusa linha com %s fora da lista", async (column, value) => {
    await expect(row(a, { position: 70, [column]: value })).rejects.toMatchObject({
      code: CHECK_VIOLATION,
    });
  });

  it("a chave de tentativa e a mensagem de origem não se repetem", async () => {
    const key = uuidv7();
    await batch(a, { client_request_id: key });
    await expect(batch(a, { client_request_id: key })).rejects.toMatchObject({
      code: UNIQUE_VIOLATION,
      constraint: "imports_client_request_unique",
    });
    await batch(a, { source: "whatsapp", inbound_message_id: a.inboundMessageId });
    await expect(
      batch(a, { source: "whatsapp", inbound_message_id: a.inboundMessageId }),
    ).rejects.toMatchObject({
      code: UNIQUE_VIOLATION,
      constraint: "imports_inbound_message_unique",
    });
  });

  it("o papel app não apaga o lote, mas reescreve as próprias linhas (a análise)", async () => {
    await asTenant(db.app, a.tenantId, async (client) => {
      const id = uuidv7();
      await client.query(
        `insert into imports (id, tenant_id, unit_id, kind, status, source, file_key, file_name,
           file_sha256, file_size, created_by)
         values ($1, $2, $3, 'sales_report', 'analyzing', 'web', 'k', 'v.csv', 'h', 1, $4)`,
        [id, a.tenantId, a.unitId, a.userId],
      );
      await client.query(
        `insert into import_rows (id, tenant_id, import_id, position, cells, status, decision)
         values ($1, $2, $3, 1, '[]', 'ok', 'import')`,
        [uuidv7(), a.tenantId, id],
      );
      for (const statement of [
        "update import_rows set decision = 'skip' where import_id = $1",
        "select 1 from import_rows where import_id = $1",
        "delete from import_rows where import_id = $1",
        "update imports set status = 'failed' where id = $1",
        "select 1 from imports where id = $1",
      ]) {
        expect((await client.query(statement, [id])).rowCount, statement).toBe(1);
      }
      expect(await attempt(client, "delete from imports where id = $1", [id])).toEqual({
        error: "42501",
      });
    });
  });
});

describe("conciliação nas linhas de importação (migration 0030, RF35.Obs5)", () => {
  it("guarda o lançamento casado, os candidatos e a decisão de conciliar", async () => {
    await entry(a, { id: uuidv7(), import_id: a.importId, position: 90 });
    const { rows } = await db.admin.query(
      "select id from entries where tenant_id = $1 and position = 90",
      [a.tenantId],
    );
    await expect(
      row(a, {
        position: 91,
        decision: "reconcile",
        match_entry_id: rows[0].id,
        match_kind: "near",
        candidate_entry_ids: [rows[0].id],
      }),
    ).resolves.toMatchObject({ rowCount: 1 });
  });

  it("linha sem conciliação nasce sem candidatos e sem sinal posto", async () => {
    await row(a, { position: 92 });
    const { rows } = await db.admin.query(
      "select candidate_entry_ids, match_flagged from import_rows where import_id = $1 and position = 92",
      [a.importId],
    );
    expect(rows[0]).toEqual({ candidate_entry_ids: [], match_flagged: false });
  });

  it("recusa linha casada com lançamento de outra empresa", async () => {
    const id = uuidv7();
    await entry(b, { id, import_id: b.importId, position: 93 });
    await expect(row(a, { position: 93, match_entry_id: id })).rejects.toMatchObject({
      code: FK_VIOLATION,
      constraint: "import_rows_match_entry_fk",
    });
  });
});

describe("índice do lançamento casado (migration 0030)", () => {
  it("é parcial por empresa e lançamento", async () => {
    const { rows } = await db.admin.query(
      "select indexdef from pg_indexes where indexname = 'import_rows_tenant_match_idx'",
    );
    expect(rows[0]?.indexdef).toContain("(tenant_id, match_entry_id)");
    expect(rows[0]?.indexdef).toContain("WHERE (match_entry_id IS NOT NULL)");
  });
});

describe("nota fiscal com origem de importação", () => {
  it("aceita a nota vinda de importação, sem mensagem", async () => {
    await expect(document(a, "1", { import_id: a.importId })).resolves.toMatchObject({
      rowCount: 1,
    });
  });

  it.each([
    ["sem origem", () => ({})],
    [
      "com as duas origens",
      () => ({ import_id: a.importId, inbound_message_id: a.inboundMessageId }),
    ],
  ])("recusa nota %s", async (_, extra) => {
    await expect(document(a, "2", extra())).rejects.toMatchObject({
      code: CHECK_VIOLATION,
      constraint: "fiscal_documents_origin_check",
    });
  });

  it("recusa nota apontando para importação de outra empresa", async () => {
    await expect(document(a, "3", { import_id: b.importId })).rejects.toMatchObject({
      code: FK_VIOLATION,
      constraint: "fiscal_documents_import_fk",
    });
  });
});
