// Importações da API falsa (F13b, RF35, RF31): espelha /api/imports* à mão, sem a regra de verdade
// (análise, conciliação e gravação reais ficam na API real). O estado fica em memória e volta ao
// inicial com resetImports(). Sem Math.random e sem Date.now: ids, datas e tamanhos vêm de constantes
// fixas ou do contador do estado. O contrato é packages/core/src/contracts/imports.ts, espelhado à
// mão (este arquivo não importa o TypeScript).
//
// Cada GET /api/imports/:id responde com o estado atual e só depois avança um passo o lote
// (analyzing → awaiting_confirmation, importing → completed). Assim o polling da tela vê as duas.
//
// Lotes de partida: L2 (extrato OFX aguardando, com uma linha "near", uma com dois candidatos e uma
// "exact") e L3 (planilha concluída com folha: o gerente a vê sem linhas, canSeeRows falso).

const DOCUMENT_MAX_BYTES = 10 * 1024 * 1024;
const CREATED_AT = "2026-12-10T12:00:00.000Z";
const COMPLETED_AT = "2026-12-10T12:30:00.000Z";
const UNDONE_AT = "2026-12-11T09:00:00.000Z";
const ROWS_PAGE = 50;

const UNIT = { id: "0190a000-0000-7000-8000-0000000000a1", name: "Matriz" };
// Lançamentos que a API falsa de lançamentos já tem (fake-entries.mjs, ids fixos).
const ENTRY_NEAR = "0190a700-0000-7000-8000-000000000059";
const ENTRY_A = "0190a700-0000-7000-8000-000000000057";
const ENTRY_B = "0190a700-0000-7000-8000-000000000055";
const ENTRY_EXACT = "0190a700-0000-7000-8000-000000000053";

const importId = (n) => `0190a800-0000-7000-8000-${String(n).padStart(12, "0")}`;
const userId = (n) => `0190a000-0000-7000-8000-${String(n).padStart(12, "0")}`;

const AUTHORS = {
  owner: { id: userId(0xb1), name: "Dona Maria" },
  manager: { id: userId(0xb2), name: "Carlos Gerente" },
  staff: { id: userId(0xb3), name: "Ana Lançadora" },
};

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
  direction: "by_sign",
  dateOrder: "dmy",
  decimalSeparator: ",",
};

const FILE_PREVIEW = {
  headerRow: 0,
  header: ["Data", "Histórico", "Valor"],
  sample: [
    ["01/12/2026", "Compra de hortifruti", "-123,45"],
    ["02/12/2026", "Mercadoria repetida", "-80,00"],
    ["03/12/2026", "Sem valor", ""],
  ],
};

function row(position, fields) {
  return {
    position,
    cells: [],
    occurredOn: "2026-12-01",
    description: "",
    amountCents: 10_000,
    direction: "expense",
    categoryName: null,
    paymentMethodName: null,
    salesChannelName: null,
    supplierName: null,
    orders: null,
    paidOn: null,
    status: "ok",
    errorCode: null,
    decision: "import",
    flags: [],
    matchEntryId: null,
    matchKind: null,
    candidateEntryIds: [],
    ...fields,
  };
}

/** As três linhas de uma planilha recém-analisada: ok, duplicada e com erro. */
function spreadsheetRows() {
  return [
    row(0, { description: "Compra de hortifruti", amountCents: 12_345 }),
    row(1, {
      occurredOn: "2026-12-02",
      description: "Mercadoria repetida",
      amountCents: 8_000,
      status: "duplicate",
      decision: "skip",
      flags: ["possible_duplicate"],
    }),
    row(2, {
      occurredOn: "2026-12-03",
      description: "Sem valor",
      amountCents: null,
      direction: null,
      status: "error",
      errorCode: "empty_amount",
      decision: "skip",
    }),
  ];
}

const SPREADSHEET_TOTALS = [
  { month: "2026-12", direction: "expense", count: 1, totalCents: 12_345 },
];

function statementRows() {
  return [
    row(0, {
      description: "GAS COZ",
      amountCents: 10_303,
      matchKind: "near",
      matchEntryId: ENTRY_NEAR,
      decision: "reconcile",
      flags: ["amount_to_review"],
    }),
    row(1, {
      occurredOn: "2026-10-17",
      description: "PIX MERCADO",
      amountCents: 84_464,
      candidateEntryIds: [ENTRY_A, ENTRY_B],
      decision: "skip",
    }),
    row(2, {
      occurredOn: "2026-11-02",
      description: "MERCEARIA 53",
      amountCents: 52_788,
      matchKind: "exact",
      matchEntryId: ENTRY_EXACT,
      decision: "skip",
    }),
    row(3, { occurredOn: "2026-12-04", description: "TARIFA BANCARIA", amountCents: 1_990 }),
  ];
}

