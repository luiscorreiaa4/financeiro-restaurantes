import type { DomainError } from "../errors/domain-errors";
import { fail } from "../errors/domain-errors";
import type { Result } from "../errors/result";
import { ok } from "../errors/result";
import { type Actor, authorize, type MembershipStatus } from "../permissions";
import { validateName } from "../registry/member";
import { validateAccess } from "./access";

/** Ação da `audit_log` que registra o aceite do aviso de folha (DE-24). */
export const ACCOUNTANT_PAYROLL_NOTICE_ACTION = "accountant_invite_accepted_payroll_notice";

export interface AccountantInviteInput {
  readonly inviter: Actor;
  readonly inviterUserId: string;
  readonly accountantUserId: string;
  readonly displayName: string;
  readonly email: string | null;
  /** O Dono confirmou "este acesso inclui folha de pagamento" (RF36.CA03). */
  readonly acceptedPayrollNotice: boolean;
  readonly tenantUnitIds: readonly string[];
  readonly now: Date;
}

export interface AccountantInvitePlan {
  readonly membership: {
    readonly userId: string;
    readonly displayName: string;
    readonly role: "accountant";
    readonly status: MembershipStatus;
    readonly allUnits: true;
    readonly unitIds: readonly string[];
    readonly defaultUnitId: null;
    readonly panelAccess: true;
    readonly permissions: readonly never[];
    readonly invitedBy: string;
    readonly invitedAt: Date;
  };
  readonly audit: {
    readonly action: typeof ACCOUNTANT_PAYROLL_NOTICE_ACTION;
    readonly actorId: string;
    readonly target: string;
    readonly metadata: { readonly payrollNoticeAcceptedAt: string };
  };
}

export type AccountantReactivateInput = Pick<
  AccountantInviteInput,
  "inviter" | "inviterUserId" | "accountantUserId" | "acceptedPayrollNotice" | "now"
>;

/**
 * Porta única para liberar a folha ao contador (convite e reativação): só quem gerencia usuários,
 * e só depois de confirmar o aviso. Devolve o registro de auditoria do aceite.
 */
function acceptPayrollNotice(
  input: AccountantReactivateInput,
): Result<AccountantInvitePlan["audit"], DomainError> {
  const allowed = authorize(input.inviter, "user:manage");
  if (!allowed.ok) return allowed;
  // Só o booleano `true` vale: um "false" em texto não pode liberar a folha.
  if (input.acceptedPayrollNotice !== true) return fail("PayrollNoticeNotAccepted");
  return ok({
    action: ACCOUNTANT_PAYROLL_NOTICE_ACTION,
    actorId: input.inviterUserId,
    target: input.accountantUserId,
    metadata: { payrollNoticeAcceptedAt: input.now.toISOString() },
  });
}

/**
 * Convite do contador pelo Dono (RF36, DD-03, DD-04): só envia depois do aviso de folha, cria o
 * vínculo de leitura em todas as unidades e devolve o registro de auditoria do aceite.
 * O e-mail não vai para a auditoria (dado pessoal); a trilha aponta o usuário convidado.
 */
export function planAccountantInvite(
  input: AccountantInviteInput,
): Result<AccountantInvitePlan, DomainError> {
  const audit = acceptPayrollNotice(input);
  if (!audit.ok) return audit;
  const name = validateName(input.displayName);
  if (!name.ok) return name;

  const access = validateAccess({
    role: "accountant",
    allUnits: true,
    unitIds: [],
    defaultUnitId: null,
    tenantUnitIds: input.tenantUnitIds,
    panelAccess: true,
    email: input.email,
    // O contador não usa o WhatsApp: pode existir só com e-mail (DD-20).
    phone: null,
    permissions: [],
  });
  if (!access.ok) return access;

  return ok({
    membership: {
      userId: input.accountantUserId,
      displayName: name.value,
      role: "accountant",
      status: "invited",
      allUnits: true,
      unitIds: [],
      defaultUnitId: null,
      panelAccess: true,
      permissions: [],
      invitedBy: input.inviterUserId,
      invitedAt: input.now,
    },
    audit: audit.value,
  });
}

/**
 * Reativação de um contador revogado: devolve o acesso à folha, então pede o aviso de novo e
 * registra o novo aceite (RF36.CA03).
 */
export function planAccountantReactivate(
  input: AccountantReactivateInput,
): Result<{ readonly audit: AccountantInvitePlan["audit"] }, DomainError> {
  const audit = acceptPayrollNotice(input);
  if (!audit.ok) return audit;
  return ok({ audit: audit.value });
}
