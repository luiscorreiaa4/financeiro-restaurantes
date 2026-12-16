import { z } from "zod";
import { COST_ALERT_KINDS } from "../internal/cost-limits";
import { MEMBERSHIP_STATUSES, ROLES } from "../permissions/permissions";
import type { InboundMessageType } from "../ports/ports";
import { UNIT_STATUSES } from "../registry/unit";
import { ACCOUNT_STATUSES } from "../signup/signup-defaults";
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

/** `not_found` (404) e `invalid_request` (400) como nas demais rotas. */
export const INTERNAL_ERROR_CODES = [
  "forbidden",
  "internal_second_factor_required",
  "not_found",
  "invalid_request",
] as const;
export const internalErrorCodeSchema = z.enum(INTERNAL_ERROR_CODES);

export const SEND_ERROR_TITLE_MAX = 200;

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
