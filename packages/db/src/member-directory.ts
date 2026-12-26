import type { AccountantInvitePlan, MembershipDraft } from "@app/core";
import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import { memberships, users } from "../schema";
import { revokeUserAccess } from "./auth-store";
import type { Database, Transaction } from "./client";
import { uuidv7 } from "./uuid";

/**
 * Usuários globais para o cadastro de colaboradores (F6b, RF05). Roda com o papel `app_auth`,
 * que enxerga `users` e `memberships` de todas as empresas. Por isso nada aqui devolve nome nem
 * dado de outra empresa: só ids e o e-mail do usuário.
 */
export interface MemberDirectory {
  /** Candidatos com e sem o 9º dígito (`normalizeBrazilianPhone`). */
  findUserByPhone(
    candidates: readonly string[],
  ): Promise<{ id: string; email: string | null } | null>;
  findUserIdByEmail(email: string): Promise<string | null>;
  createUser(user: { name: string; phoneE164: string; email: string | null }): Promise<string>;
  /** Usuário só com e-mail, sem celular (o contador, DD-20). E-mail repetido: erro 23505. */
  createEmailUser(user: { name: string; email: string }): Promise<string>;
  /** Existe vínculo do usuário em OUTRA empresa que não `tenantId` (aviso `phone_shared`). */
  hasMembershipElsewhere(userId: string, tenantId: string): Promise<boolean>;
  /**
   * Troca celular e e-mail. E-mail diferente do gravado (ou apagado) derruba, na mesma transação,
   * sessões, senha e links de recuperação, e marca o e-mail como não verificado: quem controlava o
   * e-mail antigo não fica com a conta do novo (DD-51 i). `shared`: o usuário tem vínculo fora de
   * `tenantId` (conferido com a linha travada) e nada foi gravado.
   */
  updateUserContact(
    userId: string,
    contact: { phoneE164?: string; email?: string | null },
    tenantId: string,
  ): Promise<"updated" | "shared">;
}

export function createMemberDirectory(db: Database): MemberDirectory {
  async function membershipElsewhere(
    executor: Database | Transaction,
    userId: string,
    tenantId: string,
  ): Promise<boolean> {
    const [row] = await executor
      .select({ id: memberships.id })
      .from(memberships)
      .where(and(eq(memberships.userId, userId), ne(memberships.tenantId, tenantId)))
      .limit(1);
    return row !== undefined;
  }

  async function insertUser(user: {
    name: string;
    phoneE164: string | null;
    email: string | null;
  }): Promise<string> {
    const [row] = await db
      .insert(users)
      .values({
        id: uuidv7(),
        name: user.name,
        phoneE164: user.phoneE164,
        email: user.email === null ? null : user.email.trim().toLowerCase(),
      })
      .returning({ id: users.id });
    if (!row) throw new Error("insert de usuário sem retorno");
    return row.id;
  }

  return {
    async findUserByPhone(candidates) {
      if (candidates.length === 0) return null;
      const [row] = await db
        .select({ id: users.id, email: users.email })
        .from(users)
        .where(inArray(users.phoneE164, [...candidates]))
        .orderBy(asc(users.createdAt), asc(users.id))
        .limit(1);
      return row ?? null;
    },

    async findUserIdByEmail(email) {
      const [row] = await db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.email, email.trim().toLowerCase()))
        .limit(1);
      return row?.id ?? null;
    },

    createUser: (user) => insertUser(user),

    createEmailUser: (user) => insertUser({ ...user, phoneE164: null }),

    hasMembershipElsewhere: (userId, tenantId) => membershipElsewhere(db, userId, tenantId),

    async updateUserContact(userId, contact, tenantId) {
      const set: { phoneE164?: string; email?: string | null; updatedAt: Date } = {
        updatedAt: new Date(),
      };
      if (contact.phoneE164 !== undefined) set.phoneE164 = contact.phoneE164;
      if (contact.email !== undefined) {
        set.email = contact.email === null ? null : contact.email.trim().toLowerCase();
      }
      if (set.phoneE164 === undefined && set.email === undefined) return "updated";
      return db.transaction(async (tx) => {
        // A trava segura até o fim desta troca o login em andamento (`confirmEmailUnchanged`) e
        // o vínculo novo em outra empresa (`assertContactUnchanged`).
        const [current] = await tx
          .select({ email: users.email })
          .from(users)
          .where(eq(users.id, userId))
          .for("update");
        if (current === undefined) return "updated";
        if (await membershipElsewhere(tx, userId, tenantId)) return "shared";
        const emailChanged =
          set.email !== undefined && set.email !== (current.email?.toLowerCase() ?? null);
        await tx
          .update(users)
          .set(emailChanged ? { ...set, emailVerified: false } : set)
          .where(eq(users.id, userId));
        if (emailChanged) await revokeUserAccess(tx, userId);
        return "updated";
      });
    },
  };
}

/** Só para usuário novo. A função cria também o vínculo, sem devolver dados globais. */
export async function inviteNewContactIn(
  tx: Transaction,
  tenantId: string,
  userId: string,
  id: string,
  m: MembershipDraft | AccountantInvitePlan["membership"],
  email: string | null,
  phone: string | null,
) {
  await tx.execute(
    sql`select invite_new_contact(${tenantId},${m.invitedBy},${userId},${id},${m.displayName},${email},${phone},${m.role},${m.allUnits},${m.panelAccess},${m.defaultUnitId},${JSON.stringify(m.permissions)}::jsonb,${m.invitedAt.toISOString()}::timestamptz)`,
  );
}

/** A primeira chamada trava a identidade durante todo o plano da edição. */
export async function memberContactIn(
  tx: Transaction,
  tenantId: string,
  actorId: string,
  id: string,
  userId: string,
  change?: { phone: string | null; email: string | null },
) {
  const {
    rows: [row],
  } = await tx.execute<{ exclusive: boolean }>(
    sql`select change_member_contact(${tenantId},${actorId},${id},${userId},${change?.phone ?? null},${change?.email ?? null},${change === undefined}) as exclusive`,
  );
  return row?.exclusive === true;
}
