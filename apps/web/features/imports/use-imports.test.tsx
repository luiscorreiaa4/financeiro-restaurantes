import type { ImportItem, ImportMappingBody } from "@app/core/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api/client";
import { tenantKey } from "@/lib/query/keys";
import {
  fakeImportsApi,
  importDetailFixture,
  importFixture,
  importId,
  importRowFixture,
  scopeOf,
} from "./imports-test-helpers";
import {
  IMPORTS_POLL_MS,
  isImportBusy,
  nfeRefusalOf,
  useConfirmImport,
  useDecideRow,
  useImportDetail,
  useImportList,
  useImportRows,
  useRefreshEntryDataOnCompleted,
  useSetMapping,
  useUndoImport,
} from "./use-imports";

function newClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}

function wrapperOf(client: QueryClient) {
  return ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client }, children);
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const ID = importId(1);

const MAPPING: ImportMappingBody["mapping"] = {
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

function detailOf(status: ImportItem["status"]) {
  return Promise.resolve(importDetailFixture({ item: importFixture({ id: ID, status }) }));
}

describe("situação ocupada do lote", () => {
  it("só analisando e gravando contam como ocupados", () => {
    expect(IMPORTS_POLL_MS).toBe(3000);
    expect(isImportBusy(importFixture({ status: "analyzing" }))).toBe(true);
    expect(isImportBusy(importFixture({ status: "importing" }))).toBe(true);
    for (const status of ["awaiting_confirmation", "completed", "failed", "undone"] as const) {
      expect(isImportBusy(importFixture({ status }))).toBe(false);
    }
  });
});

describe("consulta do lote (RF35)", () => {
  it("consulta de novo a cada 3 s enquanto analyzing e para em awaiting_confirmation", async () => {
    let reads = 0;
    const detail = vi.fn(() => {
      reads += 1;
      return detailOf(reads < 3 ? "analyzing" : "awaiting_confirmation");
    });
    const scope = scopeOf(fakeImportsApi({ detail }));
    const { result } = renderHook(() => useImportDetail(scope, ID, { intervalMs: 25 }), {
      wrapper: wrapperOf(newClient()),
    });
    await waitFor(() => expect(result.current.data?.item.status).toBe("awaiting_confirmation"));
    expect(detail).toHaveBeenCalledTimes(3);
    await wait(200);
    expect(detail).toHaveBeenCalledTimes(3);
  });

  it("enquanto grava também consulta de novo, e para ao concluir", async () => {
    let reads = 0;
    const detail = vi.fn(() => {
      reads += 1;
      return detailOf(reads < 2 ? "importing" : "completed");
    });
    const scope = scopeOf(fakeImportsApi({ detail }));
    const { result } = renderHook(() => useImportDetail(scope, ID, { intervalMs: 25 }), {
      wrapper: wrapperOf(newClient()),
    });
    await waitFor(() => expect(result.current.data?.item.status).toBe("completed"));
    await wait(200);
    expect(detail).toHaveBeenCalledTimes(2);
  });

  it("depois de setMapping volta a consultar até sair de analyzing", async () => {
    let status: ImportItem["status"] = "awaiting_confirmation";
    let analyzingReads = 0;
    const detail = vi.fn(() => {
      if (status === "analyzing") {
        analyzingReads += 1;
        if (analyzingReads >= 3) status = "awaiting_confirmation";
        return detailOf(analyzingReads >= 3 ? "awaiting_confirmation" : "analyzing");
      }
      return detailOf(status);
    });
    const setMapping = vi.fn(() => {
      status = "analyzing";
      return Promise.resolve({ item: importFixture({ id: ID, status: "analyzing" }) });
    });
    const scope = scopeOf(fakeImportsApi({ detail, setMapping }));
    const { result } = renderHook(
      () => ({
        detail: useImportDetail(scope, ID, { intervalMs: 25 }),
        mapping: useSetMapping(scope, ID),
      }),
      { wrapper: wrapperOf(newClient()) },
    );
    await waitFor(() =>
      expect(result.current.detail.data?.item.status).toBe("awaiting_confirmation"),
    );
    await wait(100);
    expect(detail).toHaveBeenCalledTimes(1);

    await act(async () => {
      await result.current.mapping.mutateAsync({ mapping: MAPPING, expectedVersion: 1 });
    });
    await waitFor(() => expect(analyzingReads).toBe(3));
    await waitFor(() =>
      expect(result.current.detail.data?.item.status).toBe("awaiting_confirmation"),
    );
    const calls = detail.mock.calls.length;
    // 1 leitura inicial, 1 da invalidação e 2 do polling (a terceira analyzing já voltou pronta).
    expect(calls).toBeGreaterThanOrEqual(4);
    await wait(200);
    expect(detail.mock.calls.length).toBe(calls);
    expect(setMapping).toHaveBeenCalledWith(ID, { mapping: MAPPING, expectedVersion: 1 });
  });
});

describe("lista de lotes", () => {
  it("pagina por cursor e junta as páginas", async () => {
    const list = vi.fn((cursor?: string) =>
      Promise.resolve(
        cursor === undefined
          ? { items: [importFixture({ id: importId(1) })], nextCursor: importId(1) }
          : { items: [importFixture({ id: importId(2) })], nextCursor: null },
      ),
    );
    const scope = scopeOf(fakeImportsApi({ list }));
    const { result } = renderHook(() => useImportList(scope), {
      wrapper: wrapperOf(newClient()),
    });
    await waitFor(() => expect(result.current.data?.pages).toHaveLength(1));
    expect(result.current.hasNextPage).toBe(true);
    await act(async () => {
      await result.current.fetchNextPage();
    });
    await waitFor(() => expect(result.current.data?.pages).toHaveLength(2));
    expect(result.current.hasNextPage).toBe(false);
    expect(list).toHaveBeenNthCalledWith(1, undefined);
    expect(list).toHaveBeenNthCalledWith(2, importId(1));
  });
});

describe("linhas do lote", () => {
  it("useImportRows não busca com enabled false", async () => {
    const rows = vi.fn(() => Promise.resolve({ rows: [], nextCursor: null }));
    const scope = scopeOf(fakeImportsApi({ rows }));
    renderHook(() => useImportRows(scope, ID, undefined, false), {
      wrapper: wrapperOf(newClient()),
    });
    await wait(100);
    expect(rows).not.toHaveBeenCalled();
  });

  it("com enabled true busca por status e segue o cursor numérico", async () => {
    const rows = vi.fn((_id: string, q: { status?: string; cursor?: number }) =>
      Promise.resolve(
        q.cursor === undefined
          ? { rows: [importRowFixture({ position: 0 })], nextCursor: 50 }
          : { rows: [importRowFixture({ position: 50 })], nextCursor: null },
      ),
    );
    const scope = scopeOf(fakeImportsApi({ rows }));
    const { result } = renderHook(() => useImportRows(scope, ID, "error", true), {
      wrapper: wrapperOf(newClient()),
    });
    await waitFor(() => expect(result.current.data?.pages).toHaveLength(1));
    expect(result.current.hasNextPage).toBe(true);
    await act(async () => {
      await result.current.fetchNextPage();
    });
    await waitFor(() => expect(result.current.data?.pages).toHaveLength(2));
    expect(rows).toHaveBeenNthCalledWith(1, ID, { status: "error", cursor: undefined });
    expect(rows).toHaveBeenNthCalledWith(2, ID, { status: "error", cursor: 50 });
    expect(result.current.hasNextPage).toBe(false);
  });
});

describe("mutações do lote", () => {
  it("decidir, confirmar e desfazer invalidam o lote e a lista", async () => {
    const item = importFixture({ id: ID });
    const detail = vi.fn(() => detailOf("awaiting_confirmation"));
    const list = vi.fn(() => Promise.resolve({ items: [item], nextCursor: null }));
    const decide = vi.fn(() => Promise.resolve({ item }));
    const confirm = vi.fn(() => Promise.resolve({ item }));
    const undo = vi.fn(() => Promise.resolve({ item, removed: 3 }));
    const scope = scopeOf(fakeImportsApi({ detail, list, decide, confirm, undo }));
    const { result } = renderHook(
      () => ({
        detail: useImportDetail(scope, ID),
        list: useImportList(scope),
        decide: useDecideRow(scope, ID),
        confirm: useConfirmImport(scope, ID),
        undo: useUndoImport(scope, ID),
      }),
      { wrapper: wrapperOf(newClient()) },
    );
    await waitFor(() => expect(result.current.list.data?.pages).toHaveLength(1));
    await waitFor(() => expect(result.current.detail.data).toBeDefined());

    await act(async () => {
      await result.current.decide.mutateAsync({ position: 2, body: { decision: "skip" } });
    });
    await waitFor(() => expect(detail).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    expect(decide).toHaveBeenCalledWith(ID, 2, { decision: "skip" });

    await act(async () => {
      await result.current.confirm.mutateAsync({ expectedVersion: 4 });
    });
    await waitFor(() => expect(detail).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(list).toHaveBeenCalledTimes(3));
    expect(confirm).toHaveBeenCalledWith(ID, { expectedVersion: 4 });

    await act(async () => {
      await result.current.undo.mutateAsync();
    });
    await waitFor(() => expect(detail).toHaveBeenCalledTimes(4));
    await waitFor(() => expect(list).toHaveBeenCalledTimes(4));
    expect(undo).toHaveBeenCalledWith(ID);
  });
});

describe("dados de lançamentos depois do lote", () => {
  const entriesKey = tenantKey(scopeOf(fakeImportsApi()).ctx, "entries");
  const reportsKey = tenantKey(scopeOf(fakeImportsApi()).ctx, "reports");

  function invalidatedKeys(spy: { mock: { calls: unknown[][] } }) {
    return spy.mock.calls.map((call) => (call[0] as { queryKey: unknown }).queryKey);
  }

  it("desfazer com sucesso invalida também lançamentos e relatórios", async () => {
    const item = importFixture({ id: ID });
    const undo = vi.fn(() => Promise.resolve({ item, removed: 3 }));
    const client = newClient();
    const spy = vi.spyOn(client, "invalidateQueries");
    const scope = scopeOf(fakeImportsApi({ undo }));
    const { result } = renderHook(() => useUndoImport(scope, ID), { wrapper: wrapperOf(client) });
    await act(async () => {
      await result.current.mutateAsync();
    });
    const keys = invalidatedKeys(spy);
    expect(keys).toContainEqual(entriesKey);
    expect(keys).toContainEqual(reportsKey);
  });

  it("desfazer que falha não mexe em lançamentos nem em relatórios", async () => {
    const undo = vi.fn(() => Promise.reject(new ApiError("recusado", 409, { code: "conflict" })));
    const client = newClient();
    const spy = vi.spyOn(client, "invalidateQueries");
    const scope = scopeOf(fakeImportsApi({ undo }));
    const { result } = renderHook(() => useUndoImport(scope, ID), { wrapper: wrapperOf(client) });
    await act(async () => {
      await result.current.mutateAsync().catch(() => {});
    });
    const keys = invalidatedKeys(spy);
    expect(keys).not.toContainEqual(entriesKey);
    expect(keys).not.toContainEqual(reportsKey);
  });

  function renderRefresh(first: ImportItem["status"]) {
    const client = newClient();
    const spy = vi.spyOn(client, "invalidateQueries");
    const scope = scopeOf(fakeImportsApi());
    const view = renderHook(
      ({ status }: { status: ImportItem["status"] | undefined }) =>
        useRefreshEntryDataOnCompleted(
          scope,
          status === undefined ? undefined : importFixture({ id: ID, status }),
        ),
      { wrapper: wrapperOf(client), initialProps: { status: first } },
    );
    return { spy, ...view };
  }

  it("importing seguido de completed invalida lançamentos e relatórios uma vez", () => {
    const { spy, rerender } = renderRefresh("importing");
    expect(spy).not.toHaveBeenCalled();
    rerender({ status: "completed" });
    expect(invalidatedKeys(spy)).toEqual([entriesKey, reportsKey]);
    // Outra leitura do lote concluído não repete.
    rerender({ status: "completed" });
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("lote que já chega concluído não invalida", () => {
    const { spy, rerender } = renderRefresh("completed");
    rerender({ status: "completed" });
    expect(spy).not.toHaveBeenCalled();
  });

  it("desfeito depois de concluído não conta como gravação", () => {
    const { spy, rerender } = renderRefresh("completed");
    rerender({ status: "undone" });
    expect(spy).not.toHaveBeenCalled();
  });

  it("importing que vira failed não invalida", () => {
    const { spy, rerender } = renderRefresh("importing");
    rerender({ status: "failed" });
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("recusa do XML de NF-e", () => {
  const refusal = {
    code: "nfe_duplicate",
    item: importFixture({ kind: "nfe_xml", status: "failed", errorCode: "nfe_duplicate" }),
    registeredAt: "2026-12-01T10:00:00.000Z",
    registeredBy: "Ana",
  };

  it("nfeRefusalOf reconhece a recusa e ignora outros erros", () => {
    expect(nfeRefusalOf(new ApiError("duplicada", 409, refusal))).toEqual(refusal);
    expect(nfeRefusalOf(new ApiError("recusada", 422, { ...refusal, code: "outgoing" }))).toEqual({
      ...refusal,
      code: "outgoing",
    });
    // Status que não é de recusa, mesmo com corpo válido.
    expect(nfeRefusalOf(new ApiError("erro", 500, refusal))).toBeNull();
    expect(nfeRefusalOf(new ApiError("erro", 403, refusal))).toBeNull();
    // Corpo de outro 409 (por exemplo, versão velha) e corpo ausente.
    expect(nfeRefusalOf(new ApiError("versão", 409, { code: "version_mismatch" }))).toBeNull();
    expect(nfeRefusalOf(new ApiError("sem corpo", 422))).toBeNull();
    expect(nfeRefusalOf(new ApiError("código novo", 422, { ...refusal, code: "x" }))).toBeNull();
    // Não é ApiError.
    expect(nfeRefusalOf(new Error("rede"))).toBeNull();
    expect(nfeRefusalOf(refusal)).toBeNull();
    expect(nfeRefusalOf(undefined)).toBeNull();
  });
});
