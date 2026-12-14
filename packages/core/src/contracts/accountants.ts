import { z } from "zod";
import { MEMBERSHIP_STATUSES } from "../permissions/permissions";
import { MEMBER_EMAIL_MAX, MEMBER_NAME_MAX } from "../registry/member";
import { idSchema, timestampSchema } from "./entries";

// Contrato do contador (F13a, RF36): só Zod e tipos.

/** O `userId` fica de fora de propósito: é UUID v7 e revelaria quando a conta foi criada. */
export const accountantItemSchema = z
  .object({
    membershipId: idSchema,
    name: z.string(),
    /** Só o dono recebe; quem só lê recebe `null` (RF05.Obs1). */
    email: z.string().nullable(),
    office: z.string().nullable(),
    crc: z.string().nullable(),
    status: z.enum(MEMBERSHIP_STATUSES),
    invitedAt: timestampSchema.nullable(),
    payrollNoticeAcceptedAt: timestampSchema.nullable(),
  })
  .strict();

export const accountantListResponseSchema = z
  .object({ items: z.array(accountantItemSchema) })
  .strict();

export const accountantResponseSchema = z.object({ item: accountantItemSchema }).strict();

export const accountantInviteBodySchema = z
  .object({
    name: z.string().min(1).max(MEMBER_NAME_MAX),
    /** Aparado e em minúsculas antes de validar: o e-mail é o login. */
    email: z.string().trim().toLowerCase().pipe(z.email().max(MEMBER_EMAIL_MAX)),
    /** Sem coerção: só o booleano `true` libera a folha (RF36.CA03). */
    acceptedPayrollNotice: z.boolean(),
  })
  .strict();

export const accountantReactivateBodySchema = z
  .object({ acceptedPayrollNotice: z.boolean() })
  .strict();

export type AccountantItem = z.infer<typeof accountantItemSchema>;
export type AccountantListResponse = z.infer<typeof accountantListResponseSchema>;
export type AccountantResponse = z.infer<typeof accountantResponseSchema>;
export type AccountantInviteBody = z.infer<typeof accountantInviteBodySchema>;
export type AccountantReactivateBody = z.infer<typeof accountantReactivateBodySchema>;
