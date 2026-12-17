import { internalAudit } from "../schema";
import type { Database } from "./client";

/**
 * Trilha das ações da equipe (RF38.Obs2). Papel `app_internal`; só acrescenta. Aceita também a
 * transação de uma escrita, para a trilha entrar ou falhar junto com ela.
 */
export function createInternalAuditStore(db: Pick<Database, "insert">) {
  return {
    async record(entry: {
      actorUserId: string;
      action: string;
      tenantId?: string | null;
      target?: string;
      metadata?: Record<string, unknown>;
    }): Promise<void> {
      await db.insert(internalAudit).values(entry);
    },
  };
}
