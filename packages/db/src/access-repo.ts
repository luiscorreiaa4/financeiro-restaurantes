import {
  ACCOUNTANT_PAYROLL_NOTICE_ACTION,
  type AccountantInvitePlan,
  type AccountantProfile,
  type MembershipStatus,
} from "@app/core";
import { and, asc, eq, inArray, isNull, max, type SQL, sql } from "drizzle-orm";
import { auditLog, memberships, membershipUnits, users } from "../schema";
import { type Database, type Transaction, withTenant } from "./client";
import { inviteNewContactIn } from "./member-directory";
import { assertContactUnchanged, ContactChangedError } from "./user-contact";
import { uuidv7 } from "./uuid";

/** Um contador na lista da empresa (RF36). */
export interface AccountantRecord {
  membershipId: string;
  userId: string;
  /** Nome que o dono deu no vínculo; o do usuário só quando o vínculo não tem (dado antigo). */
  name: string;
  email: string | null;
  /**
   * Escritório e CRC são da pessoa, valem em todas as empresas, e só vêm com o vínculo `active`:
   * num convite pendente, revelariam ao dono que o e-mail já tinha conta (RF36.Obs3).
   */
  office: string | null;
  crc: string | null;
  status: MembershipStatus;
  invitedAt: string | null;
  /** Último aceite do aviso de folha nesta empresa (RF36.CA03). */
  payrollNoticeAcceptedAt: string | null;
}

export interface AccessRepo {
  /**
   * Grava o vínculo do contador e o aceite do aviso de folha na auditoria, numa só transação.
   * `created: false` quando o usuário já tem vínculo nesta empresa (nada é duplicado).
   * `contact_changed`: o usuário não tem mais o `email` convidado e nada foi gravado.
   */
  inviteAccountant(
    tenantId: string,
    plan: AccountantInvitePlan,
    email: string,
    newUser?: boolean,
  ): Promise<{ created: boolean } | "contact_changed">;
  /** Só vínculos de contador desta empresa, por nome. */
  listAccountants(tenantId: string): Promise<AccountantRecord[]>;
  /** `null`: inexistente, de outra empresa ou de outro papel. */
  getAccountant(tenantId: string, membershipId: string): Promise<AccountantRecord | null>;
  /**
   * Contador revogado volta a `invited` e o novo aceite do aviso é gravado, na mesma transação e
   * com a linha travada: chamadas paralelas auditam uma vez. `unchanged`: não estava revogado.
   * `not_found`: não há vínculo de contador com este id, nesta empresa, da pessoa de `audit.target`.
   */
  reactivateAccountant(
    tenantId: string,
    membershipId: string,
    audit: AccountantInvitePlan["audit"],
  ): Promise<"reactivated" | "unchanged" | "not_found">;
}

/** `deactivated_at` preenchido é acesso retirado, qualquer que seja a situação gravada. */
function effectiveStatus(status: string, deactivatedAt: Date | null): MembershipStatus {
  return deactivatedAt === null ? (status as MembershipStatus) : "deactivated";
}

async function insertAudit(
  tx: Transaction,
  tenantId: string,
  audit: AccountantInvitePlan["audit"],
) {
  await tx.insert(auditLog).values({
    id: uuidv7(),
    tenantId,
    actorId: audit.actorId,
    action: audit.action,
    target: audit.target,
    metadata: audit.metadata,
  });
}

async function readAccountants(
  tx: Transaction,
  tenantId: string,
  only?: SQL,
): Promise<AccountantRecord[]> {
  const name = sql<string>`coalesce(${memberships.displayName}, ${users.name})`;
  const rows = await tx
    .select({
      membershipId: memberships.id,
      userId: memberships.userId,
      name,
      email: users.email,
      office: users.accountingOffice,
      crc: users.crc,
      status: memberships.status,
      deactivatedAt: memberships.deactivatedAt,
      invitedAt: memberships.invitedAt,
    })
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .where(and(eq(memberships.tenantId, tenantId), eq(memberships.role, "accountant"), only))
    .orderBy(asc(sql`lower(${name})`), asc(memberships.id));
  if (rows.length === 0) return [];

  const accepted = await tx
    .select({ userId: auditLog.target, at: max(auditLog.createdAt) })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.tenantId, tenantId),
        eq(auditLog.action, ACCOUNTANT_PAYROLL_NOTICE_ACTION),
        inArray(
          auditLog.target,
          rows.map((row) => row.userId),
        ),
      ),
    )
    .groupBy(auditLog.target);
  const acceptedAt = new Map(accepted.map((row) => [row.userId, row.at]));

  return rows.map((row) => {
    const status = effectiveStatus(row.status, row.deactivatedAt);
    const active = status === "active";
    return {
      membershipId: row.membershipId,
      userId: row.userId,
      name: row.name,
      email: row.email,
      office: active ? row.office : null,
      crc: active ? row.crc : null,
      status,
      invitedAt: row.invitedAt?.toISOString() ?? null,
      payrollNoticeAcceptedAt: acceptedAt.get(row.userId)?.toISOString() ?? null,
    };
  });
}

