import type { Actor, ImportViewer } from "@app/core";
import { createDatabase, seedSystemCategories, uuidv7 } from "@app/db";
import { startTestDatabase, type TestDatabase } from "@app/db/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAnalyzeImport } from "../src/modules/imports/analyze-import";
import { createApplyImport } from "../src/modules/imports/apply-import";
import { createFailStuckImport } from "../src/modules/imports/fail-stuck-import";
import {
  captureLogger,
  clock,
  csv,
  expenseCsv,
  type ImportTenant,
  importsWorld,
  MAPPING,
  type OfxLine,
  ofx,
  seedImportTenant,
  withColumns,
  xlsx,
} from "./support/imports-world";

let db: TestDatabase;

beforeAll(async () => {
  db = await startTestDatabase();
  await seedSystemCategories(createDatabase(db.admin));
});
afterAll(async () => {
  await db?.stop();
});

const entriesOf = async (t: ImportTenant) =>
  (
    await db.admin.query(
      `select e.*, c.name as category_name from entries e
       left join categories c on c.id = e.category_id
       where e.tenant_id = $1 order by e.position, e.created_at`,
      [t.tenantId],
    )
  ).rows;

const rowsOf = async (t: ImportTenant, importId: string) =>
  (
    await db.admin.query(
      `select r.*, c.name as category_name from import_rows r
       left join categories c on c.id = r.category_id
       where r.tenant_id = $1 and r.import_id = $2 order by r.position`,
      [t.tenantId, importId],
    )
  ).rows;

const systemCategory = async (name: string): Promise<string> =>
  (await db.admin.query("select id from categories where tenant_id is null and name = $1", [name]))
    .rows[0].id;

const total = (rows: { amount_cents: string }[]) =>
  rows.reduce((sum, row) => sum + Number(row.amount_cents), 0);

const ownerViewer = (t: ImportTenant): ImportViewer => {
  const actor: Actor = { role: "owner", permissions: [], units: "all", panelAccess: true };
  return { userId: t.ownerId, actor };
};
const managerViewer = (t: ImportTenant): ImportViewer => ({
  userId: t.managerId,
  actor: { role: "manager", permissions: [], units: [t.unitId], panelAccess: true },
});

const previewOf = async (importId: string) =>
  (await db.admin.query("select preview from imports where id = $1", [importId])).rows[0].preview;

describe("prévia do arquivo guardada pela análise", () => {
  it("cabeçalho e 5 linhas sem CPF, células de até 80 caracteres, também sem mapeamento", async () => {
    const t = await seedImportTenant(db);
    const w = importsWorld(db, { mappings: [{ error: "mapping_failed" }, MAPPING] });
    const long = "x".repeat(300);
    const bytes = csv([
      `Data;${long};Valor`,
      "01/11/2026;CPF 123.456.789-09;1,00",
      ...Array.from({ length: 8 }, (_, i) => `02/11/2026;${long};${i + 1},00`),
    ]);
    const record = await w.upload(t, bytes);
    const job = { tenantId: t.tenantId, importId: record.id };
    await w.analyze(job);
    const preview = await previewOf(record.id);
    expect(preview.headerRow).toBe(0);
    expect(preview.header).toEqual(["Data", "x".repeat(80), "Valor"]);
    expect(preview.sample).toHaveLength(5);
    expect(preview.sample[0]).toEqual(["01/11/2026", "CPF", "1,00"]);
    expect(preview.sample[1]?.[1]).toBe("x".repeat(80));

    const { version } = await w.read(t, record.id);
    await w.imports.setMapping(t.tenantId, record.id, { mapping: MAPPING }, version);
    await w.analyze(job);
    expect(await previewOf(record.id)).toEqual(preview);
  });
});

describe("o mesmo arquivo em dois lotes antes de confirmar", () => {
  it("o segundo grava tudo, marcado como possível duplicidade", async () => {
    const t = await seedImportTenant(db);
    const w = importsWorld(db, { mappings: [MAPPING, MAPPING] });
    const bytes = expenseCsv(3);
    const first = await w.upload(t, bytes, { sha: "gêmeo" });
    const second = await w.upload(t, bytes, { sha: "gêmeo" });
    for (const { id } of [first, second]) await w.analyze({ tenantId: t.tenantId, importId: id });
    expect(await w.read(t, second.id)).toMatchObject({ duplicate_count: 0 });
    for (const { id } of [first, second]) {
      await w.confirm(t, id);
      await w.apply({ tenantId: t.tenantId, importId: id });
    }
    const entries = await entriesOf(t);
    expect(entries).toHaveLength(6);
    const flagged = (importId: string) =>
      entries
        .filter((e) => e.import_id === importId)
        .map((e) => e.flags.includes("possible_duplicate"));
    expect(flagged(first.id)).toEqual([false, false, false]);
    expect(flagged(second.id)).toEqual([true, true, true]);
  });

  it("a duplicata forçada mantém o sinal e não passa o sinal para a linha nova igual", async () => {
    const t = await seedImportTenant(db);
    const w = importsWorld(db, { mappings: [MAPPING, MAPPING] });
    await w.runAll(t, csv(["Data;Descrição;Valor", "01/11/2026;Gás;10,00"]));
    const record = await w.upload(
      t,
      csv(["Data;Descrição;Valor", "01/11/2026;Gás;10,00", "01/11/2026;Gás;10,00"]),
    );
    const job = { tenantId: t.tenantId, importId: record.id };
    await w.analyze(job);
    // Pula a duplicata (posição 2): a outra continua sem sinal.
    await w.confirm(t, record.id);
    await w.apply(job);
    const saved = (await entriesOf(t)).filter((e) => e.import_id === record.id);
    expect(saved.map((e) => [e.position, e.flags.includes("possible_duplicate")])).toEqual([
      [3, false],
    ]);
  });

  it("a conferência usa o recorte de quem confirma: folha não marca para o gerente", async () => {
    const t = await seedImportTenant(db);
    const w = importsWorld(db, { mappings: [MAPPING, withColumns({ category: 3 })] });
    const record = await w.upload(t, csv(["Data;Descrição;Valor", "04/11/2026;Maria;2000,00"]), {
      userId: t.managerId,
    });
    const job = { tenantId: t.tenantId, importId: record.id };
    await w.analyze(job);
    // O salário igual chega depois da análise.
    await w.runAll(t, csv(["Data;Descrição;Valor;Categoria", "04/11/2026;Maria;2000,00;Salários"]));
    await w.confirm(t, record.id, t.managerId);
    await w.apply(job);
    const saved = (await entriesOf(t)).filter((e) => e.import_id === record.id);
    expect(saved).toHaveLength(1);
    expect(saved[0]?.flags).not.toContain("possible_duplicate");
  });
});

