import {
  type AccountStatus,
  type AdditionalPermission,
  decideAccountAction,
  effectiveAccount,
  type PanelMembership,
  type RestrictionReason,
  type Role,
} from "@app/core";
import { and, asc, eq, inArray, isNull, ne, notExists, or, sql } from "drizzle-orm";
import { auditLog, memberships, membershipUnits, tenants, units } from "../schema";
import { type Database, type Transaction, withTenant } from "./client";
import { uuidv7 } from "./uuid";

/** Papéis que entram no painel mesmo sem `panel_access` (o Dono libera o painel só ao lançador). */
const PANEL_ROLES = ["owner", "manager", "accountant"];

export type PanelAccountMembership = PanelMembership & { limitedAccess?: true };

interface AccessProjection {
  status: AccountStatus;
  restrictionReason: RestrictionReason | null;
  canceledAt: string | null;
  trialStartedAt: string | null;
  trialEndsAt: string | null;
  contractWritable: boolean | null;
}

// O app_auth recebe o resultado da carência sem conhecer plano, preços ou vencimento de faturas.
const accessProjection = sql<AccessProjection | null>`panel_account_access(${memberships.id},${memberships.userId})`;
function panelAccess(
  p: AccessProjection | null,
  now: Date,
): { accountStatus: AccountStatus; limitedAccess?: true } {
  if (!p) return { accountStatus: "closed" };
  const account = effectiveAccount(
    {
      status: p.status,
      restrictionReason: p.restrictionReason,
      canceledAt: p.canceledAt === null ? null : new Date(p.canceledAt),
      billing: {
        kind: "trial",
        trialStartedAt: p.trialStartedAt === null ? null : new Date(p.trialStartedAt),
        trialEndsAt: p.trialEndsAt === null ? null : new Date(p.trialEndsAt),
      },
    },
    now,
  );
  if (account.status === "closed") return { accountStatus: "closed" };
  if (account.status === "canceled") {
    const ordinary = decideAccountAction(account, { kind: "owner_no_unit" }, "full_export");
    return ordinary.allowed
      ? { accountStatus: "canceled" }
      : { accountStatus: "canceled", limitedAccess: true };
  }
  if (p.contractWritable !== null) {
    const recognized =
      p.restrictionReason === "trial_expired" ||
      p.restrictionReason === "overdue" ||
      (p.status === "active" && p.restrictionReason === null);
    return { accountStatus: recognized && p.contractWritable ? "active" : "read_only" };
  }
  return { accountStatus: account.status };
}

export interface PanelAccessStore {
  /**
   * Vínculos do usuário que podem servir ao painel (ativos ou convidados, não desativados, com
   * painel), de todas as empresas, já com as unidades ativas acessíveis. A situação da empresa vem
   * junto: quem decide se ela serve é `resolvePanelContext` (DD-31).
   */
  listPanelMemberships(userId: string): Promise<PanelAccountMembership[]>;
  /**
   * CONVIDADO vira ATIVO na primeira entrada no painel naquela empresa (RF05.R8, DD-51). Só muda o
   * vínculo com este id, desta empresa, deste usuário, ainda `invited` e sem `deactivated_at`.
   * `true` só se mudou a linha, e aí grava a auditoria na mesma transação: chamadas repetidas ou
   * paralelas auditam uma vez.
   */
  activateInvited(input: InvitedMembershipRef): Promise<boolean>;
}

export interface InvitedMembershipRef {
  tenantId: string;
  membershipId: string;
  userId: string;
}

/**
 * Lê com o papel `app_auth` (sem `app.tenant_id`): só `memberships`, `membership_units` e as colunas
 * liberadas de `tenants` (id, name, status na migration 0017; cnpj na 0031) e `units` (id,
 * tenant_id, status). O `app_auth` enxerga todas as empresas: o filtro por `userId` é o que limita.
 */
