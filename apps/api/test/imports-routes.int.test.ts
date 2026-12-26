import { readFileSync } from "node:fs";
import { createFakeItemCategorizer } from "@app/ai";
import { type ColumnMapping, DOCUMENT_MAX_BYTES, err, ok } from "@app/core";
import {
  entryListResponseSchema,
  type ImportItem,
  importDetailResponseSchema,
  importListResponseSchema,
  importNfeRefusalSchema,
  importResponseSchema,
  importRowsResponseSchema,
  importUndoResponseSchema,
  importUploadResponseSchema,
} from "@app/core/contracts";
import {
  createDatabase,
  createEntryStore,
  createImportRepo,
  createPanelAccessStore,
  seedSystemCategories,
  uuidv7,
} from "@app/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSystemClock } from "../src/infra/clock";
import { createAnalyzeImport } from "../src/modules/imports/analyze-import";
import { createApplyImport } from "../src/modules/imports/apply-import";
import { finishPanelNfe } from "../src/modules/imports/register-panel-nfe";
import { type AuthHarness, START, seedTrial, startAuthHarness } from "./support/auth-harness";
import {
  IMPORT_ROUTE_MATRIX,
  type ImportMatrixFixture,
  PERSONAS,
  type Persona,
} from "./support/route-matrix";

const PASSWORD = "senhaForte1";
const CTX = "__Secure-fr_ctx";
const PERIOD = "from=2026-11-01&to=2026-11-30";
const SECRET_NAME = "Salario Maria Secreta";

let h: AuthHarness;
let ipCounter = 0;
const nextIp = () => `10.9.${Math.floor(ipCounter / 250)}.${++ipCounter % 250}`;

interface Who {
  userId: string;
  session: string;
  ctx?: string;
}

let who: Record<Persona, Who>;
/** Gerente com VER_FOLHA só da unidade 3. */
let managerElsewhere: Who;
let ownerB: Who;
let tenantA: string;
let tenantB: string;
let tenantC: string;
let unit1: string;
let unit2: string;
let unit3: string;
let unitB: string;
let unitC: string;
let payrollName: string;
let FIXTURE: ImportMatrixFixture;