describe("análise e gravação (RF35)", () => {
  it("CA01 e CA02: 120 linhas com a soma do arquivo; o mesmo arquivo depois é todo duplicado", async () => {
    const t = await seedImportTenant(db);
    const w = importsWorld(db, { mappings: [MAPPING, MAPPING] });
    const first = await w.upload(t, expenseCsv(120), { sha: "mesmo" });
    const job = { tenantId: t.tenantId, importId: first.id };
    expect(await w.analyze(job)).toBe("done");
    expect(await w.read(t, first.id)).toMatchObject({
      status: "awaiting_confirmation",
      row_count: 120,
      duplicate_count: 0,
      error_count: 0,
      mapping_source: "ai",
      error_code: null,
    });
    // Nada é gravado antes de confirmar (RF35.R3).
    expect(await entriesOf(t)).toHaveLength(0);
    expect(w.mapper.calls[0]?.sample).toHaveLength(5);

    await w.confirm(t, first.id);
    expect(await w.apply(job)).toBe("done");
    expect(await w.read(t, first.id)).toMatchObject({ status: "completed", imported_count: 120 });
    const entries = await entriesOf(t);
    expect(entries).toHaveLength(120);
    // 1,50 + 2,50 + ... + 120,50
    expect(total(entries)).toBe((120 * 121 * 100) / 2 + 120 * 50);
    // Posição = linha do arquivo (o cabeçalho é a linha 1).
    expect(entries[0]).toMatchObject({
      position: 2,
      description: "Compra 1",
      category_name: "Outras despesas",
      flags: ["category_to_review"],
      created_by: t.ownerId,
      import_id: first.id,
    });
    const versions = await db.admin.query(
      "select distinct channel, changed_by from entry_versions where tenant_id = $1",
      [t.tenantId],
    );
    expect(versions.rows).toEqual([{ channel: "import", changed_by: t.ownerId }]);
    // Uma chamada de mapeamento e uma de classificação.
    const usage = await db.admin.query(
      "select inbound_message_id from ai_usage where tenant_id = $1",
      [t.tenantId],
    );
    expect(usage.rows).toEqual([{ inbound_message_id: null }, { inbound_message_id: null }]);

    const second = await w.upload(t, expenseCsv(120), { sha: "mesmo" });
    await w.analyze({ tenantId: t.tenantId, importId: second.id });
    expect(await w.read(t, second.id)).toMatchObject({ row_count: 120, duplicate_count: 120 });
    const rows = await rowsOf(t, second.id);
    expect(rows.every((r) => r.status === "duplicate" && r.decision === "skip")).toBe(true);
    expect(await w.imports.previousSameFile(t.tenantId, "mesmo", second.id)).toMatchObject({
      id: first.id,
    });
    await w.confirm(t, second.id);
    await w.apply({ tenantId: t.tenantId, importId: second.id });
    expect(await entriesOf(t)).toHaveLength(120);
  });

  it("o mesmo job rodando ao mesmo tempo (dois workers) não cria lançamento a mais", async () => {
    const t = await seedImportTenant(db);
    const w = importsWorld(db, { mappings: [MAPPING, MAPPING] });
    const record = await w.upload(t, expenseCsv(30));
    const job = { tenantId: t.tenantId, importId: record.id };
    expect(await Promise.all([w.analyze(job), w.analyze(job)])).toContain("done");
    expect(await rowsOf(t, record.id)).toHaveLength(30);
    await w.confirm(t, record.id);
    const outcomes = await Promise.all([w.apply(job), w.apply(job)]);
    expect(outcomes.sort()).toEqual(["done", "skipped"]);
    expect(await w.apply(job)).toBe("skipped");
    expect(await entriesOf(t)).toHaveLength(30);
  });

  it("XLSX: célula numérica usa ponto decimal, qualquer que seja o mapeamento", async () => {
    const t = await seedImportTenant(db);
    const w = importsWorld(db);
    const bytes = xlsx([
      ["Data", "Descrição", "Valor"],
      ["01/11/2026", "Gás", { n: "12.345" }],
      [{ n: "46327" }, "Água", { n: "1500" }],
    ]);
    const record = await w.upload(t, bytes, { fileName: "planilha.xlsx" });
    await w.analyze({ tenantId: t.tenantId, importId: record.id });
    const rows = await rowsOf(t, record.id);
    expect(rows.map((r) => [r.position, r.status, r.amount_cents])).toEqual([
      [2, "ok", "1235"],
      [3, "ok", "150000"],
    ]);
  });

  it("cabeçalho é a primeira linha não vazia; linhas vazias somem sem mudar as posições", async () => {
    const t = await seedImportTenant(db);
    const w = importsWorld(db);
    const record = await w.upload(
      t,
      csv([";;", "Data;Descrição;Valor", "01/11/2026;A;1,00", ";;", "02/11/2026;B;2,00", ";;"]),
    );
    await w.analyze({ tenantId: t.tenantId, importId: record.id });
    const rows = await rowsOf(t, record.id);
    expect(rows.map((r) => [r.position, r.status, r.error_code])).toEqual([
      [3, "ok", null],
      [5, "ok", null],
    ]);
    expect(await w.read(t, record.id)).toMatchObject({ row_count: 2, error_count: 0 });
    expect((await w.read(t, record.id)).mapping).toMatchObject({ headerRow: 1 });
  });

  it("IA sem mapeamento aguarda a pessoa; o mapeamento dela é usado sem IA", async () => {
    const t = await seedImportTenant(db);
    const w = importsWorld(db, { mappings: [{ error: "mapping_failed" }] });
    const record = await w.upload(t, expenseCsv(3));
    const job = { tenantId: t.tenantId, importId: record.id };
    await w.analyze(job);
    expect(await w.read(t, record.id)).toMatchObject({
      status: "awaiting_confirmation",
      error_code: "mapping_needed",
      mapping: null,
    });
    expect(await rowsOf(t, record.id)).toHaveLength(0);
    const usage = await db.admin.query("select 1 from ai_usage where tenant_id = $1", [t.tenantId]);
    expect(usage.rows).toHaveLength(1);

    const { version } = await w.read(t, record.id);
    await w.imports.setMapping(t.tenantId, record.id, { mapping: MAPPING }, version);
    await w.analyze(job);
    expect(w.mapper.calls).toHaveLength(1);
    expect(await rowsOf(t, record.id)).toHaveLength(3);
    expect(await w.read(t, record.id)).toMatchObject({ mapping_source: "user", error_code: null });
  });

  it("categoria do arquivo vale; a IA classifica descrições distintas e nunca recebe a sensível", async () => {
    const t = await seedImportTenant(db);
    const w = importsWorld(db, {
      mappings: [withColumns({ category: 3 })],
      categorizations: [["Mercearia", null]],
    });
    const record = await w.upload(
      t,
      csv([
        "Data;Descrição;Valor;Categoria",
        "01/11/2026;Arroz;10,00;",
        "02/11/2026;Arroz;11,00;",
        "03/11/2026;Coisa;12,00;",
        "04/11/2026;Maria;2000,00;Salários",
      ]),
    );
    await w.analyze({ tenantId: t.tenantId, importId: record.id });
    expect(w.categorizer.calls).toHaveLength(1);
    expect(w.categorizer.calls[0]?.items.map((i) => i.description)).toEqual(["Arroz", "Coisa"]);
    expect(w.categorizer.calls[0]?.categories).toContain("Mercearia");
    expect(w.categorizer.calls[0]?.categories).not.toContain("Salários");
    expect(w.categorizer.calls[0]?.categories).not.toContain("Pró-labore");
    const rows = await rowsOf(t, record.id);
    expect(rows.map((r) => [r.category_name, r.flags])).toEqual([
      ["Mercearia", []],
      ["Mercearia", []],
      ["Outras despesas", ["category_to_review"]],
      ["Salários", []],
    ]);
  });

  it("gerente sem VER_FOLHA: folha é recusada e o salário já lançado não marca duplicata", async () => {
    const t = await seedImportTenant(db);
    const bytes = csv(["Data;Descrição;Valor;Categoria", "04/11/2026;Maria;2000,00;Salários"]);
    const mapping = withColumns({ category: 3 });
    const w = importsWorld(db, { mappings: [mapping, mapping, MAPPING] });
    await w.runAll(t, bytes);
    expect(await entriesOf(t)).toHaveLength(1);

    const named = await w.upload(t, bytes, { userId: t.managerId });
    await w.analyze({ tenantId: t.tenantId, importId: named.id });
    expect(await rowsOf(t, named.id)).toMatchObject([
      { status: "error", error_code: "category_not_allowed" },
    ]);

    // Sem a coluna de categoria, vira despesa comum e não é comparada com o salário.
    const blind = await w.upload(t, bytes, { userId: t.managerId });
    await w.analyze({ tenantId: t.tenantId, importId: blind.id });
    expect(await rowsOf(t, blind.id)).toMatchObject([{ status: "ok", decision: "import" }]);
  });

  it("quem confirma sem poder lançar folha não grava a linha sensível", async () => {
    const t = await seedImportTenant(db);
    const w = importsWorld(db, { mappings: [withColumns({ category: 3 })] });
    const record = await w.upload(
      t,
      csv([
        "Data;Descrição;Valor;Categoria",
        "04/11/2026;Maria;2000,00;Salários",
        "04/11/2026;Arroz;10,00;Mercearia",
      ]),
    );
    const job = { tenantId: t.tenantId, importId: record.id };
    await w.analyze(job);
    await w.confirm(t, record.id, t.managerId);
    await w.apply(job);
    expect(await entriesOf(t)).toMatchObject([{ description: "Arroz", created_by: t.managerId }]);
    expect(await w.read(t, record.id)).toMatchObject({ imported_count: 1, error_count: 1 });
  });

  it("ensaio da gravação: taxa maior que o valor aparece como erro na prévia", async () => {
    const t = await seedImportTenant(db);
    const w = importsWorld(db, {
      mappings: [withColumns({ paymentMethod: 3 }, { direction: "all_revenue" })],
    });
    const record = await w.upload(
      t,
      csv(["Data;Descrição;Valor;Forma", "01/11/2026;Venda;10,00;Boleto caro"]),
    );
    await w.analyze({ tenantId: t.tenantId, importId: record.id });
    expect(await rowsOf(t, record.id)).toMatchObject([
      { status: "error", error_code: "fee_exceeds_amount", decision: "skip" },
    ]);
  });

  it("cadastro mudou antes de gravar: forma e canal inativos caem no padrão", async () => {
    const t = await seedImportTenant(db);
    const w = importsWorld(db, {
      mappings: [withColumns({ paymentMethod: 3, salesChannel: 4 }, { direction: "all_revenue" })],
    });
    const record = await w.upload(
      t,
      csv(["Data;Descrição;Valor;Forma;Canal", "01/11/2026;Venda;100,00;Pix;iFood"]),
    );
    const job = { tenantId: t.tenantId, importId: record.id };
    await w.analyze(job);
    await w.confirm(t, record.id);
    await db.admin.query("update sales_channels set status = 'inactive' where id = $1", [
      t.appChannelId,
    ]);
    await db.admin.query("update payment_methods set status = 'inactive' where id = $1", [t.pixId]);
    await w.apply(job);
    const [entry] = await entriesOf(t);
    expect(entry).toMatchObject({ sales_channel_id: t.salonId, net_cents: "10000" });
    expect(entry.payment_method_id).not.toBe(t.pixId);
    expect(entry.flags).toContain("channel_to_review");
  });

  it("fornecedor novo é criado uma vez e o existente é reaproveitado", async () => {
    const t = await seedImportTenant(db);
    await db.admin.query("insert into suppliers (id, tenant_id, name) values ($1, $2, $3)", [
      uuidv7(),
      t.tenantId,
      "Atacadão",
    ]);
    const w = importsWorld(db, { mappings: [withColumns({ supplier: 3 })] });
    await w.runAll(
      t,
      csv([
        "Data;Descrição;Valor;Fornecedor",
        "01/11/2026;A;1,00;atacadao",
        "01/11/2026;B;2,00;Feira Nova",
        "01/11/2026;C;3,00;feira  nova",
      ]),
    );
    const { rows } = await db.admin.query(
      "select name from suppliers where tenant_id = $1 order by name",
      [t.tenantId],
    );
    expect(rows.map((r) => r.name)).toEqual(["Atacadão", "Feira Nova"]);
    expect((await entriesOf(t)).every((e) => e.supplier_id !== null)).toBe(true);
  });

  it("fornecedor criado no meio: a gravação desfaz tudo e a retentativa relê o cadastro", async () => {
    const t = await seedImportTenant(db);
    const w = importsWorld(db, { mappings: [withColumns({ supplier: 3 })] });
    const record = await w.upload(
      t,
      csv(["Data;Descrição;Valor;Fornecedor", "01/11/2026;A;1,00;Feira Nova"]),
    );
    const job = { tenantId: t.tenantId, importId: record.id };
    await w.analyze(job);
    await w.confirm(t, record.id);
    const stale = await w.analyzeDeps.store.loadCatalog(t.tenantId);
    await db.admin.query("insert into suppliers (id, tenant_id, name) values ($1, $2, $3)", [
      uuidv7(),
      t.tenantId,
      "Feira Nova",
    ]);
    let reads = 0;
    const realApplyAuthorized = w.analyzeDeps.imports.applyAuthorized;
    if (!realApplyAuthorized) throw new Error("applyAuthorized ausente");
    const apply = createApplyImport({
      ...w.analyzeDeps,
      imports: {
        ...w.analyzeDeps.imports,
        applyAuthorized: (input) =>
          realApplyAuthorized({
            ...input,
            prepare: (ctx) => input.prepare(reads++ === 0 ? { ...ctx, catalog: stale } : ctx),
          }),
      },
    });
    await expect(apply(job, { retryCount: 0, retryLimit: 1 })).rejects.toThrow();
    expect(await entriesOf(t)).toHaveLength(0);
    expect(await apply(job, { retryCount: 1, retryLimit: 1 })).toBe("done");
    expect(await entriesOf(t)).toHaveLength(1);
    expect(w.logs.join("")).not.toContain("Feira");
  });

  it("linhas vazias no meio não contam no limite de 5.000", async () => {
    const t = await seedImportTenant(db);
    const w = importsWorld(db);
    const lines = new TextDecoder().decode(expenseCsv(5000)).split("\r\n");
    lines.splice(10, 0, ";;", ";;");
    const record = await w.upload(t, csv(lines));
    await w.analyze({ tenantId: t.tenantId, importId: record.id });
    expect(await w.read(t, record.id)).toMatchObject({
      status: "awaiting_confirmation",
      row_count: 5000,
      error_count: 0,
    });
  });

  it("caractere NUL no arquivo é retirado antes de tudo", async () => {
    const t = await seedImportTenant(db);
    const w = importsWorld(db, { mappings: [withColumns({ supplier: 3 })] });
    await w.runAll(
      t,
      csv([
        "Data;Descri\u0000ção;Valor;Fornecedor",
        "01/11/2026;Com\u0000pra;1\u0000,50;Fei\u0000ra Nova",
      ]),
    );
    expect(w.mapper.calls[0]?.header[1]).toBe("Descrição");
    expect(await entriesOf(t)).toMatchObject([{ description: "Compra", amount_cents: "150" }]);
    const { rows } = await db.admin.query("select name from suppliers where tenant_id = $1", [
      t.tenantId,
    ]);
    expect(rows).toEqual([{ name: "Feira Nova" }]);
  });

  it("CPF e cartão não vão para o sugeridor de colunas; datas e valores seguem iguais", async () => {
    const t = await seedImportTenant(db);
    const w = importsWorld(db, { mappings: [MAPPING, MAPPING] });
    const text = await w.upload(
      t,
      csv([
        "Data;Descrição 123.456.789-01;Valor",
        "01/11/2026;Maria CPF 123.456.789-01 cartão 4111 1111 1111 1111;1.234,50",
      ]),
    );
    await w.analyze({ tenantId: t.tenantId, importId: text.id });
    const sent = w.mapper.calls[0];
    expect(JSON.stringify([sent?.header, sent?.sample])).not.toMatch(/123\.456|4111/);
    expect(sent?.sample[0]).toEqual(["01/11/2026", "Maria CPF cartão", "1.234,50"]);

    // XLSX: CPF gravado como número some; resto de ponto flutuante de um valor fica.
    const sheet = await w.upload(
      t,
      xlsx([
        ["Data", "Descrição", "Valor"],
        [{ n: "46327" }, { n: "12345678901" }, { n: "12.339999999999999" }],
      ]),
      { fileName: "a.xlsx" },
    );
    await w.analyze({ tenantId: t.tenantId, importId: sheet.id });
    expect(w.mapper.calls[1]?.sample[0]).toEqual(["46327", "", "12.339999999999999"]);
  });

  it("categoria escrita que não existe: fica a sugestão, sempre com categoria a revisar", async () => {
    const t = await seedImportTenant(db);
    const w = importsWorld(db, {
      mappings: [withColumns({ category: 3 })],
      categorizations: [["Mercearia", "Mercearia"]],
    });
    const record = await w.upload(
      t,
      csv([
        "Data;Descrição;Valor;Categoria",
        "01/11/2026;Arroz;10,00;Secos e molhados",
        "02/11/2026;Feijão;11,00;",
      ]),
    );
    await w.analyze({ tenantId: t.tenantId, importId: record.id });
    expect((await rowsOf(t, record.id)).map((r) => [r.category_name, r.flags])).toEqual([
      ["Mercearia", ["category_to_review"]],
      ["Mercearia", []],
    ]);
  });

  it("categoria desativada antes de gravar vira Outras; a sensível não é rebaixada", async () => {
    const t = await seedImportTenant(db);
    const own = uuidv7();
    const payroll = uuidv7();
    for (const [id, name, sensitive] of [
      [own, "Feira própria", false],
      [payroll, "Folha própria", true],
    ] as const) {
      await db.admin.query(
        `insert into categories (id, tenant_id, name, kind, dre_group, is_sensitive)
         values ($1, $2, $3, 'expense', 'pessoal', $4)`,
        [id, t.tenantId, name, sensitive],
      );
    }
    const w = importsWorld(db, { mappings: [withColumns({ category: 3 })] });
    const record = await w.upload(
      t,
      csv([
        "Data;Descrição;Valor;Categoria",
        "01/11/2026;Tomate;10,00;Feira própria",
        "01/11/2026;Maria;11,00;Folha própria",
      ]),
    );
    const job = { tenantId: t.tenantId, importId: record.id };
    await w.analyze(job);
    await w.confirm(t, record.id);
    await db.admin.query("update categories set status = 'inactive' where tenant_id = $1", [
      t.tenantId,
    ]);
    await w.apply(job);
    expect((await entriesOf(t)).map((e) => [e.category_name, e.flags])).toEqual([
      ["Outras despesas", ["category_to_review"]],
      ["Folha própria", ["category_to_review"]],
    ]);
  });

  it("falha ao assumir o lote fica no log, só com o nome do erro", async () => {
    const t = await seedImportTenant(db);
    const w = importsWorld(db);
    const { logger, lines } = captureLogger();
    const boom = async () => {
      throw new TypeError("select Segredo");
    };
    const deps = {
      ...w.analyzeDeps,
      imports: { ...w.imports, claimForAnalysis: boom, claimForApply: boom },
      logger,
    };
    const job = { tenantId: t.tenantId, importId: uuidv7() };
    await expect(createAnalyzeImport(deps)(job)).rejects.toThrow();
    await expect(createApplyImport(deps)(job)).rejects.toThrow();
    expect(lines).toHaveLength(2);
    for (const line of lines) expect(line).toContain("TypeError");
    expect(lines.join("")).not.toContain("Segredo");
  });
});

