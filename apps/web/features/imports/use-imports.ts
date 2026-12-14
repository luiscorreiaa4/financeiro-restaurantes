"use client";

import {
  type ImportConfirmBody,
  type ImportDecisionBody,
  type ImportItem,
  type ImportMappingBody,
  type ImportNfeRefusal,
  importNfeRefusalSchema,
} from "@app/core/contracts";
import {
  type QueryClient,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useMemo, useRef } from "react";
import { browserApi } from "@/lib/api/browser-client";
import { ApiError } from "@/lib/api/client";
import { contextHeaderOf, type FullMe } from "@/lib/api/me-contract";
import { tenantKey } from "@/lib/query/keys";
import { type ImportsApi, importsApi } from "./imports-api";

type TenantCtx = { tenantId: string; unitId: string };

/** Empresa e unidade ativas (para a chave de query) e o cliente da API de importações. */
export type ImportsScope = { ctx: TenantCtx; api: ImportsApi };

/** Intervalo da consulta enquanto o lote está sendo analisado ou gravado. */
export const IMPORTS_POLL_MS = 3000;

/** O worker ainda trabalha no lote: a tela repete a consulta até ele sair destas situações. */
export function isImportBusy(item: ImportItem): boolean {
  return item.status === "analyzing" || item.status === "importing";
}

/** Monta o escopo a partir da sessão, como `useExportsScope`. */
export function useImportsScope(me: FullMe): ImportsScope {
  const api = useMemo(() => importsApi(browserApi(() => contextHeaderOf(me))), [me]);
  const { tenantId, unitId } = me.context;
  return useMemo(() => ({ ctx: { tenantId, unitId }, api }), [tenantId, unitId, api]);
}

const listKey = (scope: ImportsScope) => tenantKey(scope.ctx, "imports");
const detailKey = (scope: ImportsScope, id: string) => tenantKey(scope.ctx, "imports", id);

/** Lotes do ator, paginados por cursor (o "Carregar mais" da lista). */
export function useImportList(scope: ImportsScope) {
  return useInfiniteQuery({
    queryKey: listKey(scope),
    queryFn: ({ pageParam }) => scope.api.list(pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
}

/**
 * Detalhe do lote. Repete a consulta a cada 3 s só enquanto ele está `analyzing` ou `importing`;
 * ao parar em `awaiting_confirmation`, `completed` ou `failed` não há mais consulta repetida.
 */
export function useImportDetail(
  scope: ImportsScope,
  id: string,
  /** Só os testes trocam o intervalo de 3 s. */
  options: { intervalMs?: number } = {},
) {
  return useQuery({
    queryKey: detailKey(scope, id),
    queryFn: () => scope.api.detail(id),
    // O dado muda por fora (o worker), então não vale o staleTime de 60 s padrão.
    staleTime: 0,
    refetchInterval: (query) => {
      const item = query.state.data?.item;
      return item !== undefined && isImportBusy(item)
        ? (options.intervalMs ?? IMPORTS_POLL_MS)
        : false;
    },
  });
}

/** Linhas paginadas por posição. Com `enabled` falso (quem não vê as linhas) nunca chama a API. */
export function useImportRows(
  scope: ImportsScope,
  id: string,
  status: "ok" | "duplicate" | "error" | undefined,
  enabled: boolean,
) {
  return useInfiniteQuery({
    queryKey: tenantKey(scope.ctx, "imports", id, "rows", status),
    queryFn: ({ pageParam }) => scope.api.rows(id, { status, cursor: pageParam }),
    initialPageParam: undefined as number | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled,
    staleTime: 0,
  });
}

/** Depois de qualquer escrita o lote (e as linhas dele) e a lista são lidos de novo. */
function useInvalidateImport(scope: ImportsScope, id: string) {
  const queryClient = useQueryClient();
  return () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: detailKey(scope, id) }),
      queryClient.invalidateQueries({ queryKey: listKey(scope), exact: true }),
    ]);
}

/** Aplica o mapeamento: a API responde 202 e o lote volta a `analyzing` (o polling recomeça). */
export function useSetMapping(scope: ImportsScope, id: string) {
  const invalidate = useInvalidateImport(scope, id);
  return useMutation({
    mutationFn: (body: ImportMappingBody) => scope.api.setMapping(id, body),
    onSuccess: invalidate,
  });
}

export function useDecideRow(scope: ImportsScope, id: string) {
  const invalidate = useInvalidateImport(scope, id);
  return useMutation({
    mutationFn: (args: { position: number; body: ImportDecisionBody }) =>
      scope.api.decide(id, args.position, args.body),
    onSuccess: invalidate,
  });
}

export function useConfirmImport(scope: ImportsScope, id: string) {
  const invalidate = useInvalidateImport(scope, id);
  return useMutation({
    mutationFn: (body: ImportConfirmBody) => scope.api.confirm(id, body),
    onSuccess: invalidate,
  });
}

/** Lançamentos e relatórios (totais do painel) leem os lançamentos que o lote criou ou removeu. */
function invalidateEntryData(queryClient: QueryClient, ctx: TenantCtx) {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: tenantKey(ctx, "entries") }),
    queryClient.invalidateQueries({ queryKey: tenantKey(ctx, "reports") }),
  ]);
}

/**
 * Desfaz o lote. Dando certo, os lançamentos saem da lista e dos totais: além do lote e da lista de
 * importações, a lista de lançamentos e os relatórios são lidos de novo. Dando errado (a situação
 * pode ter mudado), só o lote e a lista de importações são lidos de novo.
 */
export function useUndoImport(scope: ImportsScope, id: string) {
  const queryClient = useQueryClient();
  const invalidate = useInvalidateImport(scope, id);
  return useMutation({
    mutationFn: () => scope.api.undo(id),
    onSuccess: () => Promise.all([invalidate(), invalidateEntryData(queryClient, scope.ctx)]),
    onError: invalidate,
  });
}

/**
 * Quando o lote que a tela vigiava gravando (`importing`) passa a `completed`, os lançamentos
 * novos entram na lista e nos totais: invalida `entries` e `reports` uma vez. Lote que já chega
 * concluído, ou que fica `failed`, não mexe neles.
 */
export function useRefreshEntryDataOnCompleted(
  scope: ImportsScope,
  item: ImportItem | undefined,
): void {
  const queryClient = useQueryClient();
  const sawImporting = useRef(false);
  const status = item?.status;
  const { ctx } = scope;
  useEffect(() => {
    if (status === "importing") {
      sawImporting.current = true;
    } else if (status === "completed" && sawImporting.current) {
      sawImporting.current = false;
      void invalidateEntryData(queryClient, ctx);
    }
  }, [status, queryClient, ctx]);
}

/**
 * A recusa do XML de NF-e: `ApiError` 409 (`nfe_duplicate`) ou 422 com o corpo de
 * `importNfeRefusalSchema`. Qualquer outro erro (rede, 403, 409 de contexto) devolve `null`.
 */
export function nfeRefusalOf(e: unknown): ImportNfeRefusal | null {
  if (!(e instanceof ApiError) || (e.status !== 409 && e.status !== 422)) return null;
  const parsed = importNfeRefusalSchema.safeParse(e.body);
  return parsed.success ? parsed.data : null;
}
