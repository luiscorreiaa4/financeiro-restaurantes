import {
  type ClaimedInboundMessage,
  type CostLimits,
  currentBusinessMonth,
  type EmailSender,
  evaluateCostAlerts,
} from "@app/core";
import {
  type createInternalAlertStore,
  type createMonthCostStore,
  type Database,
  inboundMessages,
  tenants,
  withTenant,
} from "@app/db";
import { eq } from "drizzle-orm";

/**
 * Alerta de custo de IA para a equipe (RF21.R4, RF38.R1). Só avisa: o cliente não é bloqueado.
 * O e-mail sai apenas na primeira gravação do mês; se ele falhar, o alerta segue no `/interno`.
 */
export function createCheckCostAlerts(deps: {
  monthCost: ReturnType<typeof createMonthCostStore>;
  alerts: ReturnType<typeof createInternalAlertStore>;
  email: Pick<EmailSender, "sendInternalAlert">;
  staffEmails: ReadonlySet<string>;
  tenantName(tenantId: string): Promise<string>;
  limitsFor(tenantId: string): Promise<CostLimits>;
  now(): Date;
}): (tenantId: string) => Promise<void> {
  return async (tenantId) => {
    const month = currentBusinessMonth(deps.now());
    const cost = await deps.monthCost.monthCost(tenantId, month);
    const due = evaluateCostAlerts({ ...cost, limits: await deps.limitsFor(tenantId) });
    for (const alert of due) {
      const isNew = await deps.alerts.insertOnce(tenantId, { ...alert, month });
      if (!isNew || deps.staffEmails.size === 0) continue;
      const tenantName = await deps.tenantName(tenantId);
      await deps.email.sendInternalAlert([...deps.staffEmails], { ...alert, month, tenantName });
    }
  };
}

/** Nome da empresa para o e-mail, pelo papel `app` sob RLS. */
export function createTenantName(appDb: Database): (tenantId: string) => Promise<string> {
  return async (tenantId) => {
    const [row] = await withTenant(appDb, tenantId, (tx) =>
      tx.select({ name: tenants.name }).from(tenants).where(eq(tenants.id, tenantId)),
    );
    if (!row) throw new Error("empresa não encontrada");
    return row.name;
  };
}

/**
 * Gancho do worker. A empresa é atribuída durante o roteamento, então é lida da mensagem (papel
 * `app_ingest`); remetente desconhecido não tem empresa e não há o que verificar.
 */
export function createCostAlertHook(deps: {
  ingestDb: Database;
  check(tenantId: string): Promise<void>;
}): (message: Pick<ClaimedInboundMessage, "id">) => Promise<void> {
  return async (message) => {
    const [row] = await deps.ingestDb
      .select({ tenantId: inboundMessages.tenantId })
      .from(inboundMessages)
      .where(eq(inboundMessages.id, message.id));
    if (row?.tenantId) await deps.check(row.tenantId);
  };
}
