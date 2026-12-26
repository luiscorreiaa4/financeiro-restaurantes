import { DEFAULT_TIMEZONE, PAID_PLANS, type PlanCatalog } from "@app/core";
import type { Database } from "@app/db";
import { z } from "zod";
import type { JobLogger } from "../../infra/logger";

const reference = z.string().regex(/^[a-zA-Z0-9_-]{1,96}$/);
const identity = { tenantId: z.uuid(), subscriptionRef: reference, commandId: z.uuid() };
const plan = {
  plan: z.enum(PAID_PLANS),
  billingCycle: z.enum(["monthly", "annual"]),
  contractedUnits: z.int32().positive(),
};
const price = { currency: z.literal("BRL"), amountCents: z.int().nonnegative() };
const invoice = { invoiceRef: reference, ...price };
const event = {
  ...identity,
  providerEventId: reference,
  sequence: z.int32().positive(),
  occurredAt: z.iso.datetime(),
};
export const billingEventSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    ...event,
    kind: z.literal("planConfirmed"),
    ...plan,
    nextBillingOn: z.iso.date(),
  }),
  z.strictObject({
    ...event,
    kind: z.literal("invoiceIssued"),
    ...invoice,
    issuedOn: z.iso.date(),
    nextBillingOn: z.iso.date().optional(),
    dueOn: z.iso.date(),
  }),
  z.strictObject({ ...event, kind: z.enum(["paymentFailed", "paymentConfirmed"]), ...invoice }),
  z.strictObject({
    ...event,
    kind: z.enum(["cancelConfirmed", "reverseConfirmed"]),
    cancellationId: z.uuid(),
  }),
]);
export type BillingEvent = z.infer<typeof billingEventSchema>;

export const billingCommandSchema = z.discriminatedUnion("action", [
  z.strictObject({
    ...identity,
    action: z.literal("changePlan"),
    ...plan,
    ...price,
    effectiveOn: z.iso.date(),
  }),
  z.strictObject({ ...identity, action: z.literal("regularize"), ...invoice }),
  z.strictObject({ ...identity, action: z.enum(["cancel", "reverse"]), cancellationId: z.uuid() }),
]);
export type BillingCommand = z.infer<typeof billingCommandSchema>;
export const receiptSchema = z.strictObject({ ...identity, nextAction: reference.nullable() });
export type BillingReceipt = z.infer<typeof receiptSchema>;
export interface BillingGateway {
  submit(command: BillingCommand): Promise<BillingReceipt>;
  reconcile(subscriptionRef: string, afterSequence: number): Promise<BillingEvent[]>;
}

export type BillingNotice = {
  id: string;
  tenantId: string;
  recipientId: string;
  milestone: string;
};
export interface BillingDeps {
  appDb: Database;
  clock: { now(): Date };
  catalog: PlanCatalog;
  gateway: BillingGateway;
  notify: (notice: BillingNotice) => Promise<void>;
  logger: JobLogger;
}

const calendar = new Intl.DateTimeFormat("en-CA", {
  timeZone: DEFAULT_TIMEZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
export const businessDay = (date: Date) => calendar.format(date);
/** Validade da cotação (Spec §7). */
export const QUOTE_TTL_MS = 15 * 60_000;