export async function loadPanelMemberships(
  db: Database,
  userId: string,
  clock: { now(): Date } = { now: () => new Date() },
): Promise<PanelAccountMembership[]> {
  const now = clock.now();
  const rows = await db
    .select({
      membershipId: memberships.id,
      tenantId: memberships.tenantId,
      tenantName: tenants.name,
      tenantCnpj: tenants.cnpj,
      access: accessProjection,
      status: memberships.status,
      role: memberships.role,
      permissions: memberships.permissions,
      panelAccess: memberships.panelAccess,
      allUnits: memberships.allUnits,
      defaultUnitId: memberships.defaultUnitId,
      preferredAt: memberships.preferredAt,
      createdAt: memberships.createdAt,
    })
    .from(memberships)
    .innerJoin(tenants, eq(tenants.id, memberships.tenantId))
    .where(
      and(
        eq(memberships.userId, userId),
        inArray(memberships.status, ["active", "invited"]),
        isNull(memberships.deactivatedAt),
        or(eq(memberships.panelAccess, true), inArray(memberships.role, PANEL_ROLES)),
      ),
    );
  if (rows.length === 0) return [];

  const tenantIds = [...new Set(rows.map((r) => r.tenantId))];
  const activeUnits = await db
    .select({ id: units.id, tenantId: units.tenantId })
    .from(units)
    .where(and(inArray(units.tenantId, tenantIds), eq(units.status, "active")));
  const links = await db
    .select({ membershipId: membershipUnits.membershipId, unitId: membershipUnits.unitId })
    .from(membershipUnits)
    .where(
      inArray(
        membershipUnits.membershipId,
        rows.map((r) => r.membershipId),
      ),
    );

  const activeByTenant = new Map<string, string[]>();
  for (const u of activeUnits) {
    const list = activeByTenant.get(u.tenantId) ?? [];
    list.push(u.id);
    activeByTenant.set(u.tenantId, list);
  }
  const linkedByMembership = new Map<string, Set<string>>();
  for (const l of links) {
    const set = linkedByMembership.get(l.membershipId) ?? new Set<string>();
    set.add(l.unitId);
    linkedByMembership.set(l.membershipId, set);
  }

  return rows.map((r) => {
    const active = activeByTenant.get(r.tenantId) ?? [];
    const linked = linkedByMembership.get(r.membershipId);
    const unitIds = r.allUnits ? active : active.filter((id) => linked?.has(id) === true);
    return {
      membershipId: r.membershipId,
      tenantId: r.tenantId,
      tenantName: r.tenantName,
      tenantCnpj: r.tenantCnpj,
      ...panelAccess(r.access, now),
      status: r.status as PanelMembership["status"],
      role: r.role as Role,
      permissions: r.permissions as AdditionalPermission[],
      panelAccess: r.panelAccess,
      allUnits: r.allUnits,
      unitIds,
      defaultUnitId: r.defaultUnitId,
      preferredAt: r.preferredAt,
      createdAt: r.createdAt,
    };
  });
}

/**
 * Existe algum vínculo ativo do usuário, de qualquer papel (`status = 'active'` e sem
 * `deactivated_at`). Lê só `memberships`, pelo `app_auth` (DD-33, A4 ordem 3).
 */
export async function hasAnyActiveMembership(db: Database, userId: string): Promise<boolean> {
  const rows = await db
    .select({ id: memberships.id })
    .from(memberships)
    .where(
      and(
        eq(memberships.userId, userId),
        eq(memberships.status, "active"),
        isNull(memberships.deactivatedAt),
      ),
    )
    .limit(1);
  return rows.length > 0;
}

/** Unidade inativa que o dono pode reativar no acesso restrito (F6a, DD-33). */
export interface OwnedInactiveUnit {
  limitedAccess?: true;
  id: string;
  tenantId: string;
  tenantName: string;
  accountStatus: AccountStatus;
}

/** Empresa do dono sem nenhuma unidade ativa, com o vínculo que dá a autoridade (RF37, DD-55). */
export interface OwnedCompany {
  membershipId: string;
  tenantId: string;
  tenantName: string;
  accountStatus: Exclude<AccountStatus, "closed">;
}

export interface OwnedUnitsStore {
  /**
   * Empresas não encerradas, sem unidade ativa, em que o usuário tem vínculo ativo de dono. Só
   * localiza o alvo: quem lê ou grava reautoriza na própria transação.
   */
  ownedCompanies(userId: string): Promise<OwnedCompany[]>;
  /**
   * Unidades inativas de empresas em que o usuário é dono ativo, não encerradas e SEM nenhuma
   * unidade ativa. O nome da unidade não é legível pelo `app_auth` (GRANT só de id, tenant_id e
   * status): quem precisa dele lê pelo papel `app`, dentro de `withTenant`.
   */
  ownedInactiveUnits(userId: string): Promise<OwnedInactiveUnit[]>;
}

