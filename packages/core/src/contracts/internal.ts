import { z } from "zod";
import { COST_ALERT_KINDS } from "../internal/cost-limits";
import { TRIAL_EXTENSION_MAX_DAYS, TRIAL_EXTENSION_MIN_DAYS } from "../internal/effective-limits";
import { EMAIL_CHANGE, IDENTITY_METHODS } from "../internal/email-change";
import { MEMBERSHIP_STATUSES, ROLES } from "../permissions/permissions";
import type { InboundMessageType } from "../ports/ports";
import { MEMBER_EMAIL_MAX } from "../registry/member";
import { UNIT_STATUSES } from "../registry/unit";
import { ACCOUNT_STATUSES } from "../signup/signup-defaults";
import { normalizeReferralCode, PARTNER_KINDS } from "../signup/signup-rules";
import {
  ENTRY_CURSOR_MAX,
  ENTRY_PAGE_DEFAULT,
  ENTRY_PAGE_MAX,
  ENTRY_SEARCH_MAX,
  idSchema,
  timestampSchema,
} from "./entries";

// Contrato do painel interno de operação (F10, RF38): só Zod e tipos. Só metadado: nenhum campo
// de conteúdo de mensagem ou de lançamento (RF38.R2), e todo objeto é `.strict()`. Custo de IA
// em micro-dólar inteiro.

type Exhaustive<Union, Listed extends Union> = [Union] extends [Listed] ? true : never;

export const INBOUND_MESSAGE_TYPES = [
  "text",
  "audio",
  "image",
  "document",
  "unsupported",
] as const satisfies readonly InboundMessageType[];
const _inboundTypes: Exhaustive<InboundMessageType, (typeof INBOUND_MESSAGE_TYPES)[number]> = true;
void _inboundTypes;

/**
 * `not_found` (404) e `invalid_request` (400) como nas demais rotas. As ações de suporte da F10b
 * acrescentam: `support_access_required` (403, sem autorização vigente do dono), `message_has_entries`
 * `not_failed` e `reprocess_pending` (409, reprocessar; o último é job ainda pendente na fila), `not_owner` (422) e `email_in_use` (409) na troca do e-mail do
 * dono, `invalid_code` (422, código errado), `too_many_attempts` (429), `expired` (410), `same_email` (422, e-mail novo igual ao atual)
 * e `staff_email` (422, o e-mail novo ou o usuário-alvo é da equipe do produto). Os códigos de
 * indicação da F10c acrescentam `referral_code_taken` (409, código já cadastrado).
 */
export const INTERNAL_ERROR_CODES = [
  "forbidden",
  "internal_second_factor_required",
  "not_found",
  "invalid_request",
  "support_access_required",
  "message_has_entries",
  "not_failed",
  "reprocess_pending",
  "not_owner",
  "email_in_use",
  "invalid_code",
  "too_many_attempts",
  "expired",
  "same_email",
  "staff_email",
  "referral_code_taken",
] as const;
export const internalErrorCodeSchema = z.enum(INTERNAL_ERROR_CODES);

export const SEND_ERROR_TITLE_MAX = 200;
/** Nota livre de como a equipe confirmou a identidade do dono (C12). */
export const IDENTITY_NOTE_MAX = 500;

const count = z.int().min(0);
const usdMicros = z.int().min(0);
/** Nulo quando não há mensagem processada. */
const averageUsdMicros = usdMicros.nullable();
const monthSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);
const tenantRefSchema = z.object({ id: idSchema, name: z.string() }).strict();

export const internalAccountListQuerySchema = z
  .object({
    /** Nome, CNPJ ou final do celular do dono. */
    q: z.string().trim().min(1).max(ENTRY_SEARCH_MAX).optional(),
    /** Só as contas que vieram por este código de indicação (F10c, C16). */
    referralCodeId: idSchema.optional(),
    cursor: z.string().min(1).max(ENTRY_CURSOR_MAX).optional(),
    limit: z.coerce
      .number<string | number>()
      .int()
      .min(1)
      .max(ENTRY_PAGE_MAX)
      .default(ENTRY_PAGE_DEFAULT),
  })
  .strict();

