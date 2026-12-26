import { type Clock, TAX_REQUIRED_PARAMS } from "@app/core";
import {
  type TaxSettingsResponse,
  taxSettingsResponseSchema,
  taxSettingsUpdateSchema,
} from "@app/core/contracts";
import { createTaxRepo, type TaxRepo, withTenant } from "@app/db";
import type { FastifyError, FastifyPluginAsync, FastifyRequest } from "fastify";
import {
  decoratePanelRequest,
  type PanelDeps,
  requirePanelContext,
  requirePermission,
  requireTenantRoute,
  requireWritable,
  sendAccountDenial,
  withPanelWrite,
} from "../panel/panel-context";

export type TaxRoutesDeps = PanelDeps & {
  /** Configuração, histórico de receita e gravação com auditoria (F12, RF39). */
  readonly taxRepo: TaxRepo;
  readonly clock: Clock;
};

/** Quantos meses à frente o dono pode agendar a vigência (I1: um `validFrom` distante trava o liga/desliga). */
const MAX_MONTHS_AHEAD = 12;

/** Primeiro dia do mês de `today` mais `MAX_MONTHS_AHEAD` meses: a última vigência aceita. */
function lastAcceptedValidFrom(today: string): string {
  const total = Number(today.slice(0, 4)) * 12 + (Number(today.slice(5, 7)) - 1) + MAX_MONTHS_AHEAD;
  const year = Math.floor(total / 12);
  const month = (total % 12) + 1;
  return `${year}-${String(month).padStart(2, "0")}-01`;
}

/**
 * Configuração do imposto estimado (F12, RF39): só o dono (`tax:configure`), tanto para ler quanto
 * para gravar, e a gravação exige conta gravável. A escrita é um upsert por `(empresa, validFrom)`,
 * idempotente por natureza, sem `clientRequestId` (desenho §6.3). O RBT12 informado é dado da
 * empresa: nunca vai para log (regra 9); erros só com `{ code }`.
 */
export const taxRoutes: FastifyPluginAsync<{ deps: TaxRoutesDeps }> = async (app, { deps }) => {
  decoratePanelRequest(app);
  if (!app.hasRequestDecorator("session")) app.decorateRequest("session", null);

  app.setErrorHandler((error: FastifyError, request, reply) => {
    if (sendAccountDenial(error, reply)) return reply;
    const status =
      error.statusCode !== undefined && error.statusCode < 500 ? error.statusCode : 500;
    if (status >= 500) {
      // Só o tipo do erro: a mensagem do driver traz SQL e parâmetros.
      request.log.error({ errorName: error.name, errorCode: error.code }, "falha no imposto");
      return reply.code(500).send({ code: "internal" });
    }
    return reply.code(status).send({ code: "invalid_request" });
  });

  const read = [
    requirePanelContext(deps),
    requireTenantRoute(),
    requirePermission("tax:configure"),
  ];
  const write = [...read, requireWritable()];

  /** Empresa e autor vêm do contexto revalidado, nunca do corpo, da URL ou do cabeçalho. */
  function callerOf(request: FastifyRequest): { tenantId: string; userId: string } {
    if (request.panel == null || request.session == null) {
      throw new Error("requirePanelContext não preencheu o contexto");
    }
    return { tenantId: request.panel.tenantId, userId: request.session.userId };
  }

  /** O histórico de receita da empresa inteira cobre os 12 meses anteriores a `month` (AAAA-MM). */
  async function historyCompleteFor(tenantId: string, month: string): Promise<boolean> {
    const { historyComplete } = await withTenant(deps.appDb, tenantId, (tx) =>
      deps.taxRepo.companyRevenueHistory(tx, tenantId, month),
    );
    return historyComplete;
  }

  /**
   * Resposta única do GET e do PUT. As leituras correm em sequência: cada uma abre o próprio
   * `withTenant`, e uma dentro da outra seguraria duas conexões do pool.
   */
  async function present(tenantId: string): Promise<TaxSettingsResponse> {
    const rows = await deps.taxRepo.loadSettingsHistory(tenantId);
    const latest = rows.at(-1);
    const month = deps.clock.today().slice(0, 7);
    return taxSettingsResponseSchema.parse({
      enabled: latest?.enabled ?? false,
      current: latest
        ? { validFrom: latest.validFrom, regime: latest.regime, params: latest.params }
        : null,
      periods: rows.map((row) => ({
        validFrom: row.validFrom,
        regime: row.regime,
        params: row.params,
      })),
      requiredParams: TAX_REQUIRED_PARAMS,
      historyComplete: await historyCompleteFor(tenantId, month),
    });
  }

  app.get("/api/settings/tax", { preHandler: read }, async (request) => {
    return present(callerOf(request).tenantId);
  });

  app.put("/api/settings/tax", { preHandler: write }, async (request, reply) => {
    const parsed = taxSettingsUpdateSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ code: "invalid_request" });
    const { tenantId, userId } = callerOf(request);
    const { enabled, regime, validFrom, params } = parsed.data;

    // Vigência além de 12 meses à frente é recusada antes de ler ou gravar qualquer coisa. O piso
    // (mês anterior ao da linha mais recente) é checado dentro do `saveSettings`, na transação.
    if (validFrom > lastAcceptedValidFrom(deps.clock.today())) {
      return reply.code(422).send({ code: "tax_settings_invalid", reason: "valid_from_invalid" });
    }

    // A leitura termina antes de `saveSettings`, que abre a própria transação e grava a auditoria.
    const historyComplete = await historyCompleteFor(tenantId, validFrom.slice(0, 7));
    const saved = await withPanelWrite(request, deps, (tx) =>
      createTaxRepo(tx).saveSettings(tenantId, userId, {
        validFrom,
        enabled,
        regime,
        params,
        historyComplete,
      }),
    );
    if (!saved.ok) {
      if (saved.error.code !== "TaxSettingsInvalid") {
        throw new Error(`erro de domínio inesperado no imposto: ${saved.error.code}`);
      }
      return reply.code(422).send({
        code: "tax_settings_invalid",
        reason: saved.error.reason,
        ...(saved.error.missing === undefined ? {} : { missing: saved.error.missing }),
      });
    }
    return present(tenantId);
  });
};