const STATEMENT_TOTALS = [{ month: "2026-12", direction: "expense", count: 1, totalCents: 1_990 }];

function baseItem(id, fields) {
  return {
    id,
    unitId: UNIT.id,
    unitName: UNIT.name,
    kind: "spreadsheet_entries",
    status: "analyzing",
    source: "web",
    fileName: "arquivo.xlsx",
    fileSize: 2048,
    mapping: null,
    mappingSource: null,
    rowCount: 0,
    importedCount: 0,
    duplicateCount: 0,
    errorCount: 0,
    errorCode: null,
    version: 1,
    createdBy: AUTHORS.owner,
    createdAt: CREATED_AT,
    confirmedAt: null,
    completedAt: null,
    undoneAt: null,
    ...fields,
  };
}

function freshState() {
  return {
    items: [
      // Lotes de partida (os mais antigos); os enviados pela tela entram na frente.
      {
        item: baseItem(importId(3), {
          fileName: "folha-de-novembro.xlsx",
          status: "completed",
          rowCount: 12,
          importedCount: 12,
          confirmedAt: CREATED_AT,
          completedAt: COMPLETED_AT,
          version: 4,
        }),
        rows: spreadsheetRows(),
        totals: [],
        file: null,
        restrictedFor: ["manager"],
      },
      {
        item: baseItem(importId(2), {
          kind: "bank_statement",
          fileName: "extrato-novembro.ofx",
          status: "awaiting_confirmation",
          rowCount: 4,
          duplicateCount: 0,
          errorCount: 0,
          version: 2,
        }),
        rows: statementRows(),
        totals: STATEMENT_TOTALS,
        file: null,
        restrictedFor: [],
      },
    ],
    byRequestId: new Map(),
    next: 10,
    lastUploadBytes: null,
  };
}
let state = freshState();

export function resetImports() {
  state = freshState();
}

/** Tamanho (bytes) do corpo do último POST /api/imports: prova que o arquivo chegou inteiro. */
export function lastUploadBytes() {
  return state.lastUploadBytes;
}

const NOT_FOUND = { status: 404, body: { code: "not_found" } };
const FORBIDDEN = { status: 403, body: { code: "forbidden" } };
// Conta que não grava (RF37.R3 e R6): lê tudo e não envia, mapeia, decide, confirma nem desfaz.
const READ_ONLY = { status: 403, body: { code: "account_read_only" } };
const reply = (status, body) => ({ status, body });

const canImport = (role) => role === "owner" || role === "manager";
const canSendXml = (role) => role === "owner" || role === "manager" || role === "staff";

function canSee(entry, role) {
  return !entry.restrictedFor.includes(role);
}

/** O lote como o ator o vê: quem não vê as linhas recebe só situação e contagens. */
function toItem(entry, role) {
  const visible = canSee(entry, role);
  return {
    ...entry.item,
    mapping: visible ? entry.item.mapping : null,
    canSeeRows: visible,
  };
}

function find(id, role) {
  const entry = state.items.find((candidate) => candidate.item.id === id);
  if (!entry) return null;
  // Quem só envia XML não enxerga lote de planilha ou extrato.
  if (!canImport(role) && entry.item.kind !== "nfe_xml") return null;
  return entry;
}

/** Depois de responder, o lote anda um passo (o que a análise e a gravação reais fariam). */
function advance(entry) {
  const { item } = entry;
  if (item.status === "analyzing") {
    item.status = "awaiting_confirmation";
    item.version += 1;
    // Planilha e CSV têm colunas para mapear; o OFX do extrato não tem mapeamento nem amostra.
    if (item.kind !== "bank_statement") {
      item.mapping = item.mapping ?? MAPPING;
      item.mappingSource = item.mappingSource ?? "ai";
      entry.file = FILE_PREVIEW;
    }
    if (entry.rows.length === 0) {
      entry.rows = spreadsheetRows();
      entry.totals = SPREADSHEET_TOTALS;
    }
    item.rowCount = entry.rows.length;
    item.duplicateCount = entry.rows.filter((r) => r.status === "duplicate").length;
    item.errorCount = entry.rows.filter((r) => r.status === "error").length;
  } else if (item.status === "importing") {
    item.status = "completed";
    item.version += 1;
    item.completedAt = COMPLETED_AT;
    item.importedCount = entry.rows.filter(
      (r) => r.decision !== "skip" && r.status !== "error",
    ).length;
  }
}

