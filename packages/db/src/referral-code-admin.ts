import type { PartnerKind } from "@app/core";
import type { InternalReferralCode } from "@app/core/contracts";
import { desc, eq, sql } from "drizzle-orm";
import { referralCodes } from "../schema";
import type { Database, Transaction } from "./client";
import { createInternalAuditStore } from "./internal-audit-store";
import { isUuid, uuidv7 } from "./uuid";

export type CreateReferralCodeResult =
  | { kind: "created"; item: InternalReferralCode }
  | { kind: "taken" };

export type UpdateReferralCodeResult =
  | { kind: "updated"; item: InternalReferralCode }
  | { kind: "not_found" };

/**
 * Cadastro dos códigos de indicação pela equipe (RF01.R14, F10c, C16), papel `app_internal`: lê
 * tudo, cria e altera só o nome do parceiro e a situação (o GRANT da migration 0035 não deixa mais
 * que isso). A trilha `internal_audit` entra na mesma transação da escrita, então sem trilha não
 * há escrita. A trilha guarda o id do código e a situação, nunca o código nem o nome do parceiro.
 */
export function createReferralCodeAdmin(db: Database) {
  /**
   * Contas por código: contadas aqui, no servidor, e nunca pela tela. A referência é escrita por
   * extenso porque o Drizzle tira o prefixo da tabela em consulta de uma tabela só, e `id` sozinho
   * apontaria para `tenants`.
   */
  const columns = {
    id: referralCodes.id,
    code: referralCodes.code,
    partnerName: referralCodes.partnerName,
    partnerKind: referralCodes.partnerKind,
    active: referralCodes.active,
    createdAt: referralCodes.createdAt,
    accountCount: sql<number>`(
      select count(*)::int from tenants t where t.referral_code_id = referral_codes.id
    )`,
  };

  type Row = {
    id: string;
    code: string;
    partnerName: string;
    partnerKind: string;
    active: boolean;
    createdAt: Date;
    accountCount: number;
  };

  const toItem = (row: Row): InternalReferralCode => ({
    id: row.id,
    code: row.code,
    partnerName: row.partnerName,
    partnerKind: row.partnerKind as PartnerKind,
    active: row.active,
    createdAt: row.createdAt.toISOString(),
    accountCount: row.accountCount,
  });

  async function find(tx: Pick<Transaction, "select">, id: string): Promise<Row | undefined> {
    const [row] = await tx.select(columns).from(referralCodes).where(eq(referralCodes.id, id));
    return row;
  }

  return {
    /** Do mais novo para o mais antigo; ativos e inativos. */
    async list(): Promise<InternalReferralCode[]> {
      const rows = await db
        .select(columns)
        .from(referralCodes)
        .orderBy(desc(referralCodes.createdAt), desc(referralCodes.id));
      return rows.map(toItem);
    },

    /**
     * `code` já normalizado. O autor é o `actorUserId` da sessão e a data é a do banco. Código
     * repetido (inclusive em pedidos simultâneos) devolve `taken` sem gravar nada.
     */
    async create(
      input: { code: string; partnerName: string; partnerKind: PartnerKind },
      actorUserId: string,
    ): Promise<CreateReferralCodeResult> {
      return db.transaction(async (tx) => {
        const id = uuidv7();
        const inserted = await tx
          .insert(referralCodes)
          .values({
            id,
            code: input.code,
            partnerName: input.partnerName,
            partnerKind: input.partnerKind,
            createdBy: actorUserId,
          })
          .onConflictDoNothing({ target: referralCodes.code })
          .returning({ id: referralCodes.id });
        if (inserted.length === 0) return { kind: "taken" };
        await createInternalAuditStore(tx).record({
          actorUserId,
          action: "referral_code.create",
          target: id,
          metadata: { partnerKind: input.partnerKind },
        });
        const row = await find(tx, id);
        if (!row) throw new Error("código de indicação criado não foi relido");
        return { kind: "created", item: toItem(row) };
      });
    },

    /**
     * Só `partnerName` e `active` mudam; o código e o tipo não. Valor igual ao atual não grava nada
     * nem deixa trilha (devolve o item como está).
     */
    async update(
      id: string,
      patch: { partnerName?: string | undefined; active?: boolean | undefined },
      actorUserId: string,
    ): Promise<UpdateReferralCodeResult> {
      if (!isUuid(id)) return { kind: "not_found" };
      return db.transaction(async (tx) => {
        const [before] = await tx
          .select({ partnerName: referralCodes.partnerName, active: referralCodes.active })
          .from(referralCodes)
          .where(eq(referralCodes.id, id))
          .for("update");
        if (!before) return { kind: "not_found" };
        const changed: string[] = [];
        const set: { partnerName?: string; active?: boolean } = {};
        // Só o que muda de verdade conta: valor igual ao atual não grava nada nem deixa trilha.
        if (patch.partnerName !== undefined && patch.partnerName !== before.partnerName) {
          set.partnerName = patch.partnerName;
          changed.push("partnerName");
        }
        if (patch.active !== undefined && patch.active !== before.active) {
          set.active = patch.active;
          changed.push("active");
        }
        if (changed.length > 0) {
          await tx.update(referralCodes).set(set).where(eq(referralCodes.id, id));
          await createInternalAuditStore(tx).record({
            actorUserId,
            action: "referral_code.update",
            target: id,
            metadata: {
              changed,
              ...(set.active === undefined
                ? {}
                : { active: { before: before.active, after: set.active } }),
            },
          });
        }
        const row = await find(tx, id);
        if (!row) throw new Error("código de indicação alterado não foi relido");
        return { kind: "updated", item: toItem(row) };
      });
    },
  };
}
