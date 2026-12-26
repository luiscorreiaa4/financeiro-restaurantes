import { accountAllows } from "../access/panel-context";
import { type BusinessDate, isBusinessDate } from "../entry/business-date";
import { daysBefore } from "../entry/interpret";
import { type Actor, can, ROLES } from "../permissions/permissions";
import { type AccountStatus, DEFAULT_TIMEZONE } from "../signup/signup-defaults";
import { type BillingCycle, PAID_PLANS, type PaidPlan } from "./catalog";

export type PaymentStatus = "up_to_date" | "pending" | "overdue";
export type RestrictionReason = "trial_expired" | "overdue" | "unknown" | "inconsistent";

/** A cobrança inicial pendente ainda usa o prazo do teste. Só confirmação cria contrato. */
export type AccountBilling =
  | {
      readonly kind: "trial" | "pending";
      readonly trialStartedAt: Date | null;
      readonly trialEndsAt: Date | null;
    }
  | {
      readonly kind: "contract";
      readonly plan: PaidPlan;
      readonly billingCycle: BillingCycle;
      readonly contractedUnits: number;
      /** A projeção seleciona a menor data entre faturas exigíveis em aberto. */
      readonly oldestOpenDueOn: BusinessDate | null;
    }
  | { readonly kind: "unresolved" };

export interface AccountSnapshot {
  readonly status: AccountStatus;
  readonly restrictionReason: RestrictionReason | null;
  /** Somente a geração vigente. Uma reversão retira o cancelamento e preserva billing. */
  readonly canceledAt: Date | null;
  readonly billing: AccountBilling;
}

export type EffectiveAccount =
  | {
      readonly status: "active";
      readonly restrictionReason: null;
      readonly paymentStatus: "up_to_date" | "pending" | null;
    }
  | {
      readonly status: "read_only";
      readonly restrictionReason: RestrictionReason;
      readonly paymentStatus: PaymentStatus | null;
    }
  | {
      readonly status: "canceled";
      readonly cancellationDay: number | null;
      readonly restrictionReason: "inconsistent" | null;
      readonly paymentStatus: null;
    }
  | { readonly status: "closed"; readonly restrictionReason: null; readonly paymentStatus: null };

