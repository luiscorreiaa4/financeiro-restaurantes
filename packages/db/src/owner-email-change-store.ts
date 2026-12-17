import { EMAIL_CHANGE, type IdentityMethod } from "@app/core";
import { and, eq, gt, isNull, lt, ne, sql } from "drizzle-orm";
import { memberships, ownerEmailChanges, tenants, users } from "../schema";
import { revokeSessionsAndResetLinks } from "./auth-store";
import type { Database, Transaction } from "./client";
import { createInternalAuditStore } from "./internal-audit-store";
import { isUuid } from "./uuid";

export type OwnerEmailRequestResult =
  | { kind: "requested"; changeId: string; expiresAt: Date }
  | { kind: "tenant_not_found" }
  | { kind: "not_owner" }
  | { kind: "email_in_use" }
  | { kind: "same_email" }
  | { kind: "staff_email" };

export type OwnerEmailConfirmResult =
  | { kind: "confirmed"; confirmedAt: Date; previousEmail: string | null; newEmail: string }
  | { kind: "invalid_code" }
  | { kind: "too_many_attempts" }
  | { kind: "expired" }
  | { kind: "not_found" }
  | { kind: "not_owner" }
  | { kind: "email_in_use" }
  | { kind: "staff_email" };

type SwapResult =
  | { kind: "ok"; previousEmail: string | null }
  | { kind: "not_owner" }
  | { kind: "email_in_use" };

/** Desfaz a transação do papel interno devolvendo um desfecho (a reserva do pedido volta). */
class Rollback extends Error {
  constructor(readonly result: OwnerEmailConfirmResult) {
    super("rollback");
    this.name = "Rollback";
  }
}