/** O mapeador responde o mapeamento fixo; `mapperFails` simula a IA sem resposta. */
let mapperFails = false;
const MAPPING: ColumnMapping = {
  headerRow: 0,
  columns: {
    date: 0,
    description: 1,
    amount: 2,
    debit: null,
    credit: null,
    type: null,
    category: 3,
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

const admin = (sql: string, params: unknown[] = []) => h.db.admin.query(sql, params);

async function addTenant(name: string, unitNames: string[], status = "active") {
  const tenantId = uuidv7();
  await admin("insert into tenants (id, name, status) values ($1, $2, $3)", [
    tenantId,
    name,
    status,
  ]);
  await seedTrial(h.db, tenantId);
  const unitIds: string[] = [];
  for (const unitName of unitNames) {
    const id = uuidv7();
    await admin("insert into units (id, tenant_id, name) values ($1, $2, $3)", [
      id,
      tenantId,
      unitName,
    ]);
    unitIds.push(id);
  }
  return { tenantId, unitIds };
}

async function addUser() {
  const user = await h.createUser({ password: PASSWORD });
  await admin("update memberships set status = 'deactivated' where user_id = $1", [user.userId]);
  return user;
}

async function addMembership(
  userId: string,
  tenantId: string,
  options: { role: string; unitIds?: string[]; permissions?: string[] },
) {
  const id = uuidv7();
  await admin(
    `insert into memberships (id, tenant_id, user_id, role, all_units, panel_access, permissions)
     values ($1, $2, $3, $4, $5, true, $6::jsonb)`,
    [
      id,
      tenantId,
      userId,
      options.role,
      options.unitIds === undefined,
      JSON.stringify(options.permissions ?? []),
    ],
  );
  for (const unitId of options.unitIds ?? []) {
    await admin(
      "insert into membership_units (id, tenant_id, membership_id, unit_id) values ($1, $2, $3, $4)",
      [uuidv7(), tenantId, id, unitId],
    );
  }
}

async function login(email: string): Promise<string> {
  const response = await h.post(
    "/api/auth/sign-in/email",
    { email, password: PASSWORD },
    undefined,
    nextIp(),
  );
  expect(response.statusCode).toBe(200);
  return h.sessionCookie(response);
}

async function member(
  tenantId: string,
  options: { role: string; unitIds?: string[]; permissions?: string[] },
  ctx: string,
): Promise<Who> {
  const user = await addUser();
  await addMembership(user.userId, tenantId, options);
  return { userId: user.userId, session: await login(user.email), ctx };
}

function headersOf(user: Who, xContext?: string | null) {
  const sent = xContext === undefined ? user.ctx : xContext;
  const cookie = [user.session, user.ctx !== undefined ? `${CTX}=${user.ctx}` : ""]
    .filter(Boolean)
    .join("; ");
  return {
    origin: h.origin,
    "user-agent": "vitest",
    cookie,
    ...(sent != null ? { "x-context": sent } : {}),
  };
}

function call(
  user: Who,
  method: "GET" | "POST" | "PATCH",
  url: string,
  body?: unknown,
  xContext?: string | null,
) {
  return h.app.inject({
    method,
    url,
    remoteAddress: nextIp(),
    headers: {
      ...headersOf(user, xContext),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
  });
}

function send(
  user: Who,
  url: string,
  bytes: Uint8Array | string,
  options: { key?: string | null } = {},
) {
  const key = options.key === undefined ? crypto.randomUUID() : options.key;
  return h.app.inject({
    method: "POST",
    url,
    remoteAddress: nextIp(),
    headers: {
      ...headersOf(user),
      "content-type": "application/octet-stream",
      ...(key !== null ? { "x-client-request-id": key } : {}),
    },
    payload: Buffer.from(bytes),
  });
}

const uploadUrl = (kind: string, unitId: string, fileName = "planilha.csv") =>
  `/api/imports?kind=${kind}&unitId=${unitId}&fileName=${encodeURIComponent(fileName)}`;

const csv = (lines: readonly string[]) => ["Data;Descrição;Valor;Categoria", ...lines].join("\r\n");

const itemOf = (response: { json(): unknown }): ImportItem =>
  importUploadResponseSchema.parse(response.json()).item;

const detail = async (user: Who, id: string) => {
  const response = await call(user, "GET", `/api/imports/${id}`);
  expect(response.statusCode, response.body).toBe(200);
  return importDetailResponseSchema.parse(response.json());
};

function workers() {
  const appDb = createDatabase(h.appPool);
  const base = {
    imports: createImportRepo(appDb),
    store: createEntryStore(appDb),
    access: createPanelAccessStore(createDatabase(h.authPool), appDb),
    clock: createSystemClock(),
    newId: uuidv7,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  };
  return {
    analyze: createAnalyzeImport({
      ...base,
      media: h.media,
      columnMapper: {
        suggest: async () => (mapperFails ? err({ code: "mapping_failed" }) : ok(MAPPING)),
      },
      itemCategorizer: null,
    }),
    apply: createApplyImport(base),
  };
}

const jobsFor = (queue: string, importId: string) =>
  h.exports.jobs.filter((job) => job.queue === queue && job.payload.importId === importId);

/** Envia uma planilha e roda a análise. */
async function preview(user: Who, unitId: string, content: string, tenantId = tenantA) {
  const response = await send(user, uploadUrl("spreadsheet_entries", unitId), content);
  expect(response.statusCode, response.body).toBe(202);
  const { id } = itemOf(response);
  await workers().analyze({ tenantId, importId: id });
  return id;
}

async function confirmAndApply(user: Who, id: string, tenantId = tenantA) {
  const { item } = await detail(user, id);
  const confirmed = await call(user, "POST", `/api/imports/${id}/confirm`, {
    expectedVersion: item.version,
  });
  expect(confirmed.statusCode, confirmed.body).toBe(202);
  await workers().apply({ tenantId, importId: id });
}

const entriesOf = async (user: Who, query = PERIOD) => {
  const response = await call(user, "GET", `/api/entries?${query}`);
  expect(response.statusCode, response.body).toBe(200);
  return entryListResponseSchema.parse(response.json()).items;
};

const statusOf = async (id: string) =>
  (await admin("select status, error_code, unit_id from imports where id = $1", [id])).rows[0];

const countOf = async (sql: string, params: unknown[]) => (await admin(sql, params)).rows.length;

// ---------------------------------------------------------------------------------------
// XML
// ---------------------------------------------------------------------------------------

const NFE = readFileSync(new URL("./fixtures/nfe/nfe-simples.xml", import.meta.url), "utf8");
const BASE_KEY = "35260112345678000190550010000001011100000010";
let noteNumber = 500;

/** A mesma nota com outra chave de acesso (dígito verificador refeito). */
function nfe(): { xml: string; key: string } {
  noteNumber += 1;
  const body = `${BASE_KEY.slice(0, 25)}${String(noteNumber).padStart(9, "0")}${BASE_KEY.slice(34, 43)}`;
  let sum = 0;
  let weight = 2;
  for (let i = body.length - 1; i >= 0; i -= 1) {
    sum += Number(body[i]) * weight;
    weight = weight === 9 ? 2 : weight + 1;
  }
  const rest = sum % 11;
  const key = `${body}${rest < 2 ? 0 : 11 - rest}`;
  return { xml: NFE.replaceAll(BASE_KEY, key), key };
}

const xmlUrl = (unitId: string) => uploadUrl("nfe_xml", unitId, "nota.xml");

beforeAll(async () => {
  h = await startAuthHarness();
  await seedSystemCategories(createDatabase(h.db.admin));
  const payroll = await admin(
    `select name from categories c where tenant_id is null and is_sensitive and kind = 'expense'
       and not exists (select 1 from categories child where child.parent_id = c.id) limit 1`,
  );
  payrollName = payroll.rows[0].name;

  const a = await addTenant("Empresa A", ["Unidade 1", "Unidade 2", "Unidade 3"]);
  tenantA = a.tenantId;
  [unit1, unit2, unit3] = a.unitIds as [string, string, string];
  const b = await addTenant("Empresa B", ["Unidade da B"]);
  tenantB = b.tenantId;
  unitB = b.unitIds[0] as string;
  const c = await addTenant("Empresa C", ["Matriz"], "read_only");
  tenantC = c.tenantId;
  unitC = c.unitIds[0] as string;

  const all = `${tenantA}.all`;
  const at1 = `${tenantA}.${unit1}`;
  const restrictedUser = await h.createUser({ membership: "deactivated", password: PASSWORD });
  const staffNoPanelUser = await addUser();
  await addMembership(staffNoPanelUser.userId, tenantA, { role: "staff", unitIds: [unit1] });
  const staffNoPanelWho = {
    userId: staffNoPanelUser.userId,
    session: await login(staffNoPanelUser.email),
    ctx: at1,
  };
  await admin("update memberships set panel_access = false where user_id = $1", [
    staffNoPanelUser.userId,
  ]);

  who = {
    owner: await member(tenantA, { role: "owner" }, all),
    manager: await member(
      tenantA,
      { role: "manager", unitIds: [unit1, unit2], permissions: ["VER_FOLHA"] },
      at1,
    ),
    managerNoPayroll: await member(tenantA, { role: "manager", unitIds: [unit1, unit2] }, at1),
    staff: await member(tenantA, { role: "staff", unitIds: [unit1] }, at1),
    accountant: await member(tenantA, { role: "accountant" }, all),
    restricted: { userId: restrictedUser.userId, session: await login(restrictedUser.email) },
    readOnly: await member(tenantC, { role: "owner" }, `${tenantC}.all`),
    staffNoPanel: staffNoPanelWho,
  };
  managerElsewhere = await member(
    tenantA,
    { role: "manager", unitIds: [unit3], permissions: ["VER_FOLHA"] },
    `${tenantA}.${unit3}`,
  );
  ownerB = await member(tenantB, { role: "owner" }, `${tenantB}.all`);

  const matrixA = await preview(who.owner, unit1, csv(["01/11/2026;Arroz;10,00;"]));
  // A conta somente leitura não envia: o lote dela é gravado direto.
  const matrixC = uuidv7();
  await admin(
    `insert into imports (id, tenant_id, unit_id, kind, status, source, file_key, file_name,
       file_sha256, file_size, created_by)
     values ($1, $2, $3, 'spreadsheet_entries', 'awaiting_confirmation', 'web', 'k', 'a.csv', 's', 1, $4)`,
    [matrixC, tenantC, unitC, who.readOnly.userId],
  );
  const importIds = {} as Record<Persona, string>;
  const unitIds = {} as Record<Persona, string>;
  for (const persona of PERSONAS) {
    importIds[persona] = persona === "readOnly" ? matrixC : matrixA;
    unitIds[persona] = persona === "readOnly" ? unitC : unit1;
  }
  FIXTURE = { importIds, unitIds };
}, 120_000);

afterAll(async () => {
  await h?.stop();
});

describe("matriz papel × rota da importação (RF35.Obs3, RF06.CA06)", () => {
  for (const route of IMPORT_ROUTE_MATRIX) {
    for (const persona of PERSONAS) {
      const status = route.expected[persona];
      it(`${route.name}: ${persona} recebe ${status}`, async () => {
        const url = route.url(FIXTURE, persona);
        const response =
          route.file !== undefined
            ? await send(who[persona], url, route.file)
            : await call(who[persona], route.method, url, route.body);
        expect(response.statusCode, response.body).toBe(status);
        // 422 do XML leva também o lote que falhou.
        if (status >= 400 && status !== 422) {
          expect(Object.keys(response.json()).filter((key) => key !== "message")).toEqual(["code"]);
        }
      });
    }
  }

  it("sem sessão: 401 em todas; sem X-Context: 409 context_changed", async () => {
    for (const route of IMPORT_ROUTE_MATRIX) {
      const anonymous = await h.app.inject({
        method: route.method,
        url: route.url(FIXTURE, "owner"),
        headers: { origin: h.origin },
      });
      expect(anonymous.statusCode, route.name).toBe(401);
      const stale = await call(
        who.owner,
        route.method,
        route.url(FIXTURE, "owner"),
        route.body,
        null,
      );
      expect(stale.statusCode, route.name).toBe(409);
      expect(stale.json()).toEqual({ code: "context_changed" });
    }
  });
});

describe("recorte de empresa e unidade", () => {
  it("outra empresa e unidade fora do acesso respondem 404 em toda rota por id", async () => {
    const id = FIXTURE.importIds.owner;
    for (const user of [ownerB, managerElsewhere]) {
      const routes: [method: "GET" | "POST" | "PATCH", url: string, body?: unknown][] = [
        ["GET", `/api/imports/${id}`],
        ["GET", `/api/imports/${id}/rows`],
        ["PATCH", `/api/imports/${id}/rows/2`, { decision: "skip" }],
        ["POST", `/api/imports/${id}/confirm`, { expectedVersion: 2 }],
        ["POST", `/api/imports/${id}/undo`],
      ];
      for (const [method, url, body] of routes) {
        const response = await call(user, method, url, body);
        expect(response.statusCode, `${method} ${url}`).toBe(404);
        expect(response.json()).toEqual({ code: "not_found" });
      }
      const list = importListResponseSchema.parse((await call(user, "GET", "/api/imports")).json());
      expect(list.items.map((item) => item.id)).not.toContain(id);
    }
    expect((await call(who.owner, "GET", "/api/imports/nao-e-uuid")).statusCode).toBe(404);
  });

  it("upload para unidade de outra empresa ou fora do acesso é 404 e não grava", async () => {
    const before = await countOf("select 1 from imports", []);
    for (const [user, unitId] of [
      [who.owner, unitB],
      [who.manager, unit3],
      [who.staff, unit2],
    ] as const) {
      const kind = user === who.staff ? "nfe_xml" : "spreadsheet_entries";
      const response = await send(user, uploadUrl(kind, unitId), csv([]));
      expect(response.statusCode, response.body).toBe(404);
    }
    expect(await countOf("select 1 from imports", [])).toBe(before);
  });
});

describe("upload", () => {
  it("valida chave, nome, tipo, corpo vazio e tamanho, sem gravar", async () => {
    const before = await countOf("select 1 from imports", []);
    const good = uploadUrl("spreadsheet_entries", unit1);
    const cases: [Promise<{ statusCode: number; body: string }>, number, string][] = [
      [send(who.owner, good, "a", { key: null }), 400, "invalid_request"],
      [send(who.owner, good, "a", { key: "123" }), 400, "invalid_request"],
      [
        send(who.owner, uploadUrl("spreadsheet_entries", unit1, "../x.csv"), "a"),
        400,
        "invalid_request",
      ],
      [
        send(who.owner, uploadUrl("spreadsheet_entries", unit1, "a\\b.csv"), "a"),
        400,
        "invalid_request",
      ],
      [
        send(who.owner, uploadUrl("spreadsheet_entries", unit1, "a".repeat(201)), "a"),
        400,
        "invalid_request",
      ],
      [send(who.owner, uploadUrl("outro", unit1), "a"), 400, "invalid_request"],
      [send(who.owner, good, ""), 422, "empty_file"],
      [send(who.owner, good, new Uint8Array(DOCUMENT_MAX_BYTES + 1)), 413, "file_too_large"],
      [call(who.owner, "POST", good, { a: 1 }), 400, "invalid_request"],
    ];
    for (const [pending, status, code] of cases) {
      const response = await pending;
      expect(response.statusCode, code).toBe(status);
      expect(JSON.parse(response.body)).toEqual({ code });
    }
    expect(await countOf("select 1 from imports", [])).toBe(before);
  });

  it("repetir a chave devolve o mesmo lote com 200, mesmo com outro corpo, e reenfileira", async () => {
    const key = crypto.randomUUID();
    const url = uploadUrl("spreadsheet_entries", unit1);
    const first = await send(who.owner, url, csv(["01/11/2026;A;1,00;"]), { key });
    const second = await send(who.owner, url, csv(["01/11/2026;B;2,00;"]), { key });
    expect([first.statusCode, second.statusCode]).toEqual([202, 200]);
    expect(itemOf(second).id).toBe(itemOf(first).id);
    expect(await countOf("select 1 from imports where client_request_id = $1", [key])).toBe(1);
    expect(jobsFor("analyze-import", itemOf(first).id)).toHaveLength(2);
    // A mesma chave de outra pessoa é outro pedido.
    const other = await send(who.manager, url, csv([]), { key });
    expect(other.statusCode).toBe(202);
    expect(itemOf(other).id).not.toBe(itemOf(first).id);
  });

  it("corrida com a mesma chave (23505): relê fora da transação e responde 200", async () => {
    const key = crypto.randomUUID();
    const id = uuidv7();
    const holder = await h.db.admin.connect();
    try {
      await holder.query("begin");
      await holder.query(
        `insert into imports (id, tenant_id, unit_id, kind, status, source, client_request_id,
           file_key, file_name, file_sha256, file_size, created_by)
         values ($1, $2, $3, 'spreadsheet_entries', 'analyzing', 'web', $4, 'k', 'a.csv', 's', 1, $5)`,
        [id, tenantA, unit1, key, who.owner.userId],
      );
      const pending = send(who.owner, uploadUrl("spreadsheet_entries", unit1), "x", { key }).then(
        (response) => response,
      );
      // Espera a rota parar no índice único antes de confirmar a linha concorrente.
      for (let attempt = 0; ; attempt += 1) {
        const waiting = await admin(
          "select 1 from pg_stat_activity where wait_event_type = 'Lock' and query ilike '%insert into \"imports\"%'",
        );
        if (waiting.rows.length > 0) break;
        if (attempt > 400) throw new Error("a rota não chegou ao insert");
        await new Promise((resolve) => setImmediate(resolve));
      }
      await holder.query("commit");
      const response = await pending;
      expect(response.statusCode, response.body).toBe(200);
      expect(itemOf(response).id).toBe(id);
    } finally {
      holder.release();
    }
  });

  it("fila fora: o lote vira failed e a resposta é 503", async () => {
    const key = crypto.randomUUID();
    h.exports.failNext = true;
    const response = await send(who.owner, uploadUrl("spreadsheet_entries", unit1), "x", { key });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ code: "queue_unavailable" });
    const { rows } = await admin(
      "select status, error_code from imports where client_request_id = $1",
      [key],
    );
    expect(rows).toEqual([{ status: "failed", error_code: "queue_unavailable" }]);
  });

  it("não loga nome nem conteúdo do arquivo", async () => {
    await send(
      who.owner,
      uploadUrl("spreadsheet_entries", unit1, "folha-confidencial.csv"),
      csv([`01/11/2026;${SECRET_NAME};1,00;`]),
    );
    const logs = h.logLines.join("\n");
    expect(logs).not.toContain("folha-confidencial");
    expect(logs).not.toContain(SECRET_NAME);
  });
});

describe("prévia, confirmação e desfazer (RF35)", () => {
  let id: string;
  const content = () =>
    csv([
      "02/11/2026;Feijão do fluxo;12,50;",
      "03/11/2026;Gás do fluxo;80,00;",
      "99/99/2026;Linha ruim;1,00;",
    ]);

  it("o resumo traz totais por mês, problemas, linhas e o arquivo para remapear", async () => {
    id = await preview(who.owner, unit2, content());
    const body = await detail(who.owner, id);
    expect(body.item).toMatchObject({
      status: "awaiting_confirmation",
      canSeeRows: true,
      rowCount: 3,
      errorCount: 1,
      unitName: "Unidade 2",
    });
    expect(body.totals).toEqual([
      { month: "2026-11", direction: "expense", count: 2, totalCents: 9250 },
    ]);
    expect(body.rows).toHaveLength(3);
    expect(body.problems.map((row) => row.errorCode)).toEqual(["invalid_date"]);
    expect(body.file?.header).toEqual(["Data", "Descrição", "Valor", "Categoria"]);
    expect(body.previousSameFile).toBeNull();

    const errors = importRowsResponseSchema.parse(
      (await call(who.owner, "GET", `/api/imports/${id}/rows?status=error`)).json(),
    );
    expect(errors.rows.map((row) => row.position)).toEqual([4]);
    const after = importRowsResponseSchema.parse(
      (await call(who.owner, "GET", `/api/imports/${id}/rows?cursor=2`)).json(),
    );
    expect(after.rows.map((row) => row.position)).toEqual([3, 4]);
  });

  it("muda a decisão da linha; linha com erro não pode ser importada", async () => {
    const bad = await call(who.owner, "PATCH", `/api/imports/${id}/rows/4`, { decision: "import" });
    expect(bad.statusCode).toBe(422);
    expect(bad.json()).toEqual({ code: "row_has_error" });
    const skipped = await call(who.owner, "PATCH", `/api/imports/${id}/rows/3`, {
      decision: "skip",
    });
    expect(skipped.statusCode, skipped.body).toBe(200);
    importResponseSchema.parse(skipped.json());
    expect((await detail(who.owner, id)).totals[0]).toMatchObject({ count: 1, totalCents: 1250 });
    await call(who.owner, "PATCH", `/api/imports/${id}/rows/3`, { decision: "import" });
  });

  it("confirma, grava, e desfazer tira dos lançamentos e dos totais (CA03)", async () => {
    const unitQuery = `${PERIOD}&unitIds=${unit2}`;
    const summaryOf = async () =>
      (await call(who.owner, "GET", `/api/reports/summary?${unitQuery}`)).body;
    const emptySummary = await summaryOf();

    await confirmAndApply(who.owner, id);
    expect((await detail(who.owner, id)).item).toMatchObject({
      status: "completed",
      importedCount: 2,
    });
    const entries = await entriesOf(who.owner, unitQuery);
    expect(entries).toHaveLength(2);
    expect(await summaryOf()).not.toBe(emptySummary);

    // Confirmar de novo não grava outra vez.
    const again = await call(who.owner, "POST", `/api/imports/${id}/confirm`, {
      expectedVersion: 1,
    });
    expect(again.statusCode).toBe(409);
    expect(again.json()).toEqual({ code: "invalid_state" });

    // O mesmo arquivo de novo: aviso com o lote anterior, e as linhas marcadas como duplicadas.
    const repeated = await preview(who.owner, unit2, content());
    const warned = await detail(who.owner, repeated);
    expect(warned.previousSameFile?.importId).toBe(id);
    expect(warned.item.duplicateCount).toBe(2);

    // Lançamento já editado vai para a lixeira do mesmo jeito.
    await admin("update entries set description = 'editado', version = version + 1 where id = $1", [
      entries[0]?.id,
    ]);
    const undone = await call(who.owner, "POST", `/api/imports/${id}/undo`);
    expect(undone.statusCode, undone.body).toBe(200);
    expect(importUndoResponseSchema.parse(undone.json())).toMatchObject({
      removed: 2,
      item: { status: "undone" },
    });
    expect(await entriesOf(who.owner, unitQuery)).toHaveLength(0);
    expect(await summaryOf()).toBe(emptySummary);
  });

  it("no dia 31 o desfazer é recusado", async () => {
    const old = await preview(who.owner, unit2, csv(["04/11/2026;Antiga;5,00;"]));
    await confirmAndApply(who.owner, old);
    await admin("update imports set completed_at = $2 where id = $1", [
      old,
      new Date(START.getTime() - 31 * 86_400_000).toISOString(),
    ]);
    const response = await call(who.owner, "POST", `/api/imports/${old}/undo`);
    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({ code: "undo_window_closed" });
  });

  it("fila fora na confirmação: failed e 503, sem lançamento", async () => {
    const pending = await preview(who.owner, unit2, csv(["05/11/2026;Sem fila;5,00;"]));
    const { item } = await detail(who.owner, pending);
    h.exports.failNext = true;
    const response = await call(who.owner, "POST", `/api/imports/${pending}/confirm`, {
      expectedVersion: item.version,
    });
    expect(response.statusCode).toBe(503);
    expect(await statusOf(pending)).toMatchObject({
      status: "failed",
      error_code: "queue_unavailable",
    });
  });

  it("confirmação repetida com o lote ainda gravando reenfileira em vez de travar", async () => {
    const pending = await preview(who.owner, unit2, csv(["06/11/2026;Reenvio;5,00;"]));
    const { item } = await detail(who.owner, pending);
    const body = { expectedVersion: item.version };
    const first = await call(who.owner, "POST", `/api/imports/${pending}/confirm`, body);
    const second = await call(who.owner, "POST", `/api/imports/${pending}/confirm`, body);
    expect([first.statusCode, second.statusCode]).toEqual([202, 202]);
    expect(jobsFor("apply-import", pending)).toHaveLength(2);
  });
});

describe("o mesmo arquivo ainda não confirmado em outro lote", () => {
  it("avisa, com o id só para quem enxerga o outro lote", async () => {
    const content = csv(["12/11/2026;Arquivo gêmeo;9,00;"]);
    const first = await preview(who.owner, unit2, content);
    expect((await detail(who.owner, first)).previousSameFile).toBeNull();
    const second = await preview(who.owner, unit1, content);
    expect((await detail(who.owner, second)).previousSameFile).toEqual({
      importId: first,
      status: "awaiting_confirmation",
      completedAt: null,
    });
    const third = await preview(who.owner, unit3, content);
    const seen = (await detail(managerElsewhere, third)).previousSameFile;
    expect(seen).toMatchObject({ importId: null, status: "awaiting_confirmation" });
  });
});

describe("folha: quem não vê as linhas (Review Focus 2)", () => {
  let id: string;

  beforeAll(async () => {
    id = await preview(
      who.owner,
      unit1,
      csv([`07/11/2026;${SECRET_NAME};3000,00;${payrollName}`, "07/11/2026;Pão;10,00;"]),
    );
  });

  it("gerente sem VER_FOLHA vê só contagens, na lista e no resumo", async () => {
    const response = await call(who.managerNoPayroll, "GET", `/api/imports/${id}`);
    expect(response.statusCode).toBe(200);
    const body = importDetailResponseSchema.parse(response.json());
    expect(body).toMatchObject({
      item: { canSeeRows: false, rowCount: 2, mapping: null },
      totals: [],
      rows: [],
      problems: [],
      file: null,
    });
    expect(response.body).not.toContain(SECRET_NAME);
    expect(response.body).not.toContain("300000");
    const list = await call(who.managerNoPayroll, "GET", "/api/imports");
    expect(list.body).not.toContain(SECRET_NAME);
  });

  it("não abre linhas, não confirma, não remapeia e não decide", async () => {
    const { item } = await detail(who.owner, id);
    const attempts = [
      call(who.managerNoPayroll, "GET", `/api/imports/${id}/rows`),
      call(who.managerNoPayroll, "PATCH", `/api/imports/${id}/rows/2`, { decision: "skip" }),
      call(who.managerNoPayroll, "PATCH", `/api/imports/${id}/mapping`, {
        mapping: MAPPING,
        expectedVersion: item.version,
      }),
      call(who.managerNoPayroll, "POST", `/api/imports/${id}/confirm`, {
        expectedVersion: item.version,
      }),
    ];
    for (const response of await Promise.all(attempts)) {
      expect(response.statusCode).toBe(403);
      expect(response.json()).toEqual({ code: "forbidden" });
    }
    expect((await detail(who.owner, id)).item.version).toBe(item.version);
  });

  it("não desfaz um lote com lançamento que ele não vê", async () => {
    await confirmAndApply(who.owner, id);
    const response = await call(who.managerNoPayroll, "POST", `/api/imports/${id}/undo`);
    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({ code: "import_has_restricted" });
    expect((await statusOf(id)).status).toBe("completed");
  });
});

describe("quem enviou e a folha", () => {
  const newManager = (permissions: string[]) =>
    member(tenantA, { role: "manager", unitIds: [unit1], permissions }, `${tenantA}.${unit1}`);

  it("perdeu VER_FOLHA: só contagens, sem confirmar, remapear nem decidir", async () => {
    const manager = await newManager(["VER_FOLHA"]);
    const id = await preview(
      manager,
      unit1,
      csv([`13/11/2026;${SECRET_NAME};3100,00;${payrollName}`, "13/11/2026;Leite;11,00;"]),
    );
    const { item } = await detail(manager, id);
    expect(item.canSeeRows).toBe(true);
    await admin("update memberships set permissions = '[]'::jsonb where user_id = $1", [
      manager.userId,
    ]);

    const response = await call(manager, "GET", `/api/imports/${id}`);
    expect(importDetailResponseSchema.parse(response.json())).toMatchObject({
      item: { canSeeRows: false, rowCount: 2, mapping: null },
      totals: [],
      rows: [],
      problems: [],
      file: null,
    });
    expect(response.body).not.toContain(SECRET_NAME);
    expect(response.body).not.toContain("310000");
    const attempts = await Promise.all([
      call(manager, "GET", `/api/imports/${id}/rows`),
      call(manager, "PATCH", `/api/imports/${id}/rows/2`, { decision: "skip" }),
      call(manager, "PATCH", `/api/imports/${id}/mapping`, {
        mapping: MAPPING,
        expectedVersion: item.version,
      }),
      call(manager, "POST", `/api/imports/${id}/confirm`, { expectedVersion: item.version }),
    ]);
    expect(attempts.map((r) => r.statusCode)).toEqual([403, 403, 403, 403]);
  });

  it("gerente sem VER_FOLHA com planilha comum vê, decide, confirma e grava", async () => {
    const manager = await newManager([]);
    const id = await preview(
      manager,
      unit1,
      csv(["14/11/2026;Ovos;14,00;", "14/11/2026;Sal;2,00;"]),
    );
    const body = await detail(manager, id);
    expect(body.item.canSeeRows).toBe(true);
    expect(body.rows).toHaveLength(2);
    expect(body.file?.header).toContain("Data");
    const skipped = await call(manager, "PATCH", `/api/imports/${id}/rows/3`, { decision: "skip" });
    expect(skipped.statusCode, skipped.body).toBe(200);
    await confirmAndApply(manager, id);
    expect((await detail(manager, id)).item).toMatchObject({
      status: "completed",
      importedCount: 1,
    });
  });
});

describe("mapeamento à mão", () => {
  it("sem resposta da IA, o resumo traz cabeçalho e amostra; remapear volta a analisar", async () => {
    mapperFails = true;
    const id = await preview(
      who.owner,
      unit1,
      csv(["08/11/2026;Compra com CPF 123.456.789-09;7,00;"]),
    ).finally(() => {
      mapperFails = false;
    });
    const body = await detail(who.owner, id);
    expect(body.item.errorCode).toBe("mapping_needed");
    expect(body.file).toEqual({
      headerRow: 0,
      header: ["Data", "Descrição", "Valor", "Categoria"],
      sample: [["08/11/2026", "Compra com CPF", "7,00", ""]],
    });
    expect((await detail(who.managerNoPayroll, id)).file).toBeNull();

    // A API nunca relê o arquivo: a prévia é a que a análise guardou.
    const read = h.media.get;
    h.media.get = async () => {
      throw new Error("a rota não lê o arquivo");
    };
    try {
      expect((await detail(who.owner, id)).file).toEqual(body.file);
    } finally {
      h.media.get = read;
    }

    const confirm = await call(who.owner, "POST", `/api/imports/${id}/confirm`, {
      expectedVersion: body.item.version,
    });
    expect(confirm.json()).toEqual({ code: "invalid_state" });
    const stale = await call(who.owner, "PATCH", `/api/imports/${id}/mapping`, {
      mapping: MAPPING,
      expectedVersion: 1,
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toEqual({ code: "stale_version" });

    const patched = await call(who.owner, "PATCH", `/api/imports/${id}/mapping`, {
      mapping: MAPPING,
      kind: "spreadsheet_entries",
      expectedVersion: body.item.version,
    });
    expect(patched.statusCode, patched.body).toBe(202);
    expect(importResponseSchema.parse(patched.json()).item.status).toBe("analyzing");
    expect(jobsFor("analyze-import", id)).toHaveLength(2);
    await workers().analyze({ tenantId: tenantA, importId: id });
    expect((await detail(who.owner, id)).rows).toHaveLength(1);
  });
});

describe("XML de NF-e pelo painel (DD-48, P18)", () => {
  it("o lançador envia: grava com canal import, aparece na lista e é achado pela chave", async () => {
    const note = nfe();
    const response = await send(who.staff, xmlUrl(unit1), note.xml);
    expect(response.statusCode, response.body).toBe(201);
    const body = importUploadResponseSchema.parse(response.json());
    expect(body.item).toMatchObject({ kind: "nfe_xml", status: "completed", unitId: unit1 });
    expect(body.missingCnpj).toBe(true);
    expect(body.item.importedCount).toBeGreaterThan(0);

    const query = `from=2026-01-01&to=2026-01-31&q=${note.key}`;
    const entries = await entriesOf(who.staff, query);
    expect(entries).toHaveLength(body.item.importedCount);
    const source = await call(who.owner, "GET", `/api/entries/${entries[0]?.id}/source`);
    expect(source.json()).toMatchObject({
      channel: "import",
      kind: "none",
      accessKey: note.key,
      restricted: false,
    });
    expect(jobsFor("analyze-import", body.item.id)).toEqual([]);
  });

  it("a mesma chave de tentativa devolve 200; outra tentativa da mesma nota é 409", async () => {
    const note = nfe();
    const key = crypto.randomUUID();
    const first = await send(who.owner, xmlUrl(unit1), note.xml, { key });
    const replay = await send(who.owner, xmlUrl(unit1), note.xml, { key });
    expect([first.statusCode, replay.statusCode]).toEqual([201, 200]);
    expect(itemOf(replay).id).toBe(itemOf(first).id);

    const again = await send(who.owner, xmlUrl(unit1), note.xml);
    expect(again.statusCode).toBe(409);
    const body = importNfeRefusalSchema.parse(again.json());
    expect(body).toMatchObject({ code: "nfe_duplicate", registeredBy: "Pessoa" });
    expect(body.registeredAt).toBeDefined();
    expect(body.item).toMatchObject({ status: "failed", errorCode: "nfe_duplicate" });
  });

  it("recusa do conteúdo: 422 com o código e o lote failed, sem lançamento", async () => {
    const response = await send(who.owner, xmlUrl(unit1), "<nada/>");
    expect(response.statusCode).toBe(422);
    const body = importNfeRefusalSchema.parse(response.json());
    expect(body).toMatchObject({ code: "not_nfe", item: { status: "failed" } });
    expect(await countOf("select 1 from entries where import_id = $1", [body.item.id])).toBe(0);
  });

  it("o lote vai para a unidade do CNPJ destinatário", async () => {
    await admin("update units set cnpj = '98765432000110' where id = $1", [unit2]);
    try {
      const response = await send(who.owner, xmlUrl(unit1), nfe().xml);
      expect(response.statusCode, response.body).toBe(201);
      expect(itemOf(response)).toMatchObject({ unitId: unit2 });
    } finally {
      await admin("update units set cnpj = null where id = $1", [unit2]);
    }
  });

  it("lote parado em importing com lançamentos é concluído pela repetição, nunca marcado failed", async () => {
    const note = nfe();
    const key = crypto.randomUUID();
    const first = await send(who.owner, xmlUrl(unit1), note.xml, { key });
    const { id, importedCount } = itemOf(first);
    await admin("update imports set status = 'importing', completed_at = null where id = $1", [id]);

    const replay = await send(who.owner, xmlUrl(unit1), note.xml, { key });
    expect(replay.statusCode, replay.body).toBe(200);
    expect(itemOf(replay)).toMatchObject({ id, status: "completed", importedCount });
    expect(await countOf("select 1 from entries where import_id = $1", [id])).toBe(importedCount);
  });

  it("lote parado em importing sem lançamentos é registrado pela repetição, do arquivo guardado", async () => {
    const note = nfe();
    const key = crypto.randomUUID();
    const id = uuidv7();
    const stored = await h.media.put({
      tenantId: tenantA,
      bytes: new TextEncoder().encode(note.xml),
      contentType: "application/xml",
    });
    await admin(
      `insert into imports (id, tenant_id, unit_id, kind, status, source, client_request_id,
         file_key, file_name, file_sha256, file_size, created_by)
       values ($1, $2, $3, 'nfe_xml', 'importing', 'web', $4, $5, 'nota.xml', 's', 1, $6)`,
      [id, tenantA, unit1, key, stored.key, who.owner.userId],
    );
    const replay = await send(who.owner, xmlUrl(unit1), "outro corpo", { key });
    expect(replay.statusCode, replay.body).toBe(200);
    expect(itemOf(replay)).toMatchObject({ id, status: "completed" });
    expect(
      await countOf("select 1 from fiscal_documents where import_id = $1 and access_key = $2", [
        id,
        note.key,
      ]),
    ).toBe(1);
  });

  it("R18 F2 o painel segue categorizando sem a permissão de IA do canal", async () => {
    const appDb = createDatabase(h.appPool);
    const imports = createImportRepo(appDb);
    const stored = await h.media.put({
      tenantId: tenantA,
      bytes: new TextEncoder().encode(nfe().xml),
      contentType: "application/xml",
    });
    const id = uuidv7();
    await admin(
      `insert into imports (id, tenant_id, unit_id, kind, status, source, client_request_id,
         file_key, file_name, file_sha256, file_size, created_by)
       values ($1, $2, $3, 'nfe_xml', 'importing', 'web', $4, $5, 'nota.xml', 's', 1, $6)`,
      [id, tenantA, unit1, crypto.randomUUID(), stored.key, who.owner.userId],
    );
    const record = await imports.findRecord(tenantA, id);
    if (!record) throw new Error("lote do teste não encontrado");
    const categorizer = createFakeItemCategorizer([["Mercearia"]]);
    const outcome = await finishPanelNfe(
      {
        imports,
        store: createEntryStore(appDb),
        media: h.media,
        appDb,
        itemCategorizer: categorizer,
        clock: createSystemClock(),
        newId: uuidv7,
      },
      {
        record,
        viewer: {
          userId: who.owner.userId,
          actor: { role: "owner", permissions: [], panelAccess: true, units: "all" },
        },
      },
    );
    expect(outcome).toMatchObject({ kind: "completed" });
    expect(categorizer.calls).toHaveLength(1);
    expect(categorizer.calls[0]?.mayCallAgain).toBeUndefined();
    const { rows } = await admin(
      `select c.name from entries e join categories c on c.id = e.category_id
       where e.import_id = $1`,
      [id],
    );
    expect(rows).toEqual([{ name: "Mercearia" }]);
  });

  it("o contador não envia e outra empresa registra a mesma chave sem conflito", async () => {
    const note = nfe();
    expect((await send(who.accountant, xmlUrl(unit1), note.xml)).statusCode).toBe(403);
    expect((await send(who.owner, xmlUrl(unit1), note.xml)).statusCode).toBe(201);
    const other = await send(ownerB, xmlUrl(unitB), note.xml);
    expect(other.statusCode, other.body).toBe(201);
    const { rows } = await admin("select tenant_id from imports where id = $1", [itemOf(other).id]);
    expect(rows).toEqual([{ tenant_id: tenantB }]);
  });
});

describe("repetição e recorte (revisão)", () => {
  const url = () => uploadUrl("spreadsheet_entries", unit1);

  it("fila fora no reenvio do upload: 503 e o lote continua analisando", async () => {
    const key = crypto.randomUUID();
    const first = await send(who.owner, url(), csv(["01/11/2026;A;1,00;"]), { key });
    h.exports.failNext = true;
    const again = await send(who.owner, url(), csv([]), { key });
    expect(again.statusCode).toBe(503);
    expect(again.json()).toEqual({ code: "queue_unavailable" });
    expect(await statusOf(itemOf(first).id)).toMatchObject({
      status: "analyzing",
      error_code: null,
    });
  });

  it("fila fora no reenvio da confirmação: 503 e o lote continua gravando", async () => {
    const id = await preview(who.owner, unit1, csv(["09/11/2026;Reenvio sem fila;3,00;"]));
    const body = { expectedVersion: (await detail(who.owner, id)).item.version };
    expect((await call(who.owner, "POST", `/api/imports/${id}/confirm`, body)).statusCode).toBe(
      202,
    );
    h.exports.failNext = true;
    const again = await call(who.owner, "POST", `/api/imports/${id}/confirm`, body);
    expect(again.statusCode).toBe(503);
    expect(await statusOf(id)).toMatchObject({ status: "importing", error_code: null });
  });

  it("quem perdeu import:data não reabre a planilha repetindo a chave como XML", async () => {
    const demoted = await member(
      tenantA,
      { role: "manager", unitIds: [unit1] },
      `${tenantA}.${unit1}`,
    );
    const key = crypto.randomUUID();
    expect((await send(demoted, url(), csv([]), { key })).statusCode).toBe(202);
    await admin("update memberships set role = 'staff' where user_id = $1 and tenant_id = $2", [
      demoted.userId,
      tenantA,
    ]);
    const response = await send(demoted, uploadUrl("nfe_xml", unit1), "<x/>", { key });
    expect(response.statusCode, response.body).toBe(403);
    expect(response.json()).toEqual({ code: "forbidden" });
  });

  it("a duplicidade da nota olha todas as unidades de acesso, não só a escolhida", async () => {
    const d = await addTenant("Empresa D", ["D1", "D2"]);
    const [d1, d2] = d.unitIds as [string, string];
    const ownerD = await member(d.tenantId, { role: "owner" }, `${d.tenantId}.all`);
    const first = await send(ownerD, xmlUrl(d1), nfe().xml);
    expect(first.statusCode, first.body).toBe(201);
    const second = await send(ownerD, xmlUrl(d2), nfe().xml);
    expect(second.statusCode, second.body).toBe(201);
    const { rows } = await admin("select flags from entries where import_id = $1", [
      itemOf(second).id,
    ]);
    expect(rows.every((row) => row.flags.includes("possible_duplicate"))).toBe(true);
  });
});

describe("extrato bancário (E14c, RF35.Obs5)", () => {
  /** Transações de despesa em 20/11/2026: `[FITID, valor]`. */
  const statement = (lines: readonly (readonly [string, string])[]) =>
    [
      "<OFX><BANKTRANLIST>",
      ...lines.map(
        ([fit, amount]) =>
          `<STMTTRN><DTPOSTED>20261120<TRNAMT>-${amount}<FITID>${fit}<MEMO>PAGTO ${fit}</STMTTRN>`,
      ),
      "</BANKTRANLIST></OFX>",
    ].join("\r\n");
  const ofxUrl = () => uploadUrl("bank_statement", unit1, "extrato.ofx");

  async function analyzedStatement(content: string) {
    const response = await send(who.owner, ofxUrl(), content);
    expect(response.statusCode, response.body).toBe(202);
    const { id } = itemOf(response);
    await workers().analyze({ tenantId: tenantA, importId: id });
    return id;
  }

  const decide = (user: Who, id: string, position: number, body: unknown) =>
    call(user, "PATCH", `/api/imports/${id}/rows/${position}`, body);

  it("OFX é guardado como OFX, mostra os candidatos e a pessoa escolhe um", async () => {
    const existing = await preview(
      who.owner,
      unit1,
      csv(["20/11/2026;Gelo;71,13;", "20/11/2026;Carvão;71,13;"]),
    );
    await confirmAndApply(who.owner, existing);
    const { rows: created } = await admin("select id from entries where import_id = $1", [
      existing,
    ]);
    const ids = created.map((row) => row.id as string).sort();

    const id = await analyzedStatement(
      statement([
        ["RT1", "71.13"],
        ["RT2", "71.13"],
      ]),
    );
    const stored = await admin("select file_key from imports where id = $1", [id]);
    expect(h.media.files.get(stored.rows[0].file_key)?.contentType).toBe("application/x-ofx");

    const found = await detail(who.owner, id);
    expect(found.item).toMatchObject({ kind: "bank_statement", mapping: null });
    expect(found.file).toBeNull();
    expect(found.rows[0]).toMatchObject({ matchEntryId: null, matchKind: null, decision: "skip" });
    expect([...(found.rows[0]?.candidateEntryIds ?? [])].sort()).toEqual(ids);
    const page = importRowsResponseSchema.parse(
      (await call(who.owner, "GET", `/api/imports/${id}/rows`)).json(),
    );
    expect(page.rows[0]?.candidateEntryIds).toHaveLength(2);

    // OFX não tem colunas a remapear.
    const remap = await call(who.owner, "PATCH", `/api/imports/${id}/mapping`, {
      mapping: MAPPING,
      expectedVersion: found.item.version,
    });
    expect([remap.statusCode, remap.json()]).toEqual([409, { code: "invalid_state" }]);

    const choose = { decision: "reconcile", entryId: ids[0] };
    for (const body of [{ decision: "reconcile" }, { decision: "skip", entryId: ids[0] }]) {
      expect((await decide(who.owner, id, 1, body)).statusCode).toBe(400);
    }
    const outside = await decide(who.owner, id, 1, { decision: "reconcile", entryId: uuidv7() });
    expect([outside.statusCode, outside.json()]).toEqual([422, { code: "invalid_entry" }]);

    // Lançador e a outra empresa continuam barrados.
    expect((await decide(who.staff, id, 1, choose)).statusCode).toBe(403);
    expect((await call(who.staff, "GET", `/api/imports/${id}`)).statusCode).toBe(403);
    expect((await decide(ownerB, id, 1, choose)).statusCode).toBe(404);
    expect((await call(ownerB, "GET", `/api/imports/${id}/rows`)).statusCode).toBe(404);

    expect((await decide(who.owner, id, 1, choose)).statusCode).toBe(200);
    const taken = await decide(who.owner, id, 2, choose);
    expect([taken.statusCode, taken.json()]).toEqual([409, { code: "entry_taken" }]);

    const chosen = (await detail(who.owner, id)).rows[0];
    expect(chosen).toMatchObject({
      matchEntryId: ids[0],
      matchKind: "exact",
      decision: "reconcile",
    });
    await confirmAndApply(who.owner, id);
    expect(await statusOf(id)).toMatchObject({ status: "completed" });
    expect(await countOf("select 1 from entries where import_id = $1", [id])).toBe(0);
  });

  it("CSV do banco é aceito e o mapeamento dele pode ser ajustado", async () => {
    const response = await send(
      who.owner,
      uploadUrl("bank_statement", unit1, "extrato.csv"),
      csv(["20/11/2026;Tarifa do banco;3,17;"]),
    );
    expect(response.statusCode, response.body).toBe(202);
    const { id } = itemOf(response);
    await workers().analyze({ tenantId: tenantA, importId: id });
    const found = await detail(who.owner, id);
    expect(found.item).toMatchObject({ status: "awaiting_confirmation", kind: "bank_statement" });
    expect(found.file?.header).toEqual(["Data", "Descrição", "Valor", "Categoria"]);
    const remap = await call(who.owner, "PATCH", `/api/imports/${id}/mapping`, {
      mapping: MAPPING,
      kind: "bank_statement",
      expectedVersion: found.item.version,
    });
    expect(remap.statusCode, remap.body).toBe(202);
  });

  it("OFX inválido: o lote falha com o código do OFX", async () => {
    const id = await analyzedStatement("não é um extrato");
    expect((await detail(who.owner, id)).item).toMatchObject({
      status: "failed",
      errorCode: "ofx_invalid",
    });
  });
});