/** Para `/usage` e `/alerts`: mês de negócio em America/Sao_Paulo. */
export const internalMonthQuerySchema = z.object({ month: monthSchema }).strict();

export const internalMeSchema = z.object({ email: z.string() }).strict();

export const internalAccountItemSchema = z
  .object({
    id: idSchema,
    name: z.string(),
    plan: z.string(),
    status: z.enum(ACCOUNT_STATUSES),
    createdAt: timestampSchema,
    unitCount: count,
    /** Vínculos ativos. */
    activeUserCount: count,
    /** Criação do último lançamento fora da lixeira. */
    lastEntryAt: timestampSchema.nullable(),
    /** Há alerta de custo no mês corrente. */
    hasAlert: z.boolean(),
  })
  .strict();

export const internalAccountListSchema = z
  .object({ items: z.array(internalAccountItemSchema), nextCursor: z.string().nullable() })
  .strict();

/** Tetos das colunas de `tenant_limit_overrides`: `integer` (32 bits) e `bigint` (US$ 1 milhão). */
export const QUERIES_PER_MONTH_MAX = 2_147_483_647;
export const USD_MICROS_LIMIT_MAX = 1_000_000_000_000;

/** Valores próprios da empresa para os limites; nulo usa o padrão (C11). */
const limitOverridesShape = {
  monthlyLimitUsdMicros: usdMicros.max(USD_MICROS_LIMIT_MAX).nullable(),
  perMessageRefUsdMicros: usdMicros.max(USD_MICROS_LIMIT_MAX).nullable(),
  queriesPerMonth: count.max(QUERIES_PER_MONTH_MAX).nullable(),
};

/** `PUT /accounts/:id/limits`: substitui as três sobreposições; nulo volta ao padrão. */
export const internalLimitsBodySchema = z.object(limitOverridesShape).strict();

/** O que foi gravado e o valor que vale de fato (padrão onde a sobreposição é nula). */
export const internalLimitsSchema = z
  .object({
    overrides: internalLimitsBodySchema,
    effective: z
      .object({
        monthlyLimitUsdMicros: usdMicros,
        perMessageRefUsdMicros: usdMicros,
        perMessageMinMessages: count,
        queriesPerMonth: count,
      })
      .strict(),
  })
  .strict();

export const internalAccountDetailSchema = internalAccountItemSchema.extend({
  cnpj: z.string().nullable(),
  trialStartedAt: timestampSchema.nullable(),
  trialEndsAt: timestampSchema.nullable(),
  units: z.array(
    z.object({ id: idSchema, name: z.string(), status: z.enum(UNIT_STATUSES) }).strict(),
  ),
  members: z.array(
    z
      .object({
        userId: idSchema,
        name: z.string(),
        email: z.string().nullable(),
        role: z.enum(ROLES),
        status: z.enum(MEMBERSHIP_STATUSES),
      })
      .strict(),
  ),
  /** Sobreposição atual e o valor que vale de fato, já resolvido no servidor (C11). */
  limits: internalLimitsSchema,
});

const usageTotalsShape = {
  llmCostUsdMicros: usdMicros,
  transcriptionCostUsdMicros: usdMicros,
  totalCostUsdMicros: usdMicros,
  processedMessages: count,
  averageCostPerMessageUsdMicros: averageUsdMicros,
};

export const internalUsageItemSchema = z
  .object({
    tenant: tenantRefSchema,
    ...usageTotalsShape,
    queriesUsed: count,
    queriesQuota: count,
    /** Consumo da cota em milésimos (800 = 80%), calculado no servidor. */
    queriesRatioPermille: count.nullable(),
  })
  .strict();