function isUniqueViolation(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current != null; depth += 1) {
    if ((current as { code?: unknown }).code === "23505") return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/** `now()` da transação não serve para vencimento: a espera por uma trava o deixaria velho. */
const clockNow = sql`clock_timestamp()`;

/** Pedido ainda utilizável: não confirmado, com tentativas sobrando e dentro do prazo. */
const stillPending = (changeId: string, tenantId: string) =>
  and(
    eq(ownerEmailChanges.id, changeId),
    eq(ownerEmailChanges.tenantId, tenantId),
    isNull(ownerEmailChanges.confirmedAt),
    lt(ownerEmailChanges.attempts, EMAIL_CHANGE.maxAttempts),
    gt(ownerEmailChanges.expiresAt, clockNow),
  );

/**
 * Troca do e-mail do dono pelo suporte (RF03.Obs2 e Obs3, C12, C19). O pedido e o código (só o
 * hash) vivem em `owner_email_changes`, pelo papel `app_internal`, que também grava a trilha na
 * mesma transação. A troca de `users.email` e a queda das sessões rodam pelo papel `app_auth`,
 * numa transação só (a mesma troca da F6b): nunca há e-mail novo com sessão velha viva.
 *
 * Ordem da confirmação, e o que acontece se um passo falhar:
 *  1. (internal) UPDATE condicional reserva o pedido (`confirmed_at`): quem perde a corrida
 *     encontra 0 linhas e responde 404. A linha fica travada até o fim.
 *  2. (auth) troca o e-mail e apaga sessões e links de recuperação, e comita. Se falhar, nada
 *     mudou: a reserva é desfeita e o código segue valendo.
 *  3. (internal) o COMMIT da reserva e da trilha. Se falhar, o e-mail JÁ trocou (e as sessões
 *     caíram), mas a reserva e a trilha voltam: o mesmo código, repetido dentro dos 15 minutos,
 *     refaz a troca (idempotente: o e-mail já é o novo; só o novo endereço é avisado) e grava a
 *     trilha.
 * A trilha entra logo depois da reserva e ANTES da troca, na transação interna: se a troca falhar
 * (ou der `not_owner`/`email_in_use`), o rollback desfaz a trilha junto ("sem trilha, sem escrita").
 */
export function createOwnerEmailChangeStore(deps: { internal: Database; auth: Database }) {
  const { internal, auth } = deps;

  /** Estado do pedido lido agora, já com a regra: `null` = ainda utilizável. */
  async function whyUnusable(
    tx: Transaction,
    changeId: string,
    tenantId: string,
  ): Promise<OwnerEmailConfirmResult | null> {
    const [row] = await tx
      .select({
        confirmedAt: ownerEmailChanges.confirmedAt,
        attempts: ownerEmailChanges.attempts,
        expired: sql<boolean>`${ownerEmailChanges.expiresAt} <= clock_timestamp()`,
      })
      .from(ownerEmailChanges)
      .where(and(eq(ownerEmailChanges.id, changeId), eq(ownerEmailChanges.tenantId, tenantId)));
    if (!row || row.confirmedAt !== null) return { kind: "not_found" };
    // Antes do vencimento: o pedido que morre na 3ª tentativa continua respondendo 429.
    if (row.attempts >= EMAIL_CHANGE.maxAttempts) return { kind: "too_many_attempts" };
    if (row.expired) return { kind: "expired" };
    return null;
  }

  async function swapEmail(input: {
    tenantId: string;
    userId: string;
    newEmail: string;
  }): Promise<SwapResult> {
    try {
      return await auth.transaction(async (tx): Promise<SwapResult> => {
        // A trava segura até o fim da troca um login em andamento (`confirmEmailUnchanged`).
        const [current] = await tx
          .select({ email: users.email })
          .from(users)
          .where(eq(users.id, input.userId))
          .for("update");
        if (!current) return { kind: "not_owner" };
        const [owner] = await tx
          .select({ id: memberships.id })
          .from(memberships)
          .where(
            and(
              eq(memberships.tenantId, input.tenantId),
              eq(memberships.userId, input.userId),
              eq(memberships.role, "owner"),
              eq(memberships.status, "active"),
            ),
          )
          .limit(1);
        if (!owner) return { kind: "not_owner" };
        // O código chegou ao e-mail novo e foi ditado pelo dono: o endereço está provado.
        await tx
          .update(users)
          .set({ email: input.newEmail, emailVerified: true, updatedAt: sql`now()` })
          .where(eq(users.id, input.userId));
        // Na MESMA transação do e-mail; a senha (`accounts`) fica (C12).
        await revokeSessionsAndResetLinks(tx, input.userId);
        // Repetição depois de um commit interno que falhou: o e-mail já é o novo, então não há
        // "antigo" a avisar (nunca avisar o endereço novo como se fosse o que saiu).
        const already = current.email?.toLowerCase() === input.newEmail;
        return { kind: "ok", previousEmail: already ? null : current.email };
      });
    } catch (error) {
      if (isUniqueViolation(error)) return { kind: "email_in_use" };
      throw error;
    }
  }

  return {
    /** Abre o pedido e invalida o anterior do mesmo usuário; a trilha entra na mesma transação. */
    async request(input: {
      changeId: string;
      tenantId: string;
      userId: string;
      newEmail: string;
      codeHash: string;
      identityMethod: IdentityMethod;
      identityNote: string;
      actorUserId: string;
      /** E-mail da equipe do produto (`INTERNAL_STAFF_EMAILS`): não troca por aqui (M3). */
      isStaffEmail: (email: string) => boolean;
    }): Promise<OwnerEmailRequestResult> {
      if (!isUuid(input.tenantId) || !isUuid(input.userId)) {
        return { kind: isUuid(input.tenantId) ? "not_owner" : "tenant_not_found" };
      }
      return internal.transaction(async (tx): Promise<OwnerEmailRequestResult> => {
        const [tenant] = await tx
          .select({ id: tenants.id })
          .from(tenants)
          .where(eq(tenants.id, input.tenantId));
        if (!tenant) return { kind: "tenant_not_found" };
        const [owner] = await tx
          .select({ email: users.email })
          .from(memberships)
          .innerJoin(users, eq(users.id, memberships.userId))
          .where(
            and(
              eq(memberships.tenantId, input.tenantId),
              eq(memberships.userId, input.userId),
              eq(memberships.role, "owner"),
              eq(memberships.status, "active"),
            ),
          );
        if (!owner) return { kind: "not_owner" };
        // Nem para um e-mail da equipe, nem de um usuário da equipe: sem gravar, sem código, sem trilha.
        if (
          input.isStaffEmail(input.newEmail) ||
          (owner.email !== null && input.isStaffEmail(owner.email))
        ) {
          return { kind: "staff_email" };
        }
        if (owner.email?.toLowerCase() === input.newEmail) return { kind: "same_email" };
        const [holder] = await tx
          .select({ id: users.id })
          .from(users)
          .where(and(eq(users.email, input.newEmail), ne(users.id, input.userId)))
          .limit(1);
        if (holder) return { kind: "email_in_use" };

        // Serializa os pedidos do mesmo usuário: só um fica válido.
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtext(${`owner-email:${input.userId}`}))`,
        );
        await tx
          .update(ownerEmailChanges)
          .set({ expiresAt: sql`now()` })
          .where(
            and(
              eq(ownerEmailChanges.userId, input.userId),
              isNull(ownerEmailChanges.confirmedAt),
              gt(ownerEmailChanges.expiresAt, clockNow),
            ),
          );
        const [created] = await tx
          .insert(ownerEmailChanges)
          .values({
            id: input.changeId,
            tenantId: input.tenantId,
            userId: input.userId,
            newEmail: input.newEmail,
            codeHash: input.codeHash,
            identityMethod: input.identityMethod,
            identityNote: input.identityNote,
            requestedBy: input.actorUserId,
            // `created_at` é o `now()` desta transação: o CHECK de 15 minutos fecha na borda.
            expiresAt: sql`now() + interval '${sql.raw(String(EMAIL_CHANGE.ttlMs / 1000))} seconds'`,
          })
          .returning({ expiresAt: ownerEmailChanges.expiresAt });
        if (!created) throw new Error("insert do pedido de troca de e-mail sem retorno");
        await createInternalAuditStore(tx).record({
          actorUserId: input.actorUserId,
          action: "owner_email.request",
          tenantId: input.tenantId,
          target: input.userId,
          metadata: { identityMethod: input.identityMethod, changeId: input.changeId },
        });
        return { kind: "requested", changeId: input.changeId, expiresAt: created.expiresAt };
      });
    },

    /** Marca o pedido como sem uso (o código não chegou ao e-mail novo). */
    async expire(changeId: string): Promise<void> {
      await internal
        .update(ownerEmailChanges)
        .set({ expiresAt: sql`now()` })
        .where(
          and(
            eq(ownerEmailChanges.id, changeId),
            isNull(ownerEmailChanges.confirmedAt),
            gt(ownerEmailChanges.expiresAt, clockNow),
          ),
        );
    },

    /**
     * `matches` compara o código digitado com o hash guardado, em tempo constante (quem chama é
     * dono do segredo do HMAC). O código nunca entra aqui.
     */
    async confirm(input: {
      tenantId: string;
      changeId: string;
      actorUserId: string;
      matches: (codeHash: string) => boolean;
      /** A lista da equipe pode ter mudado entre o pedido e a confirmação. */
      isStaffEmail: (email: string) => boolean;
    }): Promise<OwnerEmailConfirmResult> {
      if (!isUuid(input.tenantId) || !isUuid(input.changeId)) return { kind: "not_found" };
      try {
        return await internal.transaction(async (tx): Promise<OwnerEmailConfirmResult> => {
          const [row] = await tx
            .select({
              userId: ownerEmailChanges.userId,
              codeHash: ownerEmailChanges.codeHash,
              identityMethod: ownerEmailChanges.identityMethod,
            })
            .from(ownerEmailChanges)
            .where(
              and(
                eq(ownerEmailChanges.id, input.changeId),
                eq(ownerEmailChanges.tenantId, input.tenantId),
              ),
            );
          const early = await whyUnusable(tx, input.changeId, input.tenantId);
          if (!row || early) return early ?? { kind: "not_found" };
          const audit = createInternalAuditStore(tx);

          if (!input.matches(row.codeHash)) {
            // Conta a tentativa só se o pedido ainda aceita uma: a corrida perde com 0 linhas.
            const [hit] = await tx
              .update(ownerEmailChanges)
              .set({
                attempts: sql`${ownerEmailChanges.attempts} + 1`,
                // A última tentativa errada mata o pedido.
                expiresAt: sql`case when ${ownerEmailChanges.attempts} + 1 >= ${EMAIL_CHANGE.maxAttempts} then clock_timestamp() else ${ownerEmailChanges.expiresAt} end`,
              })
              .where(stillPending(input.changeId, input.tenantId))
              .returning({ attempts: ownerEmailChanges.attempts });
            if (!hit) {
              return (
                (await whyUnusable(tx, input.changeId, input.tenantId)) ?? { kind: "not_found" }
              );
            }
            await audit.record({
              actorUserId: input.actorUserId,
              action: "owner_email.failed_attempt",
              tenantId: input.tenantId,
              target: row.userId,
              metadata: { identityMethod: row.identityMethod, changeId: input.changeId },
            });
            return hit.attempts >= EMAIL_CHANGE.maxAttempts
              ? { kind: "too_many_attempts" }
              : { kind: "invalid_code" };
          }

          // Código certo: reserva o pedido (uma confirmação só) e só então troca o e-mail.
          const [claimed] = await tx
            .update(ownerEmailChanges)
            .set({ confirmedAt: clockNow })
            .where(stillPending(input.changeId, input.tenantId))
            .returning({
              confirmedAt: ownerEmailChanges.confirmedAt,
              userId: ownerEmailChanges.userId,
              newEmail: ownerEmailChanges.newEmail,
            });
          if (!claimed?.confirmedAt) {
            return (await whyUnusable(tx, input.changeId, input.tenantId)) ?? { kind: "not_found" };
          }
          if (input.isStaffEmail(claimed.newEmail)) throw new Rollback({ kind: "staff_email" });
          // Trilha antes da troca (sem trilha, sem escrita): se a troca falhar, o rollback desfaz
          // a trilha junto com a reserva.
          await audit.record({
            actorUserId: input.actorUserId,
            action: "owner_email.confirm",
            tenantId: input.tenantId,
            target: claimed.userId,
            metadata: { identityMethod: row.identityMethod, changeId: input.changeId },
          });
          const swapped = await swapEmail({
            tenantId: input.tenantId,
            userId: claimed.userId,
            newEmail: claimed.newEmail,
          });
          if (swapped.kind !== "ok") throw new Rollback(swapped);
          return {
            kind: "confirmed",
            confirmedAt: claimed.confirmedAt,
            previousEmail: swapped.previousEmail,
            newEmail: claimed.newEmail,
          };
        });
      } catch (error) {
        if (error instanceof Rollback) return error.result;
        throw error;
      }
    },
  };
}
