import { type Clock, queryQuotaStatus, type WhatsappQueryStore } from "@app/core";
import { queryQuotaSchema } from "@app/core/contracts";
import type { FastifyError, FastifyPluginAsync } from "fastify";
import { currentQuotaMonth } from "../../modules/queries/quota-month";
import {
  decoratePanelRequest,
  type PanelDeps,
  requirePanelContext,
  requirePermission,
  requireTenantRoute,
} from "../panel/panel-context";

export type UsageRoutesDeps = PanelDeps & {
  readonly clock: Clock;
  /** Só o consumo cobrado: o que a equipe também vê, sem as vagas reservadas pelo canal. */
  readonly queries: Pick<WhatsappQueryStore, "countCharged">;
  /** Cota mensal que vale para a empresa: a própria ou, sem ela, a padrão (RF21.R3, C11). */
  readonly quotaFor: (tenantId: string) => Promise<number>;
};

/**
 * Cota de consultas pelo WhatsApp que o dono vê (RF21.R3, RF21.Obs1): só o dono (`usage:view`) e
 * só a cota, nunca o custo de IA. É leitura, então vale também na conta somente leitura. A empresa
 * vem do contexto revalidado; `used` e `quota` são lidos pelo papel `app`, sob RLS. Erros só com
 * `{ code }`.
 */
export const usageRoutes: FastifyPluginAsync<{ deps: UsageRoutesDeps }> = async (app, { deps }) => {
  decoratePanelRequest(app);
  if (!app.hasRequestDecorator("session")) app.decorateRequest("session", null);

  app.setErrorHandler((error: FastifyError, request, reply) => {
    const status =
      error.statusCode !== undefined && error.statusCode < 500 ? error.statusCode : 500;
    if (status >= 500) {
      // Só o tipo do erro: a mensagem do driver traz SQL e parâmetros.
      request.log.error(
        { errorName: error.name, errorCode: error.code },
        "falha ao ler a cota de consultas",
      );
      return reply.code(500).send({ code: "internal" });
    }
    return reply.code(status).send({ code: "invalid_request" });
  });

  const read = [requirePanelContext(deps), requireTenantRoute(), requirePermission("usage:view")];

  app.get("/api/usage/queries", { preHandler: read }, async (request) => {
    if (request.panel == null) throw new Error("requirePanelContext não preencheu o contexto");
    const { tenantId } = request.panel;
    const [used, quota] = await Promise.all([
      deps.queries.countCharged(tenantId, currentQuotaMonth(deps.clock)),
      deps.quotaFor(tenantId),
    ]);
    return queryQuotaSchema.parse(queryQuotaStatus(used, quota));
  });
};
