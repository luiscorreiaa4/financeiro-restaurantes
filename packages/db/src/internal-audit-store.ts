import { internalAudit } from "../schema";
import type { Database } from "./client";

/** Trilha das ações da equipe (RF38.Obs2). Papel `app_internal`; só acrescenta. */
export function createInternalAuditStore(db: Database) {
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