describe("falhas do lote", () => {
  it("arquivo sumido, XLSX quebrado, vazio e grande demais: código curto", async () => {
    const t = await seedImportTenant(db);
    const w = importsWorld(db);
    const analyzed = async (id: string) => {
      await w.analyze({ tenantId: t.tenantId, importId: id });
      return w.read(t, id);
    };
    const failed = (code: string) => ({ status: "failed", error_code: code });

    const gone = await w.upload(t, expenseCsv(1));
    w.media.files.clear();
    expect(await analyzed(gone.id)).toMatchObject(failed("file_not_found"));

    const broken = await w.upload(t, csv(["x"]), { fileName: "a.xlsx" });
    expect(await analyzed(broken.id)).toMatchObject(failed("xlsx_invalid"));
    const empty = await w.upload(t, csv(["Data;Descrição;Valor", ""]));
    expect(await analyzed(empty.id)).toMatchObject(failed("empty_file"));
    const big = await w.upload(t, expenseCsv(5001));
    expect(await analyzed(big.id)).toMatchObject(failed("too_many_rows"));
    expect(w.mapper.calls).toHaveLength(0);
  });

  it("XML de nota nunca é tratado pelas filas", async () => {
    const t = await seedImportTenant(db);
    const w = importsWorld(db);
    const record = await w.upload(t, csv(["<x/>"]), { kind: "nfe_xml" });
    const job = { tenantId: t.tenantId, importId: record.id };
    expect(await w.analyze(job)).toBe("skipped");
    await db.admin.query("update imports set status = 'importing' where id = $1", [record.id]);
    expect(await w.apply(job)).toBe("skipped");
    expect(await w.read(t, record.id)).toMatchObject({ status: "importing" });
  });

  it("quem enviou ou confirmou perdeu o acesso: o lote falha, sem escopo maior", async () => {
    const t = await seedImportTenant(db);
    const w = importsWorld(db);
    const confirmed = await w.upload(t, expenseCsv(2), { userId: t.managerId });
    await w.analyze({ tenantId: t.tenantId, importId: confirmed.id });
    await w.confirm(t, confirmed.id, t.managerId);
    const pending = await w.upload(t, expenseCsv(2), { userId: t.managerId });
    await db.admin.query("update memberships set role = 'staff' where user_id = $1", [t.managerId]);

    await w.analyze({ tenantId: t.tenantId, importId: pending.id });
    await w.apply({ tenantId: t.tenantId, importId: confirmed.id });
    for (const id of [pending.id, confirmed.id]) {
      expect(await w.read(t, id)).toMatchObject({ status: "failed", error_code: "not_allowed" });
    }
    expect(await entriesOf(t)).toHaveLength(0);
    expect(w.mapper.calls).toHaveLength(1);
  });

  it("erro transitório: retenta; na última falha o lote, sem vazar conteúdo e com o uso de IA", async () => {
    const t = await seedImportTenant(db);
    const w = importsWorld(db, { mappings: [MAPPING, MAPPING] });
    const record = await w.upload(t, csv(["Data;Descrição;Valor", "01/11/2026;Segredo;9,99"]));
    const { logger, lines } = captureLogger();
    const broken = createAnalyzeImport({
      ...w.analyzeDeps,
      imports: {
        ...w.imports,
        saveAnalysis: async () => {
          throw new Error("insert Segredo 999");
        },
      },
      logger,
    });
    const job = { tenantId: t.tenantId, importId: record.id };
    await expect(broken(job, { retryCount: 0, retryLimit: 1 })).rejects.toThrow();
    expect(await w.read(t, record.id)).toMatchObject({ status: "analyzing" });
    await expect(broken(job, { retryCount: 1, retryLimit: 1 })).rejects.toThrow();
    expect(await w.read(t, record.id)).toMatchObject({
      status: "failed",
      error_code: "job_failed",
    });
    // \b999\b: o importId (UUID v7) é aleatório e às vezes contém "999" no meio.
    expect(lines.join("")).not.toMatch(/Segredo|\b999\b|planilha/);
    // Mapeamento e classificação, nas duas tentativas.
    const usage = await db.admin.query("select 1 from ai_usage where tenant_id = $1", [t.tenantId]);
    expect(usage.rows).toHaveLength(4);
  });

  it("consumidor da DLQ falha o lote preso na fase certa e ignora o resto", async () => {
    const t = await seedImportTenant(db);
    const w = importsWorld(db);
    const record = await w.upload(t, expenseCsv(1));
    const job = { tenantId: t.tenantId, importId: record.id };
    const { logger } = captureLogger();
    const failApply = createFailStuckImport({ imports: w.imports, from: "importing", logger });
    const failAnalysis = createFailStuckImport({ imports: w.imports, from: "analyzing", logger });
    expect(await failApply(job)).toBe("skipped");
    expect(await failAnalysis({ lixo: 1 })).toBe("skipped");
    expect(await failAnalysis(job)).toBe("done");
    expect(await w.read(t, record.id)).toMatchObject({
      status: "failed",
      error_code: "job_failed",
    });
  });
});

