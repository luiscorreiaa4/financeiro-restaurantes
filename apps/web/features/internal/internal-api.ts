import {
  type InternalAccountDetail,
  type InternalAccountList,
  type InternalAccountListQuery,
  type InternalAlertList,
  type InternalErrorCode,
  type InternalExtendTrial,
  type InternalHealth,
  type InternalLimits,
  type InternalLimitsBody,
  type InternalMe,
  type InternalOwnerEmailBody,
  type InternalOwnerEmailConfirm,
  type InternalOwnerEmailConfirmBody,
  type InternalOwnerEmailRequest,
  type InternalReferralCode,
  type InternalReferralCodeBody,
  type InternalReferralCodeList,
  type InternalReferralCodePatch,
  type InternalReprocess,
  type InternalUsage,
  internalAccountDetailSchema,
  internalAccountListSchema,
  internalAlertListSchema,
  internalErrorCodeSchema,
  internalExtendTrialSchema,
  internalHealthSchema,
  internalLimitsSchema,
  internalMeSchema,
  internalOwnerEmailConfirmSchema,
  internalOwnerEmailRequestSchema,
  internalReferralCodeListSchema,
  internalReferralCodeSchema,
  internalReprocessSchema,
  internalUsageSchema,
  type SupportEntries,
  type SupportEntriesBody,
  supportEntriesSchema,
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
  /** Códigos de indicação (F10c, RF01.R14); `accountCount` vem do servidor. */
  referralCodes(): Promise<InternalReferralCodeList>;
  createReferralCode(body: InternalReferralCodeBody): Promise<InternalReferralCode>;
  updateReferralCode(id: string, body: InternalReferralCodePatch): Promise<InternalReferralCode>;
  /** Ações de suporte (F10b). Corpo e resposta passam pelo contrato `.strict()`. */
  setLimits(id: string, body: InternalLimitsBody): Promise<InternalLimits>;
  extendTrial(id: string, days: number): Promise<InternalExtendTrial>;
  /** Sem corpo útil: o servidor recusa `content-type: json` vazio, então vai `{}`. */
  reprocess(messageId: string): Promise<InternalReprocess>;
  requestOwnerEmail(id: string, body: InternalOwnerEmailBody): Promise<InternalOwnerEmailRequest>;
  confirmOwnerEmail(
    id: string,
    body: InternalOwnerEmailConfirmBody,
  ): Promise<InternalOwnerEmailConfirm>;
  /** Cada página lida grava uma visualização para o dono (C14): nunca é repetida sozinha. */
  supportEntries(
    id: string,
    query: Omit<SupportEntriesBody, "limit"> & { limit?: number },
  ): Promise<SupportEntries>;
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
    referralCodes: () => api.get("/api/internal/referral-codes", internalReferralCodeListSchema),
    createReferralCode: (body) =>
      api.post("/api/internal/referral-codes", body, internalReferralCodeSchema),
    updateReferralCode: (id, body) =>
      api.patch(
        `/api/internal/referral-codes/${encodeURIComponent(id)}`,
        body,
        internalReferralCodeSchema,
      ),
    setLimits: (id, body) =>
      api.put(
        `/api/internal/accounts/${encodeURIComponent(id)}/limits`,
        body,
        internalLimitsSchema,
      ),
    extendTrial: (id, days) =>
      api.post(
        `/api/internal/accounts/${encodeURIComponent(id)}/extend-trial`,
        { days },
        internalExtendTrialSchema,
      ),
    reprocess: (messageId) =>
      api.post(
        `/api/internal/messages/${encodeURIComponent(messageId)}/reprocess`,
        {},
        internalReprocessSchema,
      ),
    requestOwnerEmail: (id, body) =>
      api.post(
        `/api/internal/accounts/${encodeURIComponent(id)}/owner-email`,
        body,
        internalOwnerEmailRequestSchema,
      ),
    confirmOwnerEmail: (id, body) =>
      api.post(
        `/api/internal/accounts/${encodeURIComponent(id)}/owner-email/confirm`,
        body,
        internalOwnerEmailConfirmSchema,
      ),
    supportEntries: (id, query) => {
      // POST com o pedido no corpo: ler grava a visualização do dono, e o motivo nunca vai à URL.
      const body = {
        month: query.month,
        reason: query.reason,
        ...(query.cursor ? { cursor: query.cursor } : {}),
        ...(query.limit !== undefined ? { limit: query.limit } : {}),
      };
      return api.post(
        `/api/internal/accounts/${encodeURIComponent(id)}/entries`,
        body,
        supportEntriesSchema,
      );
    },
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
  support_access_required: "O dono não autorizou o acesso ou a autorização venceu.",
  message_has_entries: "Esta mensagem já gerou lançamentos e não pode ser reprocessada.",
  not_failed: "Só mensagens com falha podem ser reprocessadas.",
  reprocess_pending: "A mensagem ainda está sendo finalizada. Tente de novo em instantes.",
  not_owner: "Este usuário não é o dono desta empresa.",
  email_in_use: "Este e-mail já está em uso.",
  invalid_code: "Código incorreto.",
  too_many_attempts: "Muitas tentativas. Peça um novo código.",
  expired: "O código venceu. Peça um novo.",
  same_email: "O e-mail novo é igual ao atual.",
  staff_email:
    "Este e-mail ou este usuário é da equipe do produto e não pode ser alterado por aqui.",
  referral_code_taken: "Este código de indicação já está cadastrado.",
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
