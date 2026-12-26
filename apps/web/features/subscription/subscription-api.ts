import {
  EXPORT_MAX_PENDING,
  type FullExportCreateResponse,
  type FullExportLinkResponse,
  type FullExportPackage,
  fullExportCreateResponseSchema,
  fullExportLinkResponseSchema,
  fullExportPackageSchema,
  fullExportRequestSchema,
  type InvoicePage,
  invoicePageSchema,
  type OwnedSubscriptionList,
  ownedSubscriptionListSchema,
  type QuoteRequest,
  type QuoteResponse,
  quoteRequestSchema,
  quoteResponseSchema,
  type SubscriptionCommand,
  type SubscriptionResult,
  type SubscriptionSimpleErrorCode,
  type SubscriptionView,
  subscriptionCommandSchema,
  subscriptionErrorSchema,
  subscriptionResultSchema,
  subscriptionViewSchema,
} from "@app/core/contracts";
import { CONTEXT_CHANGED_MESSAGE } from "@/lib/api/browser-client";
import { type ApiClient, ApiError } from "@/lib/api/client";

/** O que os clientes desta feature usam do cliente HTTP. */
export type SubscriptionClient = Pick<ApiClient, "get" | "post" | "patch">;

export type SubscriptionApi = {
  getView(): Promise<SubscriptionView>;
  listInvoices(options?: { cursor?: string; limit?: number }): Promise<InvoicePage>;
  quote(body: QuoteRequest): Promise<QuoteResponse>;
  sendCommand(body: SubscriptionCommand): Promise<SubscriptionResult>;
};

/** Pacote integral do dono (RF37.Obs4, RF29.Obs3). O link vale por pouco tempo e nunca é guardado. */
export type FullExportApi = {
  create(clientRequestId: string): Promise<FullExportCreateResponse>;
  get(id: string): Promise<FullExportPackage>;
  link(id: string, partId: string): Promise<FullExportLinkResponse>;
};

/** Raízes de uma das duas famílias de rotas (Spec §7): sessão completa ou vínculo sem unidade. */
export type SubscriptionPaths = { subscription: string; exports: string };

export const SESSION_PATHS: SubscriptionPaths = {
  subscription: "/api/subscription",
  exports: "/api/subscription/exports",
};

const OWNED_PATH = "/api/restricted/owned";

export function ownedPaths(membershipId: string): SubscriptionPaths {
  const base = `${OWNED_PATH}/${encodeURIComponent(membershipId)}`;
  return { subscription: `${base}/subscription`, exports: `${base}/exports` };
}

export type MappedSubscriptionError = {
  code: string;
  message: string;
  excessUnits?: number;
  excessUsers?: number;
  isContextChanged?: boolean;
  isQuoteExpired?: boolean;
  isStale?: boolean;
  preserveRequestKey?: boolean;
};

const SIMPLE_ERROR_MESSAGES: Record<SubscriptionSimpleErrorCode, string> = {
  invalid_request:
    "Não foi possível validar os dados enviados. Revise as opções e tente novamente.",
  forbidden: "Você não tem permissão para realizar esta operação.",
  origin_forbidden: "Origem da solicitação não autorizada. Recarregue a página e tente novamente.",
  context_invalid: "O contexto da empresa está inválido. Recarregue a página para continuar.",
  account_read_only: "Esta operação não está disponível com a conta em modo somente leitura.",
  account_canceled: "Esta operação não está disponível enquanto a conta estiver cancelada.",
  account_closed: "Esta conta foi encerrada e não aceita alterações.",
  not_found: "O item solicitado não foi encontrado. Atualize a página e tente novamente.",
  context_changed: CONTEXT_CHANGED_MESSAGE,
  subscription_stale:
    "Os dados da assinatura foram atualizados por outra ação. Atualize e revise antes de tentar novamente.",
  quote_expired:
    "Esta cotação expirou ou ficou desatualizada. Solicite uma nova cotação para continuar.",
  already_submitted: "Esta solicitação já foi enviada. Tente novamente para confirmar o resultado.",
  command_pending:
    "Já existe uma alteração em andamento para esta assinatura. Aguarde a conclusão.",
  link_expired: "Este link expirou. Solicite um novo link para continuar.",
  invalid_selection: "A seleção escolhida não é válida para esta assinatura.",
  founder_ineligible: "Esta conta não é elegível para o plano Fundador.",
  catalog_incomplete:
    "As opções de plano não estão disponíveis no momento. Tente novamente mais tarde.",
  rate_limited: "Muitas solicitações em pouco tempo. Aguarde alguns instantes e tente novamente.",
  service_unavailable:
    "Serviço de assinatura temporariamente indisponível. Tente novamente em instantes.",
};