export const internalUsageSchema = z
  .object({
    month: monthSchema,
    items: z.array(internalUsageItemSchema),
    /** Total geral calculado no servidor. */
    totals: z.object(usageTotalsShape).strict(),
  })
  .strict();

export const internalHealthFailureSchema = z
  .object({
    /** Id da mensagem: é o que o "Reprocessar" envia (C13). Não revela conteúdo. */
    id: idSchema,
    receivedAt: timestampSchema,
    type: z.enum(INBOUND_MESSAGE_TYPES),
    /** Nulo quando o remetente não chegou a ser identificado. */
    tenant: tenantRefSchema.nullable(),
    /** Código curto de `describeError`, nunca a mensagem: texto livre é recusado (RF38.R2). */
    errorCode: z
      .string()
      .regex(/^[\w:.-]{1,80}$/)
      .nullable(),
  })
  .strict();

export const internalSendFailureSchema = z
  .object({
    occurredAt: timestampSchema,
    tenant: tenantRefSchema.nullable(),
    errorCode: z.int().nullable(),
    errorTitle: z.string().max(SEND_ERROR_TITLE_MAX).nullable(),
  })
  .strict();

export const internalHealthSchema = z
  .object({
    /** Recebidas e em processamento. */
    queuedCount: count,
    /** Das processadas nas últimas 24 h; nulo se não houve nenhuma. */
    averageProcessingMs: count.nullable(),
    failures: z.array(internalHealthFailureSchema),
    sendFailures: z.array(internalSendFailureSchema),
  })
  .strict();

export const internalAlertSchema = z
  .object({
    id: idSchema,
    tenant: tenantRefSchema,
    kind: z.enum(COST_ALERT_KINDS),
    valueUsdMicros: usdMicros,
    thresholdUsdMicros: usdMicros,
    createdAt: timestampSchema,
  })
  .strict();

export const internalAlertListSchema = z
  .object({ month: monthSchema, items: z.array(internalAlertSchema) })
  .strict();

/** `POST /accounts/:id/extend-trial`: de 1 a 90 dias inteiros (C10). */
export const internalExtendTrialBodySchema = z
  .object({ days: z.int().min(TRIAL_EXTENSION_MIN_DAYS).max(TRIAL_EXTENSION_MAX_DAYS) })
  .strict();

export const internalExtendTrialSchema = z.object({ trialEndsAt: timestampSchema }).strict();

/** Corpo do reprocessamento: ausente ou `{}`; qualquer chave é recusada (422). */
export const internalReprocessBodySchema = z.object({}).strict();

/** `POST /messages/:id/reprocess` (sem corpo): só o estado, nunca o conteúdo da mensagem (RF38.R2). */
export const internalReprocessSchema = z.object({ status: z.literal("requeued") }).strict();

/** `POST /accounts/:id/owner-email`: `userId` é o dono-alvo (vínculo `owner` ativo, C19). */
export const internalOwnerEmailBodySchema = z
  .object({
    userId: idSchema,
    /** Aparado e em minúsculas antes de validar: o e-mail é o login. */
    newEmail: z.string().trim().toLowerCase().pipe(z.email().max(MEMBER_EMAIL_MAX)),
    identityMethod: z.enum(IDENTITY_METHODS),
    identityNote: z.string().trim().min(1).max(IDENTITY_NOTE_MAX),
  })
  .strict();

/** O código nunca volta na resposta: vai só ao e-mail novo (RF03.Obs3). */
export const internalOwnerEmailRequestSchema = z
  .object({ changeId: idSchema, expiresAt: timestampSchema })
  .strict();

/** `POST /accounts/:id/owner-email/confirm`: o dono dita o código recebido. */
export const internalOwnerEmailConfirmBodySchema = z
  .object({
    changeId: idSchema,
    code: z
      .string()
      .trim()
      .regex(new RegExp(`^\\d{${EMAIL_CHANGE.codeLength}}$`)),
  })
  .strict();

export const internalOwnerEmailConfirmSchema = z.object({ confirmedAt: timestampSchema }).strict();