const calendar = new Intl.DateTimeFormat("en-CA", {
  timeZone: DEFAULT_TIMEZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
const validInstant = (at: Date | null): at is Date =>
  at instanceof Date && Number.isFinite(at.getTime());

function blocked(
  restrictionReason: RestrictionReason,
  paymentStatus: PaymentStatus | null = null,
): EffectiveAccount {
  return { status: "read_only", restrictionReason, paymentStatus };
}

/** RF37. Recalcular com o relógio atual inclusive depois de obter a trava de escrita. */
export function effectiveAccount(snapshot: AccountSnapshot, now: Date): EffectiveAccount {
  const { status, restrictionReason, canceledAt, billing } = snapshot;
  if (status === "closed") return { status, restrictionReason: null, paymentStatus: null };
  if (status === "canceled" || canceledAt !== null) {
    const cancellationDay =
      status === "canceled" && validInstant(now) && validInstant(canceledAt) && canceledAt <= now
        ? daysBefore(calendar.format(canceledAt), calendar.format(now))
        : null;
    return {
      status: "canceled",
      cancellationDay,
      restrictionReason: cancellationDay === null ? "inconsistent" : null,
      paymentStatus: null,
    };
  }
  if (!validInstant(now) || (status !== "active" && status !== "read_only"))
    return blocked("inconsistent");
  if (restrictionReason === "inconsistent") return blocked("inconsistent");
  if (
    restrictionReason !== "trial_expired" &&
    restrictionReason !== "overdue" &&
    (status === "read_only" || restrictionReason !== null)
  )
    return blocked("unknown");

  switch (billing.kind) {
    case "trial":
    case "pending": {
      const { trialStartedAt, trialEndsAt } = billing;
      if (
        restrictionReason === "overdue" ||
        !validInstant(trialStartedAt) ||
        !validInstant(trialEndsAt) ||
        trialStartedAt > now ||
        trialEndsAt <= trialStartedAt
      )
        return blocked("inconsistent");
      const paymentStatus = billing.kind === "pending" ? "pending" : null;
      if (now >= trialEndsAt) return blocked("trial_expired", paymentStatus);
      return { status: "active", restrictionReason: null, paymentStatus };
    }
    case "contract": {
      const { plan, billingCycle, contractedUnits, oldestOpenDueOn } = billing;
      if (
        !PAID_PLANS.includes(plan) ||
        (billingCycle !== "monthly" && billingCycle !== "annual") ||
        !Number.isSafeInteger(contractedUnits) ||
        contractedUnits < 1 ||
        (oldestOpenDueOn !== null && !isBusinessDate(oldestOpenDueOn))
      )
        return blocked("inconsistent");
      const days = oldestOpenDueOn === null ? 0 : daysBefore(oldestOpenDueOn, calendar.format(now));
      if (days > 7) return blocked("overdue", "overdue");
      return {
        status: "active",
        restrictionReason: null,
        paymentStatus: days > 0 ? "pending" : "up_to_date",
      };
    }
    default:
      return blocked("inconsistent");
  }
}

/** Origem revalidada pelo servidor. O dono restrito não ganha contexto, unidade ou Actor sintético. */
export type AccountAuthority =
  | Actor
  | { readonly kind: "owner_no_unit" }
  | {
      readonly kind: "system";
      /** Provas de entrega e prazo de todos os titulares da geração sob trava. */
      readonly deliveryVerified?: boolean;
    };

export type AccountIntent =
  | "read"
  | "channel_query"
  | "export"
  | "full_export"
  | "delivery"
  | "business_write"
  | "reactivate_unit"
  | "subscription"
  | "change_plan"
  | "cancel"
  | "regularize"
  | "reverse"
  | "support"
  | "support_grant"
  | "support_revoke"
  | "technical_record"
  | "close"
  | "purge_files";

export type AccountDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: "forbidden" | "read_only" | "canceled" | "closed" };

const allowed = { allowed: true } as const;
const forbidden = { allowed: false, reason: "forbidden" } as const;
const permit = (condition: boolean): AccountDecision => (condition ? allowed : forbidden);

/**
 * Barreira da conta, cumulativa com as permissões da operação, escopo, titularidade e
 * capacidade. "read" inclui PDF e perguntas do painel. "subscription" é somente consulta.
 * O escritor valida a geração sob trava antes de entregar, reverter ou fechar.
 */
export function decideAccountAction(
  account: EffectiveAccount,
  actor: AccountAuthority,
  intent: AccountIntent,
): AccountDecision {
  const technical = "kind" in actor && actor.kind === "system";
  if (account.status === "closed") {
    return technical && intent === "purge_files" ? allowed : { allowed: false, reason: "closed" };
  }
  if (technical) {
    if (intent === "technical_record") return allowed;
    return permit(
      intent === "close" &&
        account.status === "canceled" &&
        account.cancellationDay !== null &&
        account.cancellationDay > 90 &&
        actor.deliveryVerified === true,
    );
  }

  const restricted = "kind" in actor;
  if (restricted ? actor.kind !== "owner_no_unit" : !ROLES.includes(actor.role)) return forbidden;
  const owner = restricted || actor.role === "owner";
  // RF38.R3: o dono pode retirar o acesso de suporte até o encerramento, inclusive após D90.
  if (intent === "support_revoke") return permit(!restricted && owner);
  const access = accountAllows(account.status, restricted ? "owner" : actor.role);
  if (account.status === "canceled") {
    const denied = { allowed: false, reason: "canceled" } as const;
    if (!owner) return denied;
    if (intent === "support") return allowed;
    if (account.cancellationDay === null) return denied;
    if (intent === "delivery" || intent === "reverse") return allowed;
    if (account.cancellationDay > 90) return denied;
    if (intent === "subscription" || intent === "full_export") return allowed;
    return !restricted && (intent === "read" || intent === "export") ? allowed : denied;
  }

  switch (intent) {
    case "read":
      return permit(!restricted && access.read);
    case "channel_query":
      return permit(!restricted && access.read && can(actor, "report:whatsapp"));
    case "export":
      return permit(!restricted && access.read && can(actor, "export:data"));
    case "support":
      return allowed;
    case "full_export":
    case "subscription":
    case "change_plan":
    case "cancel":
    case "regularize":
      return permit(owner);
    case "support_grant":
      if (restricted || !can(actor, "support:grant")) return forbidden;
      break;
    case "reactivate_unit":
      if (!owner) return forbidden;
      break;
    case "business_write":
      if (restricted || actor.role === "accountant") return forbidden;
      break;
    default:
      return forbidden;
  }
  return access.write ? allowed : { allowed: false, reason: "read_only" };
}