describe("desfazer (RF35.Obs1)", () => {
  it("manda todos para a lixeira, mesmo o já editado, e marca o lote como desfeito", async () => {
    const t = await seedImportTenant(db);
    const w = importsWorld(db);
    const { record } = await w.runAll(t, expenseCsv(3));
    await db.admin.query(
      "update entries set description = 'editado', version = 2 where import_id = $1 and position = 2",
      [record.id],
    );
    const input = { tenantId: t.tenantId, importId: record.id, viewer: ownerViewer(t) };
    expect(await w.undo(input)).toEqual({ ok: true, value: { removed: 3 } });
    const entries = await entriesOf(t);
    expect(entries.every((e) => e.deleted_at !== null && e.deleted_by === t.ownerId)).toBe(true);
    expect(entries[0]).toMatchObject({ delete_reason: "Importação desfeita" });
    const versions = await db.admin.query(
      "select distinct channel from entry_versions where tenant_id = $1 and action = 'delete'",
      [t.tenantId],
    );
    expect(versions.rows).toEqual([{ channel: "web" }]);
    expect(await w.read(t, record.id)).toMatchObject({ status: "undone" });
    expect(await w.undo(input)).toEqual({ ok: false, error: { code: "invalid_state" } });
  });

  it("no dia 31 a janela está fechada; outra empresa não acha o lote", async () => {
    const t = await seedImportTenant(db);
    const other = await seedImportTenant(db);
    const w = importsWorld(db);
    const { record } = await w.runAll(t, expenseCsv(1));
    expect(
      await w.undo({ tenantId: other.tenantId, importId: record.id, viewer: ownerViewer(other) }),
    ).toEqual({ ok: false, error: { code: "not_found" } });
    await db.admin.query("update imports set completed_at = $1 where id = $2", [
      new Date(clock.now().getTime() - 30 * 86_400_000 - 1000),
      record.id,
    ]);
    expect(
      await w.undo({ tenantId: t.tenantId, importId: record.id, viewer: ownerViewer(t) }),
    ).toEqual({ ok: false, error: { code: "undo_window_closed" } });
    expect((await entriesOf(t))[0].deleted_at).toBeNull();
  });

  it("gerente sem VER_FOLHA não desfaz lote com folha; sem folha, desfaz", async () => {
    const t = await seedImportTenant(db);
    const w = importsWorld(db, { mappings: [MAPPING, MAPPING] });
    const withPayroll = (await w.runAll(t, expenseCsv(2))).record;
    await db.admin.query(
      "update entries set category_id = $1 where import_id = $2 and position = 2",
      [await systemCategory("Salários"), withPayroll.id],
    );
    expect(
      await w.undo({ tenantId: t.tenantId, importId: withPayroll.id, viewer: managerViewer(t) }),
    ).toEqual({ ok: false, error: { code: "import_has_restricted" } });
    expect((await entriesOf(t)).every((e) => e.deleted_at === null)).toBe(true);

    const plain = (await w.runAll(t, csv(["Data;Descrição;Valor", "05/11/2026;Z;1,00"]))).record;
    expect(
      await w.undo({ tenantId: t.tenantId, importId: plain.id, viewer: managerViewer(t) }),
    ).toEqual({ ok: true, value: { removed: 1 } });
  });
});

