"use client";

import type { BillingCycle, PaidPlan } from "@app/core";
import type {
  CancellationReason,
  FullExportCreateResponse,
  QuoteResponse,
  SubscriptionCommand,
  SubscriptionResult,
} from "@app/core/contracts";
import { type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { handleBrowserApiError, windowNav } from "@/lib/api/browser-client";
import { type ApiError, createApiClient } from "@/lib/api/client";
import { contextHeaderOf, type FullMe } from "@/lib/api/me-contract";
import { tenantKey } from "@/lib/query/keys";
import {
  type FullExportApi,
  fullExportApi,
  isAbortError,
  type MappedSubscriptionError,
  mapSubscriptionError,
  ownedPaths,
  SESSION_PATHS,
  type SubscriptionApi,
  type SubscriptionClient,
  shouldPreserveClientRequestId,
  subscriptionApi,
} from "./subscription-api";

export type SubscriptionTenantCtx = {
  tenantId: string;
  unitId: string;
};

/**
 * De quem é a assinatura na tela: a empresa ativa da sessão ou um vínculo sem unidade. A tela e os
 * hooks só conhecem o escopo; nunca a sessão, a família de rotas ou o cache que ele usa.
 */
export type SubscriptionScope = {
  /** Identidade do escopo. Mudou, tudo o que era do anterior é descartado. */
  id: string;
  api: SubscriptionApi;
  exports: FullExportApi;
  /**
   * Tentativa do pacote (RF26.R3): a chave e o pedido em curso, só em memória. Moram no escopo, e
   * não no botão, para sobreviver à tela de erro da assinatura: perdê-los criaria um segundo pacote.
   */
  readonly exportAttempt: {
    key: string | null;
    running: Promise<FullExportCreateResponse> | null;
  };
  /** Sinal das chamadas de agora. Guarde o valor antes de esperar uma resposta e confira depois. */
  readonly signal: AbortSignal;
  queryKey(...parts: readonly unknown[]): readonly unknown[];
  /** Depois de um comando confirmado: relê o que mudou, só dentro deste escopo. */
  syncAfterCommand(queryClient: QueryClient): Promise<unknown>;
};

export type QuoteSelection = {
  plan: PaidPlan;
  billingCycle: BillingCycle;
  contractedUnits: number;
};

export type ActiveQuote = {
  selection: QuoteSelection;
  response: QuoteResponse;
};

export type SubscriptionCommandPayload =
  | { action: "changePlan"; expectedVersion: number; quoteId: string }
  | { action: "cancel"; expectedVersion: number; reason: CancellationReason; reasonText?: string }
  | { action: "reverse"; expectedVersion: number; cancellationId: string }
  | { action: "regularize"; expectedVersion: number; invoiceId: string };

export type CommandRunOutcome =
  | { ok: true; result: SubscriptionResult }
  | { ok: false; error: MappedSubscriptionError }
  | null;

/**
 * O pacote fica fora da releitura da assinatura: depois de uma reversão a entrega automática
 * responde 404, que no vínculo sem unidade fecharia tudo. A visão nova decide se ele fica na tela.
 */
const isNotPackage = ({ queryKey }: { queryKey: readonly unknown[] }) =>
  !queryKey.includes("package");

/** Mudança de plano, cancelamento e afins mexem no acesso: relê a empresa inteira, e só ela. */
function syncTenant(queryClient: QueryClient, ctx: SubscriptionTenantCtx): Promise<unknown> {
  // Remove assinaturas em cache de outras unidades da mesma empresa para impedir capacidades obsoletas.
  queryClient.removeQueries({
    predicate: ({ queryKey }) =>
      queryKey[0] === "t" &&
      queryKey[1] === ctx.tenantId &&
      queryKey[2] !== ctx.unitId &&
      queryKey[3] === "subscription",
  });
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: tenantKey(ctx, "subscription") }),
    queryClient.invalidateQueries({
      predicate: ({ queryKey }) =>
        queryKey[0] === "t" && queryKey[1] === ctx.tenantId && queryKey[3] !== "subscription",
    }),
  ]);
}

