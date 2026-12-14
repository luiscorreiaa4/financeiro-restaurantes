import {
  type EntryDetail,
  entryDetailSchema,
  type ImportConfirmBody,
  type ImportDecisionBody,
  type ImportDetailResponse,
  type ImportListResponse,
  type ImportMappingBody,
  type ImportResponse,
  type ImportRowsResponse,
  type ImportUndoResponse,
  type ImportUploadQuery,
  type ImportUploadResponse,
  importDetailResponseSchema,
  importListResponseSchema,
  importResponseSchema,
  importRowsResponseSchema,
  importUndoResponseSchema,
  importUploadResponseSchema,
} from "@app/core/contracts";
import { type ApiClient, ApiError } from "@/lib/api/client";

export type ImportsApi = {
  /** Lotes do ator, do mais novo ao mais antigo; `cursor` é o `nextCursor` da página anterior. */
  list(cursor?: string): Promise<ImportListResponse>;
  detail(id: string): Promise<ImportDetailResponse>;
  rows(
    id: string,
    q: { status?: "ok" | "duplicate" | "error"; cursor?: number },
  ): Promise<ImportRowsResponse>;
  /**
   * Envia o arquivo inteiro (corpo bruto). `clientRequestId` (UUID v4) torna o reenvio
   * idempotente: 202 (planilha) ou 201 (XML) na primeira vez, 200 com o mesmo lote depois.
   * O XML recusado volta como `ApiError` 409/422 com o corpo de `importNfeRefusalSchema`.
   */
  upload(q: ImportUploadQuery, file: Blob, clientRequestId: string): Promise<ImportUploadResponse>;
  /** 202: o lote volta a `analyzing`. */
  setMapping(id: string, body: ImportMappingBody): Promise<ImportResponse>;
  decide(id: string, position: number, body: ImportDecisionBody): Promise<ImportResponse>;
  /** 202: o lote passa a `importing`. */
  confirm(id: string, body: ImportConfirmBody): Promise<ImportResponse>;
  undo(id: string): Promise<ImportUndoResponse>;
  /**
   * Dados de um lançamento candidato à conciliação, no recorte do ator (`GET /api/entries/:id`);
   * `null` se não existe mais ou saiu do alcance (404).
   */
  entrySummary(id: string): Promise<EntryDetail | null>;
};

const segment = encodeURIComponent;

function withQuery(path: string, params: URLSearchParams): string {
  const query = params.toString();
  return query === "" ? path : `${path}?${query}`;
}

/**
 * Lançamento por id para mostrar o candidato da conciliação (RF35.Obs5). Mora aqui, e não em
 * `features/entries`, porque as features não importam umas das outras. 404 vira `null`.
 */
export async function fetchEntrySummary(
  client: ApiClient,
  id: string,
): Promise<EntryDetail | null> {
  try {
    return await client.get(`/api/entries/${encodeURIComponent(id)}`, entryDetailSchema);
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) return null;
    throw e;
  }
}

/** Importações (`/api/imports*`). Toda resposta é validada contra o contrato. */
export function importsApi(client: ApiClient): ImportsApi {
  return {
    list: (cursor) =>
      client.get(
        withQuery("/api/imports", new URLSearchParams(cursor === undefined ? {} : { cursor })),
        importListResponseSchema,
      ),
    detail: (id) => client.get(`/api/imports/${segment(id)}`, importDetailResponseSchema),
    rows: (id, q) => {
      const params = new URLSearchParams();
      if (q.status !== undefined) params.set("status", q.status);
      // O cursor 0 é válido: só `undefined` fica de fora.
      if (q.cursor !== undefined) params.set("cursor", String(q.cursor));
      return client.get(
        withQuery(`/api/imports/${segment(id)}/rows`, params),
        importRowsResponseSchema,
      );
    },
    upload: (q, file, clientRequestId) =>
      client.postBinary(
        `/api/imports?${new URLSearchParams({ kind: q.kind, unitId: q.unitId, fileName: q.fileName })}`,
        file,
        { headers: { "X-Client-Request-Id": clientRequestId } },
        importUploadResponseSchema,
      ),
    setMapping: (id, body) =>
      client.patch(`/api/imports/${segment(id)}/mapping`, body, importResponseSchema),
    decide: (id, position, body) =>
      client.patch(`/api/imports/${segment(id)}/rows/${position}`, body, importResponseSchema),
    confirm: (id, body) =>
      client.post(`/api/imports/${segment(id)}/confirm`, body, importResponseSchema),
    undo: (id) => client.post(`/api/imports/${segment(id)}/undo`, {}, importUndoResponseSchema),
    entrySummary: (id) => fetchEntrySummary(client, id),
  };
}
