import { eq } from "drizzle-orm";
import { sessions, twoFactors, users } from "../schema";
import type { Database } from "./client";

/**
 * Operações de conta da equipe do painel interno que só o script do operador faz (F10b, C6):
 * zerar o segundo fator de quem perdeu o app autenticador. Roda com o papel `app_auth`, que já
 * apaga `two_factors` e `sessions` e atualiza `users` (migrations 0011 e 0033).
 */
export function createStaffAdmin(db: Database) {
  return {
    /**
     * Apaga o segredo TOTP e os códigos de reserva, desliga a marca e encerra TODAS as sessões do
     * usuário, numa transação só: depois dela só um novo login por senha e a ativação em
     * `/interno/ativar` abrem o painel. A senha não muda.
     */
    async resetSecondFactor(userId: string): Promise<"reset" | "not_found"> {
      return db.transaction(async (tx) => {
        const found = await tx
          .update(users)
          .set({ twoFactorEnabled: false })
          .where(eq(users.id, userId))
          .returning({ id: users.id });
        if (found.length === 0) return "not_found";
        await tx.delete(twoFactors).where(eq(twoFactors.userId, userId));
        await tx.delete(sessions).where(eq(sessions.userId, userId));
        return "reset";
      });
    },
  };
}