/**
 * Duração das chamadas de um escopo. `end()` aborta as de agora e abre uma vida nova: com o Cache
 * Components o Next só esconde a página ao navegar (`<Activity>`), e na volta os efeitos rodam de
 * novo com o mesmo escopo, que precisa continuar servindo.
 */
function createLifetime() {
  let controller = new AbortController();
  return {
    get signal() {
      return controller.signal;
    },
    end() {
      const ended = controller;
      controller = new AbortController();
      ended.abort();
    },
  };
}

function createAbortableFetch(scopeSignal: AbortSignal): typeof fetch {
  return (input, init) => {
    if (scopeSignal.aborted) {
      return Promise.reject(
        new DOMException("Solicitação abortada pela troca de contexto.", "AbortError"),
      );
    }
    const existing = init?.signal;
    if (!existing) {
      return fetch(input, { ...init, signal: scopeSignal });
    }
    if (typeof AbortSignal !== "undefined" && "any" in AbortSignal) {
      return fetch(input, { ...init, signal: AbortSignal.any([scopeSignal, existing]) });
    }
    const combined = new AbortController();
    const abort = () => combined.abort();
    scopeSignal.addEventListener("abort", abort, { once: true });
    existing.addEventListener("abort", abort, { once: true });
    return fetch(input, { ...init, signal: combined.signal }).finally(() => {
      scopeSignal.removeEventListener("abort", abort);
      existing.removeEventListener("abort", abort);
    });
  };
}

/**
 * Cliente que prende cada chamada à vida do escopo em que ela nasceu. Erro de chamada que já não
 * vale, inclusive o que chega durante a leitura do corpo, não passa ao `onError`.
 */
function createScopedClient(
  lifetime: { readonly signal: AbortSignal },
  contextHeader: () => string | null,
  onError: (error: ApiError) => void,
): SubscriptionClient {
  const bound = () => {
    const { signal } = lifetime;
    return createApiClient({
      baseUrl: "",
      contextHeader,
      fetch: createAbortableFetch(signal),
      onError: (error) => {
        if (!signal.aborted && !isAbortError(error)) onError(error);
      },
    });
  };
  return {
    get: (path, schema) => bound().get(path, schema),
    post: (path, body, schema) => bound().post(path, body, schema),
    patch: (path, body, schema) => bound().patch(path, body, schema),
  };
}

/**
 * Monta o escopo da assinatura vinculado ao tenant e unidade ativos.
 * Ao trocar de empresa/unidade ou desmontar, aborta chamadas HTTP pendentes do contexto anterior.
 */
export function useSubscriptionScope(me: FullMe, customApi?: SubscriptionApi): SubscriptionScope {
  const { tenantId, unitId } = me.context;
  const header = contextHeaderOf(me);

  const { lifetime, scope } = useMemo(() => {
    const lifetime = createLifetime();
    const ctx: SubscriptionTenantCtx = { tenantId, unitId };
    const client = createScopedClient(
      lifetime,
      () => header,
      (error) => handleBrowserApiError(error, "mutation", windowNav()),
    );
    const scope: SubscriptionScope = {
      id: `${tenantId}.${unitId}`,
      api: customApi ?? subscriptionApi(client),
      exports: fullExportApi(client, SESSION_PATHS),
      exportAttempt: { key: null, running: null },
      get signal() {
        return lifetime.signal;
      },
      queryKey: (...parts) => tenantKey(ctx, "subscription", ...parts),
      syncAfterCommand: (queryClient) => syncTenant(queryClient, ctx),
    };
    return { lifetime, scope };
  }, [tenantId, unitId, header, customApi]);

  useEffect(() => () => lifetime.end(), [lifetime]);

  return scope;
}