/** Teto do nome do parceiro que indicou (RF01.R14). */
export const PARTNER_NAME_MAX = 120;

const partnerNameSchema = z.string().trim().min(1).max(PARTNER_NAME_MAX);

/** Código de indicação da equipe; `accountCount` é contado no servidor (contas por `referral_code_id`). */
export const internalReferralCodeSchema = z
  .object({
    id: idSchema,
    code: z.string(),
    partnerName: z.string(),
    partnerKind: z.enum(PARTNER_KINDS),
    active: z.boolean(),
    createdAt: timestampSchema,
    accountCount: count,
  })
  .strict();

export const internalReferralCodeListSchema = z
  .object({ items: z.array(internalReferralCodeSchema) })
  .strict();

/**
 * `POST /referral-codes`: o código vira maiúsculas sem espaços (RF01.R14). Autor e data nunca vêm
 * do corpo: o autor é a sessão da equipe e a data é do servidor.
 */
export const internalReferralCodeBodySchema = z
  .object({
    code: z.string().max(64).transform(normalizeReferralCode).pipe(z.string()),
    partnerName: partnerNameSchema,
    partnerKind: z.enum(PARTNER_KINDS),
  })
  .strict();

/** `PATCH /referral-codes/:id`: só nome e situação; o código e o tipo não mudam. */
export const internalReferralCodePatchSchema = z
  .object({ partnerName: partnerNameSchema.optional(), active: z.boolean().optional() })
  .strict()
  .refine((body) => body.partnerName !== undefined || body.active !== undefined);

export type InternalErrorCode = z.infer<typeof internalErrorCodeSchema>;
export type InternalAccountListQuery = z.infer<typeof internalAccountListQuerySchema>;
export type InternalMonthQuery = z.infer<typeof internalMonthQuerySchema>;
export type InternalMe = z.infer<typeof internalMeSchema>;
export type InternalAccountItem = z.infer<typeof internalAccountItemSchema>;
export type InternalAccountList = z.infer<typeof internalAccountListSchema>;
export type InternalAccountDetail = z.infer<typeof internalAccountDetailSchema>;
export type InternalUsageItem = z.infer<typeof internalUsageItemSchema>;
export type InternalUsage = z.infer<typeof internalUsageSchema>;
export type InternalHealthFailure = z.infer<typeof internalHealthFailureSchema>;
export type InternalSendFailure = z.infer<typeof internalSendFailureSchema>;
export type InternalHealth = z.infer<typeof internalHealthSchema>;
export type InternalAlert = z.infer<typeof internalAlertSchema>;
export type InternalAlertList = z.infer<typeof internalAlertListSchema>;
export type InternalLimitsBody = z.infer<typeof internalLimitsBodySchema>;
export type InternalLimits = z.infer<typeof internalLimitsSchema>;
export type InternalExtendTrialBody = z.infer<typeof internalExtendTrialBodySchema>;
export type InternalExtendTrial = z.infer<typeof internalExtendTrialSchema>;
export type InternalReprocessBody = z.infer<typeof internalReprocessBodySchema>;
export type InternalReprocess = z.infer<typeof internalReprocessSchema>;
export type InternalOwnerEmailBody = z.infer<typeof internalOwnerEmailBodySchema>;
export type InternalOwnerEmailRequest = z.infer<typeof internalOwnerEmailRequestSchema>;
export type InternalOwnerEmailConfirmBody = z.infer<typeof internalOwnerEmailConfirmBodySchema>;
export type InternalReferralCode = z.infer<typeof internalReferralCodeSchema>;
export type InternalReferralCodeList = z.infer<typeof internalReferralCodeListSchema>;
export type InternalReferralCodeBody = z.infer<typeof internalReferralCodeBodySchema>;
export type InternalReferralCodePatch = z.infer<typeof internalReferralCodePatchSchema>;
export type InternalOwnerEmailConfirm = z.infer<typeof internalOwnerEmailConfirmSchema>;