type World = ReturnType<typeof importsWorld>;

/** Envia um extrato e roda a análise. */
async function statement(w: World, t: ImportTenant, lines: readonly OfxLine[], userId = t.ownerId) {
  const record = await w.upload(t, ofx(lines), {
    kind: "bank_statement",
    fileName: "extrato.ofx",
    userId,
  });
  const job = { tenantId: t.tenantId, importId: record.id };
  await w.analyze(job);
  return { record, job, rows: await rowsOf(t, record.id) };
}

async function commit(w: World, t: ImportTenant, job: { tenantId: string; importId: string }) {
  await w.confirm(t, job.importId);
  await w.apply(job);
}

const gas = () => csv(["Data;Descrição;Valor", "01/11/2026;Gás;10,00"]);

const line = (fit: string, amount: string, memo = "PAGTO", date = "20261101"): OfxLine => ({
  fit,
  date,
  amount,
  memo,
});

const lastVersion = async (entryId: string) =>
  (
    await db.admin.query(
      "select action, channel, version from entry_versions where entry_id = $1 order by version desc limit 1",
      [entryId],
    )
  ).rows[0];

describe("extrato bancário: leitura do OFX (RF35)", () => {
  it("vira linhas sem mapeamento nem prévia de colunas, sem CPF e sem chamar o sugeridor", async () => {
    const t = await seedImportTenant(db);
    const w = importsWorld(db);
    const { record, rows } = await statement(w, t, [
      { fit: "A1", date: "20261103120000[-3:BRT]", amount: "-45.10", memo: "PIX 123.456.789-09" },
      { date: "20261104", amount: "1250.00", memo: "REPASSE" },
    ]);
    expect(await w.read(t, record.id)).toMatchObject({
      status: "awaiting_confirmation",
      row_count: 2,
      mapping: null,
      mapping_source: null,
      error_code: null,
    });
    expect(await previewOf(record.id)).toBeNull();
    expect(w.mapper.calls).toHaveLength(0);
    expect(rows.map((r) => [r.position, r.external_id, r.direction, r.amount_cents])).toEqual([
      [1, "A1", "expense", "4510"],
      [2, null, "revenue", "125000"],
    ]);
    expect(rows[0].cells).toEqual(["2026-11-03", "-45.10", "PIX"]);
    expect(rows.map((r) => r.decision)).toEqual(["import", "import"]);
    expect(w.logs.join("")).not.toMatch(/REPASSE|PIX|45\.10|extrato\.ofx/);
  });

  it("OFX ilegível, sem transação ou grande demais: código curto; o conteúdo basta sem extensão", async () => {
    const t = await seedImportTenant(db);
    const w = importsWorld(db);
    const analyzed = async (bytes: Uint8Array, fileName = "extrato.ofx") => {
      const record = await w.upload(t, bytes, { kind: "bank_statement", fileName });
      await w.analyze({ tenantId: t.tenantId, importId: record.id });
      return w.read(t, record.id);
    };
    const failed = (code: string) => ({ status: "failed", error_code: code });

    expect(await analyzed(csv(["qualquer coisa"]))).toMatchObject(failed("ofx_invalid"));
    const unreadable = ofx([{ date: "20261101", amount: "um real", memo: "X" }]);
    expect(await analyzed(unreadable)).toMatchObject(failed("ofx_invalid"));
    expect(await analyzed(ofx([]))).toMatchObject(failed("empty_file"));
    const many = Array.from({ length: 5001 }, (_, i) => line(String(i), "-1.00"));
    expect(await analyzed(ofx(many))).toMatchObject(failed("too_many_rows"));
    expect(await analyzed(ofx([line("1", "-1.00")]), "extrato")).toMatchObject({
      status: "awaiting_confirmation",
      row_count: 1,
    });
  });
});