/**
 * Escopo do dono sem unidade ativa (RNF02.R8, DD-55), sob `/api/restricted/owned/:membershipId`.
 * Não há contexto: nada de `X-Context`, `fr_ctx` ou `tenantKey`. As consultas precisam de um
 * `QueryClient` próprio do vínculo escolhido, nunca o da página. Um 404 em qualquer operação quer
 * dizer que o vínculo não serve mais: as chamadas param e `onNotFound` decide o que vem depois.
 */
export function useOwnedSubscriptionScope(
  membershipId: string,
  onNotFound: () => void,
): SubscriptionScope {
  const onNotFoundRef = useRef(onNotFound);
  onNotFoundRef.current = onNotFound;

  const { lifetime, scope } = useMemo(() => {
    const lifetime = createLifetime();
    const client = createScopedClient(
      lifetime,
      () => null,
      (error) => {
        if (error.status !== 404) {
          handleBrowserApiError(error, "mutation", windowNav());
          return;
        }
        lifetime.end();
        onNotFoundRef.current();
      },
    );
    const paths = ownedPaths(membershipId);
    const scope: SubscriptionScope = {
      id: membershipId,
      api: subscriptionApi(client, paths),
      exports: fullExportApi(client, paths),
      exportAttempt: { key: null, running: null },
      get signal() {
        return lifetime.signal;
      },
      queryKey: (...parts) => ["owned", membershipId, ...parts],
      syncAfterCommand: (queryClient) => queryClient.invalidateQueries({ predicate: isNotPackage }),
    };
    return { lifetime, scope };
  }, [membershipId]);

  useEffect(() => () => lifetime.end(), [lifetime]);

  return scope;
}

/** Consulta da visão de assinatura, isolada pela chave do escopo. */
export function useSubscription(
  scope: SubscriptionScope,
  options?: { enabled?: boolean; refetchOnWindowFocus?: boolean },
) {
  return useQuery({
    queryKey: scope.queryKey("view"),
    enabled: options?.enabled ?? true,
    refetchOnWindowFocus: options?.refetchOnWindowFocus ?? true,
    staleTime: 0,
    queryFn: async () => {
      const { signal } = scope;
      const view = await scope.api.getView();
      if (signal.aborted) {
        throw new DOMException("Contexto alterado", "AbortError");
      }
      return view;
    },
  });
}

/** Consulta das faturas da empresa; jamais habilitada em modo `limited`. */
export function useSubscriptionInvoices(
  scope: SubscriptionScope,
  options: { enabled: boolean; cursor?: string; refetchOnWindowFocus?: boolean },
) {
  return useQuery({
    queryKey: options.cursor
      ? scope.queryKey("invoices", options.cursor)
      : scope.queryKey("invoices"),
    enabled: options.enabled,
    refetchOnWindowFocus: options.refetchOnWindowFocus ?? true,
    staleTime: 0,
    queryFn: async () => {
      const { signal } = scope;
      const page = await scope.api.listInvoices(
        options.cursor ? { cursor: options.cursor } : undefined,
      );
      if (signal.aborted) {
        throw new DOMException("Contexto alterado", "AbortError");
      }
      return page;
    },
  });
}

/**
 * Gerencia cotação (`POST .../subscription/quote`) descartando respostas atrasadas de
 * seleções antigas ou de outra empresa.
 */
