import { createFakeColumnMapper, createFakeItemCategorizer } from "@app/ai";
import type { ColumnMapping, ImportKind, ImportRecord } from "@app/core";
import {
  createDatabase,
  createEntryStore,
  createImportRepo,
  createPanelAccessStore,
  uuidv7,
} from "@app/db";
import type { TestDatabase } from "@app/db/testing";
import { strToU8, zipSync } from "fflate";
import type { JobLogger } from "../../src/infra/logger";
import { createInMemoryMediaStore } from "../../src/infra/media/local-media-store";
import { createAnalyzeImport } from "../../src/modules/imports/analyze-import";
import { createApplyImport } from "../../src/modules/imports/apply-import";
import { createUndoImport } from "../../src/modules/imports/undo-import";
import { seedTrial } from "./auth-harness";

export const NOW = new Date("2026-12-07T12:00:00Z");
export const clock = { now: () => NOW, today: () => "2026-12-07" };

/** Colunas: data, descrição, valor. Tudo despesa. */
export const MAPPING: ColumnMapping = {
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
  direction: "all_expense",
  dateOrder: "dmy",
  decimalSeparator: ",",
};

export const withColumns = (
  columns: Partial<ColumnMapping["columns"]>,
  over: Partial<ColumnMapping> = {},
): ColumnMapping => ({ ...MAPPING, ...over, columns: { ...MAPPING.columns, ...columns } });

export const csv = (lines: readonly string[]) => new TextEncoder().encode(lines.join("\r\n"));

export const expenseCsv = (count: number) =>
  csv([
    "Data;Descrição;Valor",
    ...Array.from({ length: count }, (_, i) => `01/11/2026;Compra ${i + 1};${i + 1},50`),
  ]);

export interface OfxLine {
  fit?: string;
  /** AAAAMMDD. */
  date: string;
  /** Como no arquivo: com sinal e ponto decimal. */
  amount: string;
  memo: string;
}

/** OFX 1.x (SGML) sintético. */
export const ofx = (lines: readonly OfxLine[]) =>
  new TextEncoder().encode(
    [
      "OFXHEADER:100",
      "",
      "<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><BANKTRANLIST>",
      ...lines.flatMap((line) => [
        "<STMTTRN>",
        `<DTPOSTED>${line.date}`,
        `<TRNAMT>${line.amount}`,
        ...(line.fit ? [`<FITID>${line.fit}`] : []),
        `<MEMO>${line.memo}`,
        "</STMTTRN>",
      ]),
      "</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>",
    ].join("\r\n"),
  );

/** XLSX mínimo; `{ n }` vira célula numérica, texto vira `inlineStr`. */
export function xlsx(rows: readonly (readonly (string | { n: string })[])[]): Uint8Array {
  const cell = (value: string | { n: string }, ref: string) =>
    typeof value === "string"
      ? `<c r="${ref}" t="inlineStr"><is><t>${value}</t></is></c>`
      : `<c r="${ref}"><v>${value.n}</v></c>`;
  const data = rows
    .map(
      (row, r) =>
        `<row r="${r + 1}">${row.map((v, c) => cell(v, `${"ABCDEFGH"[c]}${r + 1}`)).join("")}</row>`,
    )
    .join("");
  return zipSync({
    "xl/workbook.xml": strToU8(
      '<workbook xmlns:r="r"><sheets><sheet name="a" sheetId="1" r:id="rId1"/></sheets></workbook>',
    ),
    "xl/_rels/workbook.xml.rels": strToU8(
      '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
    ),
    "xl/worksheets/sheet1.xml": strToU8(`<worksheet><sheetData>${data}</sheetData></worksheet>`),
  });
}

export interface ImportTenant {
  tenantId: string;
  unitId: string;
  ownerId: string;
  /** Gerente da unidade, sem VER_FOLHA. */
  managerId: string;
  salonId: string;
  appChannelId: string;
  pixId: string;
}

let phone = 0;