function detail(id, role) {
  const entry = find(id, role);
  if (!entry) return NOT_FOUND;
  const visible = canSee(entry, role);
  const item = toItem(entry, role);
  const showRows = visible && item.status !== "analyzing" && item.status !== "undone";
  const body = {
    item,
    totals: showRows ? entry.totals : [],
    problems: showRows ? entry.rows.filter((r) => r.status === "error").slice(0, 20) : [],
    rows: showRows ? entry.rows.slice(0, 20) : [],
    file: visible && item.status === "awaiting_confirmation" ? entry.file : null,
    previousSameFile: null,
  };
  advance(entry);
  return reply(200, body);
}

function rowsOf(id, query, role) {
  const entry = find(id, role);
  if (!entry) return NOT_FOUND;
  if (!canSee(entry, role)) return FORBIDDEN;
  if (entry.item.status === "analyzing") return reply(200, { rows: [], nextCursor: null });
  const status = query.get("status");
  const cursor = query.has("cursor") ? Number(query.get("cursor")) : 0;
  const matching = entry.rows.filter((r) => (status === null ? true : r.status === status));
  const page = matching.filter((r) => r.position >= cursor).slice(0, ROWS_PAGE + 1);
  const next = page.length > ROWS_PAGE ? page[ROWS_PAGE].position : null;
  return reply(200, { rows: page.slice(0, ROWS_PAGE), nextCursor: next });
}

function setMapping(id, body, role) {
  const entry = find(id, role);
  if (!entry) return NOT_FOUND;
  if (!canSee(entry, role)) return FORBIDDEN;
  if (
    body.expectedVersion !== entry.item.version ||
    entry.item.status !== "awaiting_confirmation"
  ) {
    return reply(409, { code: "invalid_state" });
  }
  entry.item.mapping = body.mapping;
  entry.item.mappingSource = "user";
  if (body.kind) entry.item.kind = body.kind;
  entry.item.status = "analyzing";
  entry.item.errorCode = null;
  entry.item.version += 1;
  return reply(202, { item: toItem(entry, role) });
}

function decide(id, position, body, role) {
  const entry = find(id, role);
  if (!entry) return NOT_FOUND;
  if (!canSee(entry, role)) return FORBIDDEN;
  const target = entry.rows.find((r) => r.position === Number(position));
  if (!target) return NOT_FOUND;
  if (entry.item.status !== "awaiting_confirmation") return reply(409, { code: "invalid_state" });
  if (target.status === "error") return reply(422, { code: "row_has_error" });
  target.decision = body.decision;
  if (body.decision === "reconcile") target.matchEntryId = body.entryId;
  return reply(200, { item: toItem(entry, role) });
}

function confirm(id, body, role) {
  const entry = find(id, role);
  if (!entry) return NOT_FOUND;
  if (!canSee(entry, role)) return FORBIDDEN;
  if (
    body.expectedVersion !== entry.item.version ||
    entry.item.status !== "awaiting_confirmation"
  ) {
    return reply(409, { code: "invalid_state" });
  }
  entry.item.status = "importing";
  entry.item.confirmedAt = COMPLETED_AT;
  entry.item.version += 1;
  return reply(202, { item: toItem(entry, role) });
}

function undo(id, role) {
  const entry = find(id, role);
  if (!entry) return NOT_FOUND;
  // A API decide: lote com folha só se desfaz por quem a vê.
  if (!canSee(entry, role)) return reply(403, { code: "import_has_restricted" });
  if (entry.item.status !== "completed") return reply(409, { code: "invalid_state" });
  const removed = entry.item.importedCount;
  entry.item.status = "undone";
  entry.item.undoneAt = UNDONE_AT;
  entry.item.version += 1;
  return reply(200, { item: toItem(entry, role), removed });
}

function list(role) {
  const items = state.items
    .filter((entry) => canImport(role) || entry.item.kind === "nfe_xml")
    .map((entry) => toItem(entry, role));
  return reply(200, { items, nextCursor: null });
}

function nfeItem(id, fileName, fields) {
  return baseItem(id, {
    kind: "nfe_xml",
    fileName,
    source: "web",
    ...fields,
  });
}