const NETWORK_MESSAGE =
  "Não foi possível conectar ao servidor. Verifique sua conexão e tente novamente.";
const UNAUTHORIZED_MESSAGE = "Sua sessão expirou. Faça login novamente para continuar.";
const SERVER_ERROR_MESSAGE = "Ocorreu uma instabilidade no servidor. Tente novamente em instantes.";
const FALLBACK_MESSAGE = "Não foi possível concluir a operação. Tente novamente.";

function formatPlanLimitsExceededMessage(excessUnits: number, excessUsers: number): string {
  const parts: string[] = [];
  if (excessUnits > 0) {
    parts.push(`${excessUnits} ${excessUnits === 1 ? "unidade" : "unidades"}`);
  }
  if (excessUsers > 0) {
    parts.push(`${excessUsers} ${excessUsers === 1 ? "usuário" : "usuários"}`);
  }
  return `O plano selecionado excede o uso atual em ${parts.join(" e ")}. Desative o excedente antes de mudar de plano.`;
}

function invoicesPath(root: string, options?: { cursor?: string; limit?: number }): string {
  if (!options?.cursor && options?.limit === undefined) {
    return `${root}/invoices`;
  }
  const params = new URLSearchParams();
  if (options.cursor) params.set("cursor", options.cursor);
  if (options.limit !== undefined) params.set("limit", String(options.limit));
  return `${root}/invoices?${params.toString()}`;
}

/**
 * Cliente HTTP da assinatura, na sessão completa ou no vínculo sem unidade (`paths`). Valida toda entrada e toda resposta
 * exclusivamente pelos schemas `.strict()` de `@app/core/contracts` (C1).
 */
export function subscriptionApi(
  client: SubscriptionClient,
  paths: SubscriptionPaths = SESSION_PATHS,
): SubscriptionApi {
  const root = paths.subscription;
  return {
    getView: () => client.get(root, subscriptionViewSchema),
    listInvoices: (options) => client.get(invoicesPath(root, options), invoicePageSchema),
    quote: (body) =>
      client.post(`${root}/quote`, quoteRequestSchema.parse(body), quoteResponseSchema),
    sendCommand: (body) =>
      client.patch(root, subscriptionCommandSchema.parse(body), subscriptionResultSchema),
  };
}

/** Cliente do pacote integral, na mesma família de rotas da assinatura. */
export function fullExportApi(client: SubscriptionClient, paths: SubscriptionPaths): FullExportApi {
  const pathOf = (id: string) => `${paths.exports}/${encodeURIComponent(id)}`;
  return {
    create: (clientRequestId) =>
      client.post(
        paths.exports,
        fullExportRequestSchema.parse({ clientRequestId }),
        fullExportCreateResponseSchema,
      ),
    get: (id) => client.get(pathOf(id), fullExportPackageSchema),
    link: (id, partId) =>
      client.post(
        `${pathOf(id)}/parts/${encodeURIComponent(partId)}/link`,
        {},
        fullExportLinkResponseSchema,
      ),
  };
}

/** Empresas da pessoa em que ela é dona e que estão sem unidade ativa (RNF02.R8, DD-55). */
export function listOwnedSubscriptions(client: SubscriptionClient): Promise<OwnedSubscriptionList> {
  return client.get(OWNED_PATH, ownedSubscriptionListSchema);
}

/** Identifica erro de cancelamento local (`AbortController`) para descarte silencioso. */
export function isAbortError(error: unknown): boolean {
  if (error instanceof DOMException && error.name === "AbortError") return true;
  if (error instanceof Error && error.name === "AbortError") return true;
  if (error instanceof ApiError && error.status === 0 && error.body instanceof Error) {
    return error.body.name === "AbortError";
  }
  return false;
}

/**
 * Política de idempotência da chave UUID v4 (`clientRequestId`): reutiliza a mesma chave apenas
 * em falha de rede (status 0), erro 5xx ou `409 already_submitted`.
 */
export function shouldPreserveClientRequestId(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false;
  if (error.status === 0 || error.status >= 500) return true;
  if (error.status === 409) {
    const parsed = subscriptionErrorSchema.safeParse(error.body);
    return parsed.success && parsed.data.code === "already_submitted";
  }
  return false;
}

