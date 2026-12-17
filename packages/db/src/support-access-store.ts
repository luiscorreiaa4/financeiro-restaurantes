import { SUPPORT_ACCESS_DURATION_MS } from "@app/core";
import type { SupportAccessState } from "@app/core/contracts";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { auditLog, supportAccessGrants, supportAccessViews } from "../schema";
import { type Database, type Transaction, withTenant } from "./client";
import { uuidv7 } from "./uuid";

/** Quantos acessos recentes o dono vê na trilha (C15). */
export const SUPPORT_VIEWS_LIMIT = 50;

/** A autorização vigente do momento: não revogada e ainda não vencida, no relógio do banco. */
const active = sql`${supportAccessGrants.revokedAt} is null and ${supportAccessGrants.expiresAt} > now()`;

/** 24 h a partir de agora no relógio do banco, o mesmo que as políticas e o gatilho usam. */
const nextExpiry = sql`now() + ${SUPPORT_ACCESS_DURATION_MS} * interval '1 millisecond'`;

/**
 * Cadeado por empresa: autorizar e revogar não se cruzam, então no máximo uma autorização fica
 * vigente por esse caminho (a renovação reaproveita a linha) e a revogação nunca perde uma linha
 * que acabou de ser criada. Mesmo padrão dos outros cadeados do repositório (`namespace:id`).
 */
async function lockTenant(tx: Transaction, tenantId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`support-access:${tenantId}`}))`);
}

async function readState(tx: Transaction, tenantId: string): Promise<SupportAccessState> {
  const [grant] = await tx
    .select({ expiresAt: supportAccessGrants.expiresAt })
    .from(supportAccessGrants)
    .where(and(eq(supportAccessGrants.tenantId, tenantId), active))
    .orderBy(desc(supportAccessGrants.expiresAt))
    .limit(1);
  // Só o que o dono precisa ver: nada de `staff_user_id`, e-mail nem id interno.
  const views = await tx
    .select({
      staffName: supportAccessViews.staffName,
      reason: supportAccessViews.reason,
      month: supportAccessViews.month,
      viewedAt: supportAccessViews.viewedAt,
    })
    .from(supportAccessViews)
    .where(eq(supportAccessViews.tenantId, tenantId))
    .orderBy(desc(supportAccessViews.viewedAt), desc(supportAccessViews.id))
    .limit(SUPPORT_VIEWS_LIMIT);
  return {
    grant: grant ? { expiresAt: grant.expiresAt.toISOString() } : null,
    views: views.map((view) => ({
      staffName: view.staffName,
      reason: view.reason,
      month: view.month.slice(0, 7),
      viewedAt: view.viewedAt.toISOString(),
    })),
  };
}

async function audit(
  tx: Transaction,
  tenantId: string,
  actorId: string,
  action: "support_access.grant" | "support_access.renew" | "support_access.revoke",
  grantId: string,
  metadata: Record<string, unknown>,
): Promise<void> {
  await tx.insert(auditLog).values({
    id: uuidv7(),
    tenantId,
    actorId,
    action,
    target: grantId,
    metadata,
  });
}

/**
 * Autorização do dono para a equipe ler lançamentos (RF38.R3, C14, C15), pelo papel `app` sob RLS.
 * A decisão de quem pode fica na rota (`support:grant`); o banco ainda exige que `granted_by` seja
 * dono ativo da empresa. Cada ação grava `audit_log` na mesma transação.
 */
export function createSupportAccessStore(db: Database) {
  return {
    get(tenantId: string): Promise<SupportAccessState> {
      return withTenant(db, tenantId, (tx) => readState(tx, tenantId));
    },

    /**
     * Autoriza por 24 h ou, com autorização vigente, renova a mesma linha (nunca passa de 24 h a
     * partir de agora, nem encurta). A validade sai do relógio do banco, nunca do cliente.
     */
    authorize(tenantId: string, ownerUserId: string): Promise<SupportAccessState> {
      return withTenant(db, tenantId, async (tx) => {
        await lockTenant(tx, tenantId);
        const renewed = await tx
          .update(supportAccessGrants)
          .set({ expiresAt: sql`greatest(${supportAccessGrants.expiresAt}, ${nextExpiry})` })
          .where(and(eq(supportAccessGrants.tenantId, tenantId), active))
          .returning({ id: supportAccessGrants.id, expiresAt: supportAccessGrants.expiresAt });
        if (renewed.length > 0) {
          for (const row of renewed) {
            await audit(tx, tenantId, ownerUserId, "support_access.renew", row.id, {
              expiresAt: row.expiresAt.toISOString(),
            });
          }
        } else {
          const [created] = await tx
            .insert(supportAccessGrants)
            .values({ id: uuidv7(), tenantId, grantedBy: ownerUserId, expiresAt: nextExpiry })
            .returning({ id: supportAccessGrants.id, expiresAt: supportAccessGrants.expiresAt });
          if (!created) throw new Error("autorização do suporte não foi gravada");
          await audit(tx, tenantId, ownerUserId, "support_access.grant", created.id, {
            expiresAt: created.expiresAt.toISOString(),
          });
        }
        return readState(tx, tenantId);
      });
    },

    /**
     * Revoga TODAS as autorizações vigentes da empresa, sem filtrar por id: a política de leitura
     * da equipe abre com qualquer linha vigente, então uma esquecida manteria o acesso aberto. Só
     * toca linha ainda não revogada (o gatilho recusa reescrever a revogação). Sem vigente não
     * grava nada, nem trilha.
     */
    revoke(tenantId: string, actorUserId: string): Promise<SupportAccessState> {
      return withTenant(db, tenantId, async (tx) => {
        await lockTenant(tx, tenantId);
        const revoked = await tx
          .update(supportAccessGrants)
          .set({ revokedAt: sql`now()`, revokedBy: actorUserId })
          .where(
            and(
              eq(supportAccessGrants.tenantId, tenantId),
              isNull(supportAccessGrants.revokedAt),
              active,
            ),
          )
          .returning({ id: supportAccessGrants.id });
        for (const row of revoked) {
          await audit(tx, tenantId, actorUserId, "support_access.revoke", row.id, {});
        }
        return readState(tx, tenantId);
      });
    },
  };
}

export type SupportAccessStore = ReturnType<typeof createSupportAccessStore>;