function upload(query, bytes, role, requestId, readOnly) {
  state.lastUploadBytes = bytes.length;
  const kind = query.get("kind");
  const fileName = query.get("fileName") ?? "arquivo";
  const allowed = kind === "nfe_xml" ? canSendXml(role) : canImport(role);
  if (!allowed) return FORBIDDEN;
  if (readOnly) return READ_ONLY;
  if (bytes.length > DOCUMENT_MAX_BYTES) return reply(413, { code: "file_too_large" });
  if (bytes.length === 0) return reply(422, { code: "empty_file" });

  const key = requestId === undefined ? null : `${role}|${requestId}`;
  if (key !== null && state.byRequestId.has(key)) {
    const existing = state.items.find((entry) => entry.item.id === state.byRequestId.get(key));
    if (existing) return reply(200, { item: toItem(existing, role), missingCnpj: false });
  }

  const id = importId(state.next++);
  const author = AUTHORS[role];
  const size = bytes.length;

  if (kind === "nfe_xml") {
    if (fileName === "nota-repetida.xml") {
      const item = nfeItem(id, fileName, {
        status: "failed",
        errorCode: "nfe_duplicate",
        fileSize: size,
        createdBy: author,
      });
      const entry = { item, rows: [], totals: [], file: null, restrictedFor: [] };
      state.items.unshift(entry);
      if (key !== null) state.byRequestId.set(key, id);
      return reply(409, {
        code: "nfe_duplicate",
        item: toItem(entry, role),
        registeredAt: "2026-12-09T15:30:00.000Z",
        registeredBy: "Joana",
      });
    }
    const item = nfeItem(id, fileName, {
      status: "completed",
      rowCount: 2,
      importedCount: 2,
      fileSize: size,
      createdBy: author,
      completedAt: COMPLETED_AT,
      version: 2,
    });
    const entry = { item, rows: [], totals: [], file: null, restrictedFor: [] };
    state.items.unshift(entry);
    if (key !== null) state.byRequestId.set(key, id);
    return reply(201, { item: toItem(entry, role), missingCnpj: true });
  }

  const item = baseItem(id, { kind, fileName, fileSize: size, createdBy: author });
  const entry = { item, rows: [], totals: [], file: null, restrictedFor: [] };
  state.items.unshift(entry);
  if (key !== null) state.byRequestId.set(key, id);
  return reply(202, { item: toItem(entry, role), missingCnpj: false });
}

/**
 * Responde uma rota de /api/imports*. `body` é o JSON já lido, ou o Buffer do arquivo no
 * POST /api/imports. `ctx` traz o papel do ator, a chave de tentativa do cabeçalho e `readOnly`
 * quando a conta não grava. Como na API, a permissão é conferida antes da situação da conta.
 */
export function answerImports(method, url, body, ctx) {
  const parsed = new URL(url, "http://localhost");
  const path = parsed.pathname;
  const { role, requestId, readOnly = false } = ctx;

  if (method === "POST" && path === "/api/imports") {
    return upload(
      parsed.searchParams,
      Buffer.isBuffer(body) ? body : Buffer.alloc(0),
      role,
      requestId,
      readOnly,
    );
  }
  if (!canImport(role)) return FORBIDDEN;
  if (method !== "GET" && readOnly) return READ_ONLY;
  if (method === "GET" && path === "/api/imports") return list(role);

  const rows = /^\/api\/imports\/([^/]+)\/rows$/.exec(path);
  if (method === "GET" && rows) return rowsOf(rows[1], parsed.searchParams, role);
  const one = /^\/api\/imports\/([^/]+)$/.exec(path);
  if (method === "GET" && one) return detail(one[1], role);
  const mapping = /^\/api\/imports\/([^/]+)\/mapping$/.exec(path);
  if (method === "PATCH" && mapping) return setMapping(mapping[1], body, role);
  const decision = /^\/api\/imports\/([^/]+)\/rows\/(\d+)$/.exec(path);
  if (method === "PATCH" && decision) return decide(decision[1], decision[2], body, role);
  const confirmation = /^\/api\/imports\/([^/]+)\/confirm$/.exec(path);
  if (method === "POST" && confirmation) return confirm(confirmation[1], body, role);
  const undoing = /^\/api\/imports\/([^/]+)\/undo$/.exec(path);
  if (method === "POST" && undoing) return undo(undoing[1], role);
  return NOT_FOUND;
}

export const IMPORT_FAKE_IDS = { statement: importId(2), restricted: importId(3) };
