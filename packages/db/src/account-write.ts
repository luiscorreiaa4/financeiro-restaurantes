import {
  type AccountAuthority,
  type AccountIntent,
  type Actor,
  type AdditionalPermission,
  can,
  countPlanUsage,
  decideAccountAction,
  effectiveAccount,
  type MembershipStatus,
  PLAN_CATALOG,
  type PlanCatalog,
  type PlanExcess,
  type PlanUsage,
  planExcess,
  type Role,
} from "@app/core";
import { and, eq, isNull, sql } from "drizzle-orm";
import { memberships, membershipUnits, units } from "../schema";
import type { Transaction } from "./client";
import { AccountAccessError, lockAccount } from "./subscription-repo";

/** O adaptador escolhe a origem. Identidade da sessão/worker, nunca papel vindo da requisição. */
export type AccountWriter =
  | { kind: "panel" | "channel"; membershipId: string; userId: string; unitId: string }
  | { kind: "owner_no_unit"; membershipId: string; userId: string }
  | Extract<AccountAuthority, { kind: "system" }>;

export async function accountAuthorityIn(
  tx: Transaction,
  tenantId: string,
  identity: AccountWriter,
): Promise<AccountAuthority> {
  if (identity.kind === "system") return identity;
  const [m] = await tx
    .select({
      role: memberships.role,
      permissions: memberships.permissions,
      panelAccess: memberships.panelAccess,
      allUnits: memberships.allUnits,
    })
    .from(memberships)
    .where(
      and(
        eq(memberships.tenantId, tenantId),
        eq(memberships.id, identity.membershipId),
        eq(memberships.userId, identity.userId),
        eq(memberships.status, "active"),
        isNull(memberships.deactivatedAt),
      ),
    )
    .for("share");
  if (!m) throw new AccountAccessError("forbidden");
  const active = await tx
    .select({ id: units.id })
    .from(units)
    .where(and(eq(units.tenantId, tenantId), eq(units.status, "active")))
    .orderBy(units.id)
    .for("share");
  if (identity.kind === "owner_no_unit") {
    if (m.role !== "owner" || active.length !== 0) throw new AccountAccessError("forbidden");
    return { kind: "owner_no_unit" };
  }
  const links = m.allUnits
    ? null
    : await tx
        .select({ id: membershipUnits.unitId })
        .from(membershipUnits)
        .where(
          and(
            eq(membershipUnits.tenantId, tenantId),
            eq(membershipUnits.membershipId, identity.membershipId),
          ),
        )
        .orderBy(membershipUnits.unitId)
        .for("share");
  const activeIds = active
    .filter((u) => !links || links.some((link) => link.id === u.id))
    .map((u) => u.id);
  const actor: Actor = {
    role: m.role as Role,
    permissions: m.permissions as AdditionalPermission[],
    panelAccess: m.panelAccess,
    units: m.allUnits ? "all" : activeIds,
  };
  if (
    !activeIds.length ||
    (identity.unitId === "all" ? !m.allUnits : !activeIds.includes(identity.unitId)) ||
    (identity.kind === "panel" && !can(actor, "panel:access"))
  )
    throw new AccountAccessError("forbidden");
  return actor;
}

/** Não substitui can(ação), titularidade, capacidade ou validação do recurso na mesma transação. */
export async function assertWritableIn(
  tx: Transaction,
  tenantId: string,
  actor: AccountWriter,
  intent: AccountIntent,
  clock: { now(): Date },
  expected?: Actor,
): Promise<void> {
  const snapshot = await lockAccount(tx, tenantId);
  const authority = await accountAuthorityIn(tx, tenantId, actor);
  // A autorização antecipada só continua válida com o mesmo papel e recorte.
  if (
    expected &&
    ("kind" in authority ||
      expected.role !== authority.role ||
      expected.panelAccess !== authority.panelAccess ||
      !sameSet(expected.permissions, authority.permissions) ||
      !sameSet(expected.units, authority.units))
  )
    throw new AccountAccessError("forbidden");
  const decision = decideAccountAction(effectiveAccount(snapshot, clock.now()), authority, intent);
  if (!decision.allowed) throw new AccountAccessError(decision.reason);
}

function sameSet(a: readonly string[] | "all", b: readonly string[] | "all") {
  if (a === "all" || b === "all") return a === b;
  return a.length === b.length && a.every((item) => b.includes(item));
}

export async function usageIn(tx: Transaction, tenantId: string) {
  const locations = await tx
    .select({ id: units.id, status: units.status })
    .from(units)
    .where(eq(units.tenantId, tenantId));
  const members = await tx
    .select({ id: memberships.id, status: memberships.status, role: memberships.role })
    .from(memberships)
    .where(eq(memberships.tenantId, tenantId));
  return countPlanUsage(
    locations as Parameters<typeof countPlanUsage>[0],
    members as { id: string; status: MembershipStatus; role: Role }[],
  );
}

export type CapacityDecision = PlanExcess & { allowed: boolean };
export class PlanCapacityError extends Error {
  constructor(readonly excess: PlanExcess) {
    super("plan_limits_exceeded");
  }
}

/** Sob a trava da assinatura. Um teto ainda não definido em P03 não restringe a dimensão. */
export async function checkCapacityIn(
  tx: Transaction,
  tenantId: string,
  delta: Partial<PlanUsage>,
  catalog: PlanCatalog = PLAN_CATALOG,
): Promise<CapacityDecision> {
  const { billing } = await lockAccount(tx, tenantId);
  if (billing.kind === "unresolved") throw new AccountAccessError("inconsistent");
  const terms = catalog.plans[billing.kind === "contract" ? billing.plan : "trial"];
  const usage = await usageIn(tx, tenantId);
  const activeUnits = usage.activeUnits + (delta.activeUnits ?? 0);
  const countedUsers = usage.countedUsers + (delta.countedUsers ?? 0);
  const excess = planExcess(
    { activeUnits, countedUsers },
    {
      maxUnits: terms.maxUnits ?? activeUnits,
      maxUsers: terms.maxUsers ?? countedUsers,
      contractedUnits: billing.kind === "contract" ? billing.contractedUnits : activeUnits,
    },
  );
  // Um excesso legado não impede ajustes que não o aumentam.
  const excessUnits = activeUnits > usage.activeUnits ? excess.excessUnits : 0;
  const excessUsers = countedUsers > usage.countedUsers ? excess.excessUsers : 0;
  return { allowed: excessUnits === 0 && excessUsers === 0, excessUnits, excessUsers };
}

export async function requireCapacityIn(
  tx: Transaction,
  tenantId: string,
  delta: Partial<PlanUsage>,
  catalog?: PlanCatalog,
) {
  const { allowed, ...excess } = await checkCapacityIn(tx, tenantId, delta, catalog);
  if (!allowed) throw new PlanCapacityError(excess);
}

export class PanelSessionExpired extends Error {}

/** Após lockAccount e accountAuthorityIn. Mantém a sessão exata até o commit,
 * sem impedir o próprio comando autorizado de encerrá-la. */
export async function assertPanelSessionIn(
  tx: Transaction,
  tenantId: string,
  identity: { membershipId: string; userId: string },
  sessionId: string,
  clock: { now(): Date },
) {
  const {
    rows: [row],
  } = await tx.execute<{ expiry: string | null }>(
    sql`select lock_panel_session(${tenantId},${identity.membershipId},${identity.userId},${sessionId}) as expiry`,
  );
  const expiry = row?.expiry ? new Date(row.expiry) : null;
  if (!expiry || !(expiry > clock.now())) throw new PanelSessionExpired();
  return expiry;
}