export async function seedImportTenant(db: TestDatabase): Promise<ImportTenant> {
  const t: ImportTenant = {
    tenantId: uuidv7(),
    unitId: uuidv7(),
    ownerId: uuidv7(),
    managerId: uuidv7(),
    salonId: uuidv7(),
    appChannelId: uuidv7(),
    pixId: uuidv7(),
  };
  const q = (sql: string, values: unknown[]) => db.admin.query(sql, values);
  await q("insert into tenants (id, name) values ($1, 'T')", [t.tenantId]);
  await seedTrial(db, t.tenantId, clock.now());
  await q("insert into units (id, tenant_id, name) values ($1, $2, 'Matriz')", [
    t.unitId,
    t.tenantId,
  ]);
  for (const [userId, role] of [
    [t.ownerId, "owner"],
    [t.managerId, "manager"],
  ] as const) {
    phone += 1;
    await q("insert into users (id, name, phone_e164) values ($1, 'U', $2)", [
      userId,
      `+55119${String(40000000 + phone)}`,
    ]);
    const membershipId = uuidv7();
    await q(
      "insert into memberships (id, tenant_id, user_id, role, all_units, panel_access) values ($1, $2, $3, $4, $5, true)",
      [membershipId, t.tenantId, userId, role, role === "owner"],
    );
    if (role !== "owner") {
      await q(
        "insert into membership_units (id, tenant_id, membership_id, unit_id) values ($1, $2, $3, $4)",
        [uuidv7(), t.tenantId, membershipId, t.unitId],
      );
    }
  }
  for (const [id, name, type, fee] of [
    [t.salonId, "Salão", "dine_in", 0],
    [t.appChannelId, "iFood", "app", 2300],
    [uuidv7(), "Não informado", "other", 0],
  ] as const) {
    await q(
      "insert into sales_channels (id, tenant_id, name, type, fee_percent_bp) values ($1, $2, $3, $4, $5)",
      [id, t.tenantId, name, type, fee],
    );
  }
  for (const [id, name, type, fixed] of [
    [t.pixId, "Pix", "pix", 0],
    [uuidv7(), "Boleto caro", "other", 5000],
    [uuidv7(), "Não informada", "other", 0],
  ] as const) {
    await q(
      "insert into payment_methods (id, tenant_id, name, type, fee_fixed_cents) values ($1, $2, $3, $4, $5)",
      [id, t.tenantId, name, type, fixed],
    );
  }
  await q("update units set default_sales_channel_id = $1 where id = $2", [t.salonId, t.unitId]);
  return t;
}

export function captureLogger() {
  const lines: string[] = [];
  const write = (fields: object, message: string) => {
    lines.push(JSON.stringify(fields) + message);
  };
  const logger: JobLogger = { info: write, warn: write, error: write };
  return { logger, lines };
}

export interface WorldScript {
  mappings?: Parameters<typeof createFakeColumnMapper>[0];
  categorizations?: Parameters<typeof createFakeItemCategorizer>[0];
}

export function importsWorld(db: TestDatabase, script: WorldScript = {}) {
  const appDb = createDatabase(db.app);
  const imports = createImportRepo(appDb);
  const store = createEntryStore(appDb);
  const access = createPanelAccessStore(createDatabase(db.auth), appDb, clock);
  const media = createInMemoryMediaStore();
  const mapper = createFakeColumnMapper(script.mappings ?? [MAPPING]);
  // Padrão: o classificador falha, e tudo cai em "Outras" (cada teste roteiriza o que precisa).
  const categorizer = createFakeItemCategorizer(
    script.categorizations ?? Array(4).fill({ error: "categorization_failed" }),
  );
  const { logger, lines } = captureLogger();
  const base = { imports, store, access, clock, newId: uuidv7, logger };
  const analyzeDeps = { ...base, media, columnMapper: mapper, itemCategorizer: categorizer };
  const analyze = createAnalyzeImport(analyzeDeps);
  const apply = createApplyImport(base);
  const undo = createUndoImport(base);

  async function upload(
    t: ImportTenant,
    bytes: Uint8Array,
    over: { userId?: string; fileName?: string; kind?: ImportKind; sha?: string } = {},
  ): Promise<ImportRecord> {
    const { key } = await media.put({ tenantId: t.tenantId, bytes, contentType: "text/csv" });
    return imports.create({
      id: uuidv7(),
      tenantId: t.tenantId,
      unitId: t.unitId,
      kind: over.kind ?? "spreadsheet_entries",
      source: "web",
      fileKey: key,
      fileName: over.fileName ?? "planilha.csv",
      fileSha256: over.sha ?? uuidv7(),
      fileSize: bytes.length,
      createdBy: over.userId ?? t.ownerId,
      clientRequestId: uuidv7(),
    });
  }

  const read = async (t: ImportTenant, importId: string) => {
    const { rows } = await db.admin.query(
      "select status, error_code, row_count, imported_count, duplicate_count, error_count, version, mapping, mapping_source from imports where id = $1 and tenant_id = $2",
      [importId, t.tenantId],
    );
    return rows[0];
  };

  const confirm = async (t: ImportTenant, importId: string, userId = t.ownerId) => {
    const { version } = await read(t, importId);
    const result = await imports.confirm(t.tenantId, importId, version, userId);
    if (!result.ok) throw new Error(`confirm: ${result.reason}`);
    return result.version;
  };

  /** Envia, analisa, confirma e grava. */
  async function runAll(t: ImportTenant, bytes: Uint8Array) {
    const record = await upload(t, bytes);
    const job = { tenantId: t.tenantId, importId: record.id };
    await analyze(job);
    await confirm(t, record.id);
    await apply(job);
    return { record, job };
  }

  return {
    imports,
    analyzeDeps,
    media,
    mapper,
    categorizer,
    analyze,
    apply,
    undo,
    upload,
    read,
    confirm,
    runAll,
    logs: lines,
  };
}