describe("extrato bancário: conciliação (RF35.Obs5)", () => {
  it("1 centavo do líquido da venda é conciliação próxima: nada é criado e a venda pede revisão", async () => {
    const t = await seedImportTenant(db);
    const w = importsWorld(db, {
      mappings: [withColumns({ salesChannel: 3 }, { direction: "all_revenue" })],
    });
    await w.runAll(t, csv(["Data;Descrição;Valor;Canal", "01/11/2026;Vendas;100,00;iFood"]));
    const [sale] = await entriesOf(t);
    expect(sale.net_cents).toBe("7700");

    const { record, job, rows } = await statement(w, t, [line("N1", "77.01", "REPASSE")]);
    expect(rows[0]).toMatchObject({
      match_entry_id: sale.id,
      match_kind: "near",
      decision: "reconcile",
      candidate_entry_ids: [],
    });
    await commit(w, t, job);

    expect(await w.read(t, record.id)).toMatchObject({ status: "completed", imported_count: 0 });
    const entries = await entriesOf(t);
    expect(entries).toHaveLength(1);
    expect(entries[0].flags).toContain("amount_to_review");
    expect(await lastVersion(sale.id)).toMatchObject({ action: "update", channel: "import" });
  });

  it("valor igual dentro de 3 dias: nada é criado e o lançamento não ganha versão", async () => {
    const t = await seedImportTenant(db);
    const w = importsWorld(db);
    await w.runAll(t, gas());
    const [existing] = await entriesOf(t);
    const before = await lastVersion(existing.id);

    const { record, job, rows } = await statement(w, t, [
      line("E1", "-10.00", "PAGTO", "20261104"),
      // Fora da janela: vira lançamento novo.
      line("E2", "-10.00", "OUTRA", "20261105"),
    ]);
    expect(rows.map((r) => [r.match_kind, r.match_entry_id, r.decision])).toEqual([
      ["exact", existing.id, "skip"],
      [null, null, "import"],
    ]);
    await commit(w, t, job);

    expect(await w.read(t, record.id)).toMatchObject({ status: "completed", imported_count: 1 });
    expect(await entriesOf(t)).toHaveLength(2);
    expect(await lastVersion(existing.id)).toEqual(before);
  });

  it("dois candidatos iguais: não escolhe sozinho", async () => {
    const t = await seedImportTenant(db);
    const w = importsWorld(db);
    await w.runAll(
      t,
      csv(["Data;Descrição;Valor", "01/11/2026;Gás;10,00", "01/11/2026;Gelo;10,00"]),
    );
    const ids = (await entriesOf(t)).map((e) => e.id).sort();
    const { rows } = await statement(w, t, [line("M1", "-10.00")]);
    expect(rows[0]).toMatchObject({ match_entry_id: null, match_kind: null, decision: "skip" });
    expect([...rows[0].candidate_entry_ids].sort()).toEqual(ids);
  });

  it("folha invisível ao gerente sem VER_FOLHA não é casada nem candidata", async () => {
    const t = await seedImportTenant(db);
    const w = importsWorld(db, { mappings: [withColumns({ category: 3 })] });
    await w.runAll(t, csv(["Data;Descrição;Valor;Categoria", "01/11/2026;Maria;2000,00;Salários"]));

    const seen = await statement(w, t, [line("S1", "-2000.00")], t.managerId);
    expect(seen.rows[0]).toMatchObject({
      match_entry_id: null,
      match_kind: null,
      candidate_entry_ids: [],
      decision: "import",
    });
    const owned = await statement(w, t, [line("S2", "-2000.00")]);
    expect(owned.rows[0]).toMatchObject({ match_kind: "exact", decision: "skip" });
  });

  it("o lançamento que absorveu uma duplicata não cobre também outra linha", async () => {
    const t = await seedImportTenant(db);
    const w = importsWorld(db);
    await w.runAll(t, csv(["Data;Descrição;Valor", "01/11/2026;PIX FORNECEDOR;50,00"]));
    const { rows } = await statement(w, t, [
      line("D1", "-50.00", "PIX FORNECEDOR"),
      line("D2", "-50.00", "PIX MERCADO"),
    ]);
    expect(rows.map((r) => [r.status, r.decision, r.match_entry_id])).toEqual([
      ["duplicate", "skip", null],
      ["ok", "import", null],
    ]);
  });

  it("a repetida pelo FITID não gasta um segundo lançamento igual", async () => {
    const t = await seedImportTenant(db);
    const w = importsWorld(db);
    await w.runAll(t, gas());
    const [manual] = await entriesOf(t);
    const first = await statement(w, t, [line("G1", "-50.00", "BANCO")]);
    await commit(w, t, first.job);
    // O mais antigo passa a ser igual, em tudo, ao que o extrato criou.
    await db.admin.query(
      "update entries set description = 'BANCO', amount_cents = 5000, net_cents = 5000 where id = $1",
      [manual.id],
    );
    // A repetida pelo FITID já tem o lançamento dela: o outro segue livre para a linha nova.
    const { rows } = await statement(w, t, [
      line("G1", "-50.00", "BANCO"),
      line("G2", "-50.00", "PIX"),
    ]);
    expect(rows.map((r) => [r.status, r.match_entry_id])).toEqual([
      ["duplicate", null],
      ["ok", manual.id],
    ]);
  });

  it("planilha não concilia", async () => {
    const t = await seedImportTenant(db);
    const w = importsWorld(db, { mappings: [MAPPING, MAPPING] });
    await w.runAll(t, gas());
    const record = await w.upload(t, csv(["Data;Descrição;Valor", "01/11/2026;Outra;10,00"]));
    await w.analyze({ tenantId: t.tenantId, importId: record.id });
    expect((await rowsOf(t, record.id))[0]).toMatchObject({
      match_entry_id: null,
      decision: "import",
    });
  });

  it("CSV do banco usa o mapeamento de colunas e concilia", async () => {
    const t = await seedImportTenant(db);
    const w = importsWorld(db, { mappings: [MAPPING, MAPPING] });
    await w.runAll(t, gas());
    const [existing] = await entriesOf(t);
    const record = await w.upload(t, csv(["Data;Histórico;Valor", "02/11/2026;PAGTO;10,00"]), {
      kind: "bank_statement",
      fileName: "extrato.csv",
    });
    const job = { tenantId: t.tenantId, importId: record.id };
    await w.analyze(job);
    expect(await w.read(t, record.id)).toMatchObject({ mapping_source: "ai", mapping: MAPPING });
    expect((await rowsOf(t, record.id))[0]).toMatchObject({
      match_entry_id: existing.id,
      match_kind: "exact",
    });
    await commit(w, t, job);
    expect(await entriesOf(t)).toHaveLength(1);
  });

  it("receita nova do extrato entra sem taxa, mesmo num canal com taxa (DD-50)", async () => {
    const t = await seedImportTenant(db);
    await db.admin.query("update units set default_sales_channel_id = $1 where id = $2", [
      t.appChannelId,
      t.unitId,
    ]);
    const w = importsWorld(db);
    const { job } = await statement(w, t, [line("R1", "100.00", "REPASSE")]);
    await commit(w, t, job);
    expect((await entriesOf(t))[0]).toMatchObject({
      type: "revenue",
      sales_channel_id: t.appChannelId,
      amount_cents: "10000",
      fee_cents: "0",
      net_cents: "10000",
    });
  });
});