/** Adaptador do acesso de colaboradores: papel `app`, sempre dentro de `withTenant` (regra 2). */
export function createAccessRepo(db: Database): AccessRepo {
  return {
    async inviteAccountant(tenantId, plan, email, newUser) {
      const write = withTenant(db, tenantId, async (tx) => {
        const { membership, audit } = plan;
        const id = uuidv7();
        if (newUser) {
          await inviteNewContactIn(tx, tenantId, membership.userId, id, membership, email, null);
        } else {
          const inserted = await tx
            .insert(memberships)
            .values({
              id,
              tenantId,
              userId: membership.userId,
              role: membership.role,
              displayName: membership.displayName,
              status: membership.status,
              allUnits: membership.allUnits,
              defaultUnitId: membership.defaultUnitId,
              panelAccess: membership.panelAccess,
              permissions: membership.permissions,
              invitedBy: membership.invitedBy,
              invitedAt: membership.invitedAt,
            })
            .onConflictDoNothing()
            .returning({ id: memberships.id });
          const created = inserted[0];
          if (created === undefined) return { created: false };
        }
        await assertContactUnchanged(tx, membership.userId, { email });

        if (membership.unitIds.length > 0) {
          await tx.insert(membershipUnits).values(
            membership.unitIds.map((unitId) => ({
              id: uuidv7(),
              tenantId,
              membershipId: id,
              unitId,
            })),
          );
        }
        await insertAudit(tx, tenantId, audit);
        return { created: true };
      });
      return write.catch((error: unknown) => {
        if (error instanceof ContactChangedError) return "contact_changed" as const;
        throw error;
      });
    },

    listAccountants(tenantId) {
      return withTenant(db, tenantId, (tx) => readAccountants(tx, tenantId));
    },

    getAccountant(tenantId, membershipId) {
      return withTenant(db, tenantId, async (tx) => {
        const [record] = await readAccountants(tx, tenantId, eq(memberships.id, membershipId));
        return record ?? null;
      });
    },

    reactivateAccountant(tenantId, membershipId, audit) {
      return withTenant(db, tenantId, async (tx) => {
        const target = and(eq(memberships.tenantId, tenantId), eq(memberships.id, membershipId));
        // A situação fica fora do filtro: quem espera a trava relê a linha e cai em `unchanged`.
        const [row] = await tx
          .select({ status: memberships.status, deactivatedAt: memberships.deactivatedAt })
          .from(memberships)
          .where(
            and(target, eq(memberships.role, "accountant"), eq(memberships.userId, audit.target)),
          )
          .for("update");
        if (row === undefined) return "not_found";
        if (effectiveStatus(row.status, row.deactivatedAt) !== "deactivated") return "unchanged";
        await tx.update(memberships).set({ status: "invited", deactivatedAt: null }).where(target);
        await insertAudit(tx, tenantId, audit);
        return "reactivated";
      });
    },
  };
}

export interface AccountantProfileRepo {
  /** `null` para quem não tem nenhum vínculo de contador em vigor (convidado ou ativo). */
  readAccountantProfile(userId: string): Promise<AccountantProfile | null>;
  /** Grava na pessoa, já validado (`validateAccountantProfile`); vale em todas as empresas. */
  updateAccountantProfile(userId: string, profile: AccountantProfile): Promise<void>;
}

/**
 * Perfil do contador (DD-51): não pertence a uma empresa, então usa o papel `app_auth`, que
 * enxerga todos os usuários. O `userId` é o limite: vem sempre da sessão, nunca do corpo.
 */
export function createAccountantProfileRepo(authDb: Database): AccountantProfileRepo {
  return {
    async readAccountantProfile(userId) {
      const [row] = await authDb
        .select({ office: users.accountingOffice, crc: users.crc })
        .from(users)
        .innerJoin(memberships, eq(memberships.userId, users.id))
        .where(
          and(
            eq(users.id, userId),
            eq(memberships.role, "accountant"),
            inArray(memberships.status, ["active", "invited"]),
            isNull(memberships.deactivatedAt),
          ),
        )
        .limit(1);
      return row ?? null;
    },

    async updateAccountantProfile(userId, profile) {
      await authDb
        .update(users)
        .set({ accountingOffice: profile.office, crc: profile.crc, updatedAt: new Date() })
        .where(eq(users.id, userId));
    },
  };
}
