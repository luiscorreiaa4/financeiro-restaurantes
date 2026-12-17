import { z } from "zod";
import {
  businessDateSchema,
  centsSchema,
  ENTRY_CURSOR_MAX,
  ENTRY_PAGE_DEFAULT,
  ENTRY_PAGE_MAX,
  ENTRY_TYPES,
  idSchema,
  timestampSchema,
} from "./entries";
import { internalMonthQuerySchema } from "./internal";

// Acesso do suporte a lançamentos (RF38.R3, C14, C15): só Zod e tipos. A leitura pela equipe
// devolve um recorte mínimo (sem fornecedor, autor, observação nem categoria sensível) e totais
// calculados no banco; o dono vê quem olhou, quando e por quê.

/** Motivo do acesso, informado pela equipe a cada leitura. */
export const SUPPORT_REASON_MAX = 200;

const isControl = (code: number) => code <= 0x1f || code === 0x7f;

const monthSchema = internalMonthQuerySchema.shape.month;

/**
 * `POST /api/internal/accounts/:id/entries`: mês de negócio, motivo obrigatório e cursor, no
 * CORPO. Ler grava a visualização e a trilha, então é escrita (POST: o `originGuard` cobre) e o
 * motivo nunca passa pela URL (RNF11).
 */
export const supportEntriesBodySchema = z
  .object({
    month: monthSchema,
    // Sem caractere de controle (nem NUL, que o Postgres recusa): vira 422, nunca 500.
    reason: z
      .string()
      .trim()
      .min(1)
      .max(SUPPORT_REASON_MAX)
      .refine((value) => ![...value].some((char) => isControl(char.charCodeAt(0)))),
    cursor: z.string().min(1).max(ENTRY_CURSOR_MAX).optional(),
    limit: z.coerce
      .number<string | number>()
      .int()
      .min(1)
      .max(ENTRY_PAGE_MAX)
      .default(ENTRY_PAGE_DEFAULT),
  })
  .strict();

export const supportEntryItemSchema = z
  .object({
    id: idSchema,
    occurredOn: businessDateSchema,
    type: z.enum(ENTRY_TYPES),
    description: z.string(),
    categoryName: z.string().nullable(),
    unitName: z.string(),
    paymentMethodName: z.string().nullable(),
    amountCents: centsSchema,
  })
  .strict();

export const supportEntriesSchema = z
  .object({
    items: z.array(supportEntryItemSchema),
    /** Soma do mês inteiro (não da página), feita no banco sob a mesma política. */
    totals: z.object({ revenueCents: centsSchema, expenseCents: centsSchema }).strict(),
    nextCursor: z.string().nullable(),
  })
  .strict();

/** Autorização vigente do dono, se houver. */
export const supportAccessGrantSchema = z.object({ expiresAt: timestampSchema }).strict();

export const supportAccessViewSchema = z
  .object({
    /** Cópia do nome da pessoa da equipe no momento do acesso. */
    staffName: z.string(),
    reason: z.string(),
    month: monthSchema,
    viewedAt: timestampSchema,
  })
  .strict();

/** `GET /api/settings/support-access`: a autorização vigente e a trilha de acessos. */
export const supportAccessStateSchema = z
  .object({
    grant: supportAccessGrantSchema.nullable(),
    views: z.array(supportAccessViewSchema),
  })
  .strict();

/** Nome antigo, de quando o pedido era GET com query string. */
export const supportEntriesQuerySchema = supportEntriesBodySchema;

export type SupportEntriesBody = z.infer<typeof supportEntriesBodySchema>;
export type SupportEntriesQuery = SupportEntriesBody;
export type SupportEntryItem = z.infer<typeof supportEntryItemSchema>;
export type SupportEntries = z.infer<typeof supportEntriesSchema>;
export type SupportAccessGrant = z.infer<typeof supportAccessGrantSchema>;
export type SupportAccessView = z.infer<typeof supportAccessViewSchema>;
export type SupportAccessState = z.infer<typeof supportAccessStateSchema>;
