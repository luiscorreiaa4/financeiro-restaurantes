import {
  type InternalAccountDetail,
  type InternalAccountList,
  type InternalAccountListQuery,
  type InternalAlertList,
  type InternalErrorCode,
  type InternalHealth,
  type InternalMe,
  type InternalUsage,
  internalAccountDetailSchema,
  internalAccountListSchema,
  internalAlertListSchema,
  internalErrorCodeSchema,
  internalHealthSchema,
  internalMeSchema,
  internalUsageSchema,
} from "@app/core/contracts";
import { z } from "zod";
import { type ApiClient, ApiError } from "@/lib/api/client";

export type AccountsParams = Partial<InternalAccountListQuery>;

export type InternalApi = {
  me(): Promise<InternalMe>;
  accounts(params: AccountsParams): Promise<InternalAccountList>;
  account(id: string): Promise<InternalAccountDetail>;
  /** `month` é `AAAA-MM` (mês de negócio em America/Sao_Paulo). */
  usage(month: string): Promise<InternalUsage>;
  health(): Promise<InternalHealth>;
  alerts(month: string): Promise<InternalAlertList>;
};

/** Painel interno (`/api/internal/*`, RF38): só leitura, sem `X-Context` (não é dado de um tenant). */
export function createInternalApi(api: ApiClient): InternalApi {
  return {
    me: () => api.get("/api/internal/me", internalMeSchema),
    accounts: (params) => {
      const query = new URLSearchParams();
      // A API responde 400 a `q=` e `cursor=` vazios: o parâmetro só vai com conteúdo.
      const q = params.q?.trim();
      if (q) query.set("q", q);
      if (params.cursor) query.set("cursor", params.cursor);
      if (params.limit !== undefined) query.set("limit", String(params.limit));
      const text = query.toString();
      return api.get(`/api/internal/accounts${text ? `?${text}` : ""}`, internalAccountListSchema);
    },
    account: (id) =>
      api.get(`/api/internal/accounts/${encodeURIComponent(id)}`, internalAccountDetailSchema),
    usage: (month) =>
      api.get(`/api/internal/usage?${new URLSearchParams({ month })}`, internalUsageSchema),
    health: () => api.get("/api/internal/health", internalHealthSchema),
    alerts: (month) =>
      api.get(`/api/internal/alerts?${new URLSearchParams({ month })}`, internalAlertListSchema),
  };
}

const errorBodySchema = z.object({ code: internalErrorCodeSchema });

export function internalErrorCode(error: unknown): InternalErrorCode | null {
  if (!(error instanceof ApiError)) return null;
  const body = errorBodySchema.safeParse(error.body);
  return body.success ? body.data.code : null;
}

const ERROR_TEXTS: Record<InternalErrorCode, string> = {
  forbidden: "Página não encontrada.",
  internal_second_factor_required:
    "Sua verificação em duas etapas venceu. Saia e entre de novo com senha e app autenticador.",
  not_found: "Registro não encontrado.",
  invalid_request: "Não entendemos o pedido. Confira a busca ou o mês.",
};

/** Texto fixo por código: a mensagem da API nunca vai para a tela. */
export function internalErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 0) {
      return "Não foi possível falar com o servidor. Verifique sua conexão e tente de novo.";
    }
    if (error.status === 401) return "Sua sessão terminou. Entre de novo.";
  }
  const code = internalErrorCode(error);
  return code ? ERROR_TEXTS[code] : "Algo deu errado. Tente de novo.";
}