/**
 * Converte erros da API de assinatura em textos fixos em pt-BR, sem expor mensagem bruta
 * nem identificadores internos ou nomes de unidades/usuários.
 */
export function mapSubscriptionError(error: unknown): MappedSubscriptionError {
  if (!(error instanceof ApiError)) {
    return { code: "unknown", message: FALLBACK_MESSAGE, preserveRequestKey: false };
  }

  if (error.status === 0) {
    return { code: "network", message: NETWORK_MESSAGE, preserveRequestKey: true };
  }

  if (error.status === 401) {
    return { code: "unauthorized", message: UNAUTHORIZED_MESSAGE, preserveRequestKey: false };
  }

  const parsed = subscriptionErrorSchema.safeParse(error.body);
  if (parsed.success) {
    const data = parsed.data;
    if (data.code === "plan_limits_exceeded") {
      return {
        code: data.code,
        message: formatPlanLimitsExceededMessage(data.excessUnits, data.excessUsers),
        excessUnits: data.excessUnits,
        excessUsers: data.excessUsers,
        preserveRequestKey: false,
      };
    }

    return {
      code: data.code,
      message: SIMPLE_ERROR_MESSAGES[data.code],
      isContextChanged: data.code === "context_changed",
      isQuoteExpired: data.code === "quote_expired",
      isStale: data.code === "subscription_stale",
      preserveRequestKey: error.status >= 500 || data.code === "already_submitted",
    };
  }

  if (error.status === 403) {
    return {
      code: "forbidden",
      message: SIMPLE_ERROR_MESSAGES.forbidden,
      preserveRequestKey: false,
    };
  }
  if (error.status === 404) {
    return {
      code: "not_found",
      message: SIMPLE_ERROR_MESSAGES.not_found,
      preserveRequestKey: false,
    };
  }
  if (error.status === 409) {
    return {
      code: "conflict",
      message: "Conflito ao atualizar a assinatura. Atualize a página e tente novamente.",
      preserveRequestKey: false,
    };
  }
  if (error.status === 422) {
    return {
      code: "invalid_selection",
      message: SIMPLE_ERROR_MESSAGES.invalid_selection,
      preserveRequestKey: false,
    };
  }
  if (error.status === 429) {
    return {
      code: "rate_limited",
      message: SIMPLE_ERROR_MESSAGES.rate_limited,
      preserveRequestKey: false,
    };
  }
  if (error.status === 503) {
    return {
      code: "service_unavailable",
      message: SIMPLE_ERROR_MESSAGES.service_unavailable,
      preserveRequestKey: true,
    };
  }
  if (error.status >= 500) {
    return { code: "server_error", message: SERVER_ERROR_MESSAGE, preserveRequestKey: true };
  }

  return { code: "unknown", message: FALLBACK_MESSAGE, preserveRequestKey: false };
}

const FULL_EXPORT_MESSAGES: Partial<Record<string, string>> = {
  forbidden: "Só o dono da empresa pode pedir e baixar o pacote completo.",
  account_canceled:
    "O prazo para pedir e baixar pacotes terminou, porque já se passaram 90 dias do cancelamento.",
  not_found: "Este pacote não está mais disponível.",
  link_expired:
    "O arquivo desta parte não está mais disponível. A situação do pacote foi atualizada.",
  rate_limited: `Já há ${EXPORT_MAX_PENDING} pacotes em preparo. Espere um terminar para pedir outro.`,
  service_unavailable: "A geração de pacotes está indisponível agora. Tente de novo em instantes.",
};

/** Erros do pacote integral: os mesmos códigos, com texto próprio onde o genérico confundiria. */
export function mapFullExportError(error: unknown): MappedSubscriptionError {
  const mapped = mapSubscriptionError(error);
  return { ...mapped, message: FULL_EXPORT_MESSAGES[mapped.code] ?? mapped.message };
}

/**
 * Como `shouldPreserveClientRequestId`, e também quando a resposta de sucesso chegou ilegível: a
 * API já registrou o pedido, e uma chave nova criaria outro pacote.
 */
export function shouldPreserveExportKey(error: unknown): boolean {
  const unreadableSuccess = error instanceof ApiError && error.status >= 200 && error.status < 300;
  return unreadableSuccess || shouldPreserveClientRequestId(error);
}