describe("extrato bancário: duplicidade e desfazer", () => {
  it("o mesmo OFX de novo é todo duplicado pelo FITID; desfeito o primeiro, nada é duplicado", async () => {
    const t = await seedImportTenant(db);
    const w = importsWorld(db);
    await w.runAll(t, gas());
    const first = await statement(w, t, [line("F1", "-10.00"), line("F2", "-33.00")]);
    await commit(w, t, first.job);
    expect(await entriesOf(t)).toHaveLength(2);

    // Memo diferente: só o FITID identifica.
    const again = [line("F1", "-10.00", "OUTRO"), line("F2", "-33.00", "TEXTO")];
    const second = await statement(w, t, again);
    expect(second.rows.map((r) => [r.status, r.decision, r.match_entry_id])).toEqual([
      ["duplicate", "skip", null],
      ["duplicate", "skip", null],
    ]);
    expect(await w.read(t, second.record.id)).toMatchObject({ duplicate_count: 2 });

    await w.undo({ tenantId: t.tenantId, importId: first.record.id, viewer: ownerViewer(t) });
    const third = await statement(w, t, again);
    expect(third.rows.map((r) => r.status)).toEqual(["ok", "ok"]);
  });

  it("a linha repetida pelo FITID fica com o lançamento dela; a igual com outro FITID é nova", async () => {
    const t = await seedImportTenant(db);
    const w = importsWorld(db);
    const first = await statement(w, t, [line("A", "-5.00", "TARIFA")]);
    await commit(w, t, first.job);
    const second = await statement(w, t, [
      line("B", "-5.00", "TARIFA"),
      line("A", "-5.00", "TARIFA"),
    ]);
    expect(second.rows.map((r) => [r.external_id, r.status, r.decision])).toEqual([
      ["B", "ok", "import"],
      ["A", "duplicate", "skip"],
    ]);
  });

  it("FITID de lançamento de folha só repete para quem a vê", async () => {
    const t = await seedImportTenant(db);
    const w = importsWorld(db);
    const first = await statement(w, t, [line("H1", "-2000.00", "PAGTO")]);
    await commit(w, t, first.job);
    await db.admin.query("update entries set category_id = $1 where tenant_id = $2", [
      await systemCategory("Salários"),
      t.tenantId,
    ]);
    const seen = await statement(w, t, [line("H1", "-2000.00", "PAGTO")], t.managerId);
    expect(seen.rows[0]).toMatchObject({ status: "ok", decision: "import" });
    const owned = await statement(w, t, [line("H1", "-2000.00", "PAGTO")]);
    expect(owned.rows[0]).toMatchObject({ status: "duplicate", decision: "skip" });
  });

  it("desfazer tira VALOR_A_REVISAR sem excluir, e o lançamento volta a ser candidato", async () => {
    const t = await seedImportTenant(db);
    const w = importsWorld(db);
    await w.runAll(t, gas());
    const [existing] = await entriesOf(t);
    const first = await statement(w, t, [line("U1", "-10.01"), line("U2", "-33.00")]);
    await commit(w, t, first.job);
    const current = async () => (await entriesOf(t)).find((e) => e.id === existing.id);
    expect((await current())?.flags).toContain("amount_to_review");

    const input = { tenantId: t.tenantId, importId: first.record.id, viewer: ownerViewer(t) };
    expect(await w.undo(input)).toEqual({ ok: true, value: { removed: 1 } });
    expect(await current()).toMatchObject({ deleted_at: null, flags: existing.flags });
    expect(await lastVersion(existing.id)).toMatchObject({ action: "update", channel: "web" });
    expect(await w.read(t, first.record.id)).toMatchObject({ status: "undone" });

    const second = await statement(w, t, [line("U1", "-10.01")]);
    expect(second.rows[0]).toMatchObject({
      match_entry_id: existing.id,
      match_kind: "near",
      decision: "reconcile",
    });
  });

  it("desfazer um lote só de conciliação próxima não exclui nada", async () => {
    const t = await seedImportTenant(db);
    const w = importsWorld(db);
    await w.runAll(t, gas());
    const bank = await statement(w, t, [line("Z1", "-10.01")]);
    await commit(w, t, bank.job);
    expect(
      await w.undo({ tenantId: t.tenantId, importId: bank.record.id, viewer: ownerViewer(t) }),
    ).toEqual({ ok: true, value: { removed: 0 } });
    expect((await entriesOf(t))[0].deleted_at).toBeNull();
  });

  it("gerente sem VER_FOLHA não desfaz extrato cujo conciliado virou folha", async () => {
    const t = await seedImportTenant(db);
    const w = importsWorld(db);
    await w.runAll(t, gas());
    const bank = await statement(w, t, [line("P1", "-10.01")]);
    await commit(w, t, bank.job);
    await db.admin.query("update entries set category_id = $1 where tenant_id = $2", [
      await systemCategory("Salários"),
      t.tenantId,
    ]);
    expect(
      await w.undo({ tenantId: t.tenantId, importId: bank.record.id, viewer: managerViewer(t) }),
    ).toEqual({ ok: false, error: { code: "import_has_restricted" } });
    expect((await entriesOf(t))[0].flags).toContain("amount_to_review");
  });
});
