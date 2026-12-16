import { businessMonthRange, type CostAlertKind } from "@app/core";
import { internalAlerts } from "../schema";
import { type Database, withTenant } from "./client";

/** Grava o alerta de custo (RF21.R4) com o papel `app`, que só insere nesta tabela. */
export function createInternalAlertStore(db: Database) {
  return {
    /** `month` em `AAAA-MM`. `false` = já havia alerta deste tipo no mês. */
    async insertOnce(
      tenantId: string,
      alert: {
        kind: CostAlertKind;
        month: string;
        valueUsdMicros: number;
        thresholdUsdMicros: number;
      },
    ): Promise<boolean> {
      businessMonthRange(alert.month); // recusa mês malformado antes de chegar ao banco
      const result = await withTenant(db, tenantId, (tx) =>
        // Sem alvo de conflito e sem `returning`: as outras formas exigem SELECT (42501).
        tx
          .insert(internalAlerts)
          .values({ ...alert, tenantId, month: `${alert.month}-01` })
          .onConflictDoNothing(),
      );
      return result.rowCount === 1;
    },
  };
}