export function useSubscriptionQuote(scope: SubscriptionScope) {
  const queryClient = useQueryClient();
  const ctxKey = scope.id;
  const ctxKeyRef = useRef(ctxKey);
  ctxKeyRef.current = ctxKey;

  const generationRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  const [pending, setPending] = useState(false);
  const [pendingPlan, setPendingPlan] = useState<PaidPlan | null>(null);
  const [quote, setQuote] = useState<ActiveQuote | null>(null);
  const [error, setError] = useState<MappedSubscriptionError | null>(null);

  // Troca de empresa/unidade: cancela e limpa imediatamente qualquer cotação da empresa anterior.
  const previousCtxRef = useRef(ctxKey);
  useEffect(() => {
    if (previousCtxRef.current === ctxKey) return;
    previousCtxRef.current = ctxKey;
    generationRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    setPending(false);
    setPendingPlan(null);
    setQuote(null);
    setError(null);
  }, [ctxKey]);

  useEffect(() => {
    return () => {
      generationRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
      // Página só escondida pelo Next (`<Activity>`): na volta a cotação interrompida não prende os botões.
      setPending(false);
      setPendingPlan(null);
    };
  }, []);

  const clearQuote = useCallback(() => {
    generationRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    setPending(false);
    setPendingPlan(null);
    setQuote(null);
    setError(null);
  }, []);

  const requestQuote = useCallback(
    async (selection: QuoteSelection, expectedVersion: number): Promise<ActiveQuote | null> => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;

      generationRef.current += 1;
      const capturedGen = generationRef.current;
      const capturedCtx = ctxKeyRef.current;
      const { signal } = scope;

      setPending(true);
      setPendingPlan(selection.plan);
      setError(null);

      try {
        const response = await scope.api.quote({
          plan: selection.plan,
          billingCycle: selection.billingCycle,
          contractedUnits: selection.contractedUnits,
          expectedVersion,
        });
        if (
          ctxKeyRef.current !== capturedCtx ||
          generationRef.current !== capturedGen ||
          controller.signal.aborted ||
          signal.aborted
        ) {
          return null;
        }
        const active: ActiveQuote = { selection, response };
        setQuote(active);
        return active;
      } catch (e) {
        if (
          ctxKeyRef.current !== capturedCtx ||
          generationRef.current !== capturedGen ||
          controller.signal.aborted ||
          signal.aborted ||
          isAbortError(e)
        ) {
          return null;
        }
        const mapped = mapSubscriptionError(e);
        setQuote(null);
        setError(mapped);
        if (mapped.isStale) {
          void queryClient.invalidateQueries({
            queryKey: scope.queryKey(),
            predicate: isNotPackage,
          });
        }
        return null;
      } finally {
        if (ctxKeyRef.current === capturedCtx && generationRef.current === capturedGen) {
          setPending(false);
          setPendingPlan(null);
        }
      }
    },
    [scope, queryClient],
  );

  return { quote, pending, pendingPlan, error, requestQuote, clearQuote };
}

/**
 * Executa mutações (`PATCH .../subscription`) com:
 * - trava síncrona `useRef` contra duplo clique;
 * - chave UUID v4 (`clientRequestId`) por tentativa exata, preservada em rede/5xx/`already_submitted`;
 * - descarte de retorno em trânsito após troca de empresa;
 * - invalidação de consultas do tenant e atualização da casca após confirmação.
 */