/** Lê com o papel `app_auth`: `memberships`, `tenants` (id, name, status) e `units` (id, tenant_id, status). */
export async function loadOwnedInactiveUnits(
  db: Database,
  userId: string,
): Promise<OwnedInactiveUnit[]> {
  const now = new Date();
  const owned = await db
    .select({
      tenantId: memberships.tenantId,
      tenantName: tenants.name,
      access: accessProjection,
    })
    .from(memberships)
    .innerJoin(tenants, eq(tenants.id, memberships.tenantId))
    .where(
      and(
        eq(memberships.userId, userId),
        eq(memberships.role, "owner"),
        eq(memberships.status, "active"),
        isNull(memberships.deactivatedAt),
        ne(tenants.status, "closed"),
      ),
    );
  if (owned.length === 0) return [];
  const rows = await db
    .select({ id: units.id, tenantId: units.tenantId, status: units.status })
    .from(units)
    .where(
      inArray(
        units.tenantId,
        owned.map((o) => o.tenantId),
      ),
    );
  const hasActive = new Set(rows.filter((u) => u.status === "active").map((u) => u.tenantId));
  const byTenant = new Map(owned.map((o) => [o.tenantId, o]));
  const result: OwnedInactiveUnit[] = [];
  for (const u of rows) {
    const company = byTenant.get(u.tenantId);
    if (u.status === "active" || hasActive.has(u.tenantId) || company === undefined) continue;
    result.push({
      id: u.id,
      tenantId: u.tenantId,
      tenantName: company.tenantName,
      ...panelAccess(company.access, now),
    });
  }
  return result;
}

/** Lê com o papel `app_auth`, que enxerga todas as empresas: o filtro por `userId` é o que limita. */
async function loadOwnedCompanies(db: Database, userId: string): Promise<OwnedCompany[]> {
  const now = new Date();
  const rows = await db
    .select({
      membershipId: memberships.id,
      tenantId: memberships.tenantId,
      tenantName: tenants.name,
      access: accessProjection,
    })
    .from(memberships)
    .innerJoin(tenants, eq(tenants.id, memberships.tenantId))
    .where(
      and(
        eq(memberships.userId, userId),
        eq(memberships.role, "owner"),
        eq(memberships.status, "active"),
        isNull(memberships.deactivatedAt),
        ne(tenants.status, "closed"),
        notExists(
          db
            .select({ id: units.id })
            .from(units)
            .where(and(eq(units.tenantId, memberships.tenantId), eq(units.status, "active"))),
        ),
      ),
    )
    .orderBy(asc(tenants.name), asc(memberships.id));
  return rows.flatMap(({ access, ...company }) => {
    const { accountStatus } = panelAccess(access, now);
    return accountStatus === "closed" ? [] : [{ ...company, accountStatus }];
  });
}

export function createOwnedUnitsStore(db: Database): OwnedUnitsStore {
  return {
    ownedCompanies: (userId) => loadOwnedCompanies(db, userId),
    ownedInactiveUnits: (userId) => loadOwnedInactiveUnits(db, userId),
  };
}

/** Grava pelo papel `app`, sob RLS (regra 2): o `app_auth` não altera `memberships`. */
async function activateInvitedMembership(
  appDb: Database,
  { tenantId, membershipId, userId }: InvitedMembershipRef,
): Promise<boolean> {
  return withTenant(appDb, tenantId, async (tx) => {
    // `status = 'invited'` no próprio UPDATE: a segunda transação espera a trava da linha,
    // reavalia a condição e não muda nada.
    const changed = await tx
      .update(memberships)
      .set({ status: "active" })
      .where(
        and(
          eq(memberships.id, membershipId),
          eq(memberships.tenantId, tenantId),
          eq(memberships.userId, userId),
          eq(memberships.status, "invited"),
          isNull(memberships.deactivatedAt),
        ),
      )
      .returning({ id: memberships.id });
    if (changed.length === 0) return false;
    await tx.insert(auditLog).values({
      id: uuidv7(),
      tenantId,
      actorId: userId,
      action: "member.activated_by_panel",
      target: membershipId,
      metadata: {},
    });
    return true;
  });
}

/** `authDb` (papel `app_auth`) lê os vínculos; `appDb` (papel `app`) ativa o convidado. */
export function createPanelAccessStore(
  authDb: Database,
  appDb: Database,
  clock?: { now(): Date },
): PanelAccessStore {
  return {
    listPanelMemberships: (userId) => loadPanelMemberships(authDb, userId, clock),
    activateInvited: (input) => activateInvitedMembership(appDb, input),
  };
}

export interface TenantUnitsReader {
  /** Unidades ativas da empresa da transação, por nome. Só leitura; roda dentro de `withTenant`. */
  listActiveUnits(tx: Transaction): Promise<{ id: string; name: string }[]>;
}

export function createTenantUnitsReader(): TenantUnitsReader {
  return {
    async listActiveUnits(tx) {
      return tx
        .select({ id: units.id, name: units.name })
        .from(units)
        .where(eq(units.status, "active"))
        .orderBy(asc(units.name));
    },
  };
}
