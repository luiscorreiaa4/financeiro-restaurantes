import type { ColumnMapping } from "@app/core";
import type {
  EntryDetail,
  ImportDetailResponse,
  ImportItem,
  ImportRowItem,
} from "@app/core/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render } from "@testing-library/react";
import type { ReactNode } from "react";
import type { ImportsApi } from "./imports-api";
import type { ImportsScope } from "./use-imports";

export const TENANT = "0193a1b2-0000-7000-8000-0000000000aa";
export const UNIT = "all";

export function importId(n: number): string {
  return `0193a1b2-0000-7000-8000-${String(n).padStart(12, "0")}`;
}

export function importFixture(overrides: Partial<ImportItem> = {}): ImportItem {
  return {
    id: importId(1),
    unitId: importId(900),
    unitName: "Unidade Centro",
    kind: "spreadsheet_entries",
    status: "awaiting_confirmation",
    source: "web",
    fileName: "lancamentos.xlsx",
    fileSize: 2048,
    mapping: null,
    mappingSource: null,
    rowCount: 0,
    importedCount: 0,
    duplicateCount: 0,
    errorCount: 0,
    errorCode: null,
    version: 1,
    createdBy: { id: importId(800), name: "Dona Maria" },
    createdAt: "2026-12-10T12:00:00.000Z",
    confirmedAt: null,
    completedAt: null,
    undoneAt: null,
    canSeeRows: true,
    ...overrides,
  };
}

export function importRowFixture(overrides: Partial<ImportRowItem> = {}): ImportRowItem {
  return {
    position: 0,
    cells: [],
    occurredOn: "2026-12-01",
    description: "Compra de hortifruti",
    amountCents: 12_345,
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
    ...overrides,
  };
}

export function importDetailFixture(
  overrides: Partial<ImportDetailResponse> = {},
): ImportDetailResponse {
  return {
    item: importFixture(),
    totals: [],
    problems: [],
    rows: [],
    file: null,
    previousSameFile: null,
    ...overrides,
  };
}

/** Mapeamento da IA para a planilha de exemplo: data, descrição e valor nas três primeiras colunas. */
export function mappingFixture(overrides: Partial<ColumnMapping> = {}): ColumnMapping {
  return {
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
    ...overrides,
  };
}

/** Cabeçalho e cinco linhas de amostra do arquivo (o que a análise guardou). */
export function fileFixture(
  overrides: Partial<NonNullable<ImportDetailResponse["file"]>> = {},
): NonNullable<ImportDetailResponse["file"]> {
  return {
    headerRow: 0,
    header: ["Data", "Histórico", "Valor"],
    sample: [
      ["01/12/2026", "Compra de hortifruti", "-123,45"],
      ["02/12/2026", "Venda do dia", "1.500,00"],
      ["03/12/2026", "Gás", "-80,00"],
      ["04/12/2026", "Venda do dia", "1.720,00"],
      ["05/12/2026", "Energia", "-310,10"],
    ],
    ...overrides,
  };
}

/** Lançamento candidato da conciliação, como o `GET /api/entries/:id` o devolve. */
export function entrySummaryFixture(overrides: Partial<EntryDetail> = {}): EntryDetail {
  return {
    id: importId(500),
    version: 1,
    type: "expense",
    occurredOn: "2026-12-01",
    paidOn: "2026-12-01",
    description: "Gás de cozinha",
    quantity: null,
    quantityUnit: null,
    orders: null,
    amountCents: 45_000,
    feeCents: 0,
    netCents: 45_000,
    category: { id: importId(600), name: "Insumos" },
    supplier: null,
    paymentMethod: null,
    salesChannel: null,
    unit: { id: importId(900), name: "Unidade Centro" },
    createdBy: { id: importId(800), name: "Dona Maria" },
    originChannel: "whatsapp",
    flags: [],
    createdAt: "2026-12-01T12:00:00.000Z",
    canEdit: true,
    canDelete: true,
    canRestore: false,
    feePercentBp: 0,
    feeFixedCents: 0,
    updatedAt: "2026-12-01T12:00:00.000Z",
    deleted: null,
    versions: [],
    ...overrides,
  };
}

const unprepared = () => Promise.reject(new Error("rota não preparada neste teste"));

/** API de importações para teste: o que não for informado recusa, e a lista responde vazia. */
export function fakeImportsApi(overrides: Partial<ImportsApi> = {}): ImportsApi {
  return {
    list: () => Promise.resolve({ items: [], nextCursor: null }),
    detail: unprepared,
    rows: unprepared,
    upload: unprepared,
    setMapping: unprepared,
    decide: unprepared,
    confirm: unprepared,
    undo: unprepared,
    entrySummary: () => Promise.resolve(null),
    ...overrides,
  };
}

export function scopeOf(api: ImportsApi): ImportsScope {
  return { ctx: { tenantId: TENANT, unitId: UNIT }, api };
}

export function renderWithQuery(ui: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrap = (node: ReactNode) => (
    <QueryClientProvider client={client}>{node}</QueryClientProvider>
  );
  const result = render(wrap(ui));
  return { ...result, client, rerender: (next: ReactNode) => result.rerender(wrap(next)) };
}