export function useSubscriptionCommand(scope: SubscriptionScope, onRefreshShell?: () => void) {
  const queryClient = useQueryClient();
  const ctxKey = scope.id;
  const ctxKeyRef = useRef(ctxKey);
  ctxKeyRef.current = ctxKey;

  const sendingCtxRef = useRef<string | null>(null);
  const attemptRef = useRef<{ ctxKey: string; signature: string; key: string } | null>(null);

  const [pending, setPending] = useState(false);
  const [error, setError] = useState<MappedSubscriptionError | null>(null);
  const [lastResult, setLastResult] = useState<SubscriptionResult | null>(null);

  // Troca de empresa/unidade descarta qualquer chave de tentativa, erro ou feedback da empresa anterior.
  useEffect(() => {
    attemptRef.current = null;
    if (sendingCtxRef.current !== ctxKey) {
      setPending(false);
    }
    setError(null);
    setLastResult(null);
  }, [ctxKey]);

  const clearStatus = useCallback(() => {
    setError(null);
    setLastResult(null);
  }, []);

  const execute = useCallback(
    async (payload: SubscriptionCommandPayload): Promise<CommandRunOutcome> => {
      const capturedCtx = ctxKeyRef.current;
      const { signal } = scope;

      // Trava síncrona contra duplo clique antes do re-render que desabilita o botão.
      if (sendingCtxRef.current === capturedCtx) {
        return null;
      }
      sendingCtxRef.current = capturedCtx;
      setPending(true);
      setError(null);

      const signature = JSON.stringify(payload);
      if (
        attemptRef.current === null ||
        attemptRef.current.ctxKey !== capturedCtx ||
        attemptRef.current.signature !== signature
      ) {
        attemptRef.current = {
          ctxKey: capturedCtx,
          signature,
          key: crypto.randomUUID(),
        };
      }

      const command: SubscriptionCommand = {
        ...payload,
        clientRequestId: attemptRef.current.key,
      };

      try {
        const result = await scope.api.sendCommand(command);

        if (attemptRef.current?.ctxKey === capturedCtx) {
          attemptRef.current = null;
        }

        // Atualiza o cache do escopo capturado (nunca contamina o de outra empresa).
        queryClient.setQueryData(scope.queryKey("view"), result.subscription);
        await scope.syncAfterCommand(queryClient);

        // Se a empresa mudou enquanto a requisição estava em trânsito, descarta atualização visual.
        if (ctxKeyRef.current !== capturedCtx || signal.aborted) {
          return null;
        }

        setLastResult(result);
        onRefreshShell?.();
        return { ok: true, result };
      } catch (e) {
        if (ctxKeyRef.current !== capturedCtx || signal.aborted || isAbortError(e)) {
          return null;
        }

        if (!shouldPreserveClientRequestId(e) && attemptRef.current?.ctxKey === capturedCtx) {
          attemptRef.current = null;
        }

        const mapped = mapSubscriptionError(e);
        setError(mapped);

        if (mapped.isStale || mapped.isQuoteExpired) {
          void queryClient.invalidateQueries({
            queryKey: scope.queryKey(),
            predicate: isNotPackage,
          });
        }

        return { ok: false, error: mapped };
      } finally {
        if (sendingCtxRef.current === capturedCtx) {
          sendingCtxRef.current = null;
        }
        if (ctxKeyRef.current === capturedCtx) {
          setPending(false);
        }
      }
    },
    [scope, queryClient, onRefreshShell],
  );

  return { pending, error, lastResult, execute, clearStatus };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Ids que a URL guarda para retomar depois de recarregar, porque a API não lista pacotes.
 * [PROVISÓRIO – F9 D3] Só ids: nunca a chave de tentativa, o token ou o link.
 */
export type UrlIdName = "pacote" | "vinculo";

/** `null` se não há ou se não é um UUID. Leia no navegador, depois de montar. */
export function readUrlId(name: UrlIdName): string | null {
  const value = new URLSearchParams(window.location.search).get(name);
  return value !== null && UUID_RE.test(value) ? value : null;
}

/** Grava (`null` tira) sem criar entrada no histórico nem mexer nos outros parâmetros. */
export function writeUrlIds(ids: Partial<Record<UrlIdName, string | null>>): void {
  const params = new URLSearchParams(window.location.search);
  for (const [name, id] of Object.entries(ids)) {
    if (id === null) params.delete(name);
    else params.set(name, id);
  }
  const search = params.size > 0 ? `?${params}` : "";
  if (search === window.location.search) return;
  window.history.replaceState(null, "", window.location.pathname + search + window.location.hash);
}

/** Cliente da lista de vínculos: sem contexto, abortado junto com quem a pediu. */
export function createOwnedListClient(signal: AbortSignal): SubscriptionClient {
  return createScopedClient(
    { signal },
    () => null,
    (error) => handleBrowserApiError(error, "mutation", windowNav()),
  );
}
