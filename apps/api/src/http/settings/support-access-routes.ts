import { supportAccessStateSchema } from "@app/core/contracts";
import type { SupportAccessStore } from "@app/db";
import { createSupportAccessStore } from "@app/db";
import type { FastifyError, FastifyPluginAsync, FastifyRequest } from "fastify";
import { z } from "zod";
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

export type SupportAccessRoutesDeps = PanelDeps & {
  /** Autorização do suporte e trilha de acessos, pelo papel `app` (RF38.R3, C14, C15). */
  readonly supportAccess: SupportAccessStore;
};

/** O corpo, se vier, é vazio: validade, autor e empresa nunca vêm do cliente. */
const emptyBodySchema = z.object({}).strict();

/**
 * Autorização do dono para a equipe ler lançamentos (RF38.R3): só o dono (`support:grant`).
 * `POST` autoriza ou renova por 24 h e exige conta gravável; `DELETE` revoga e vale também na
 * conta somente leitura (revogar é proteção do dono, não escrita de negócio). As três rotas
 * respondem o mesmo estado. Erros só com `{ code }`; nada de nome da equipe, motivo, e-mail,
 * cookie ou `X-Context` em log (regra 9).
 */
export const supportAccessRoutes: FastifyPluginAsync<{ deps: SupportAccessRoutesDeps }> = async (
  app,
  { deps },
) => {
  decoratePanelRequest(app);
  if (!app.hasRequestDecorator("session")) app.decorateRequest("session", null);

  app.setErrorHandler((error: FastifyError, request, reply) => {
    if (sendAccountDenial(error, reply)) return reply;
    const status =
      error.statusCode !== undefined && error.statusCode < 500 ? error.statusCode : 500;
    if (status >= 500) {
      // Só o tipo do erro: a mensagem do driver traz SQL e parâmetros.
      request.log.error(
        { errorName: error.name, errorCode: error.code },
        "falha na autorização do suporte",
      );
      return reply.code(500).send({ code: "internal" });
    }
    return reply.code(status).send({ code: "invalid_request" });
  });

  const read = [
    requirePanelContext(deps, "support"),
    requireTenantRoute(),
    requirePermission("support:grant"),
  ];
  const write = [...read, requireWritable()];

  /** Empresa e autor vêm do contexto revalidado, nunca do corpo, da URL ou do cabeçalho. */
  function callerOf(request: FastifyRequest): { tenantId: string; userId: string } {
    if (request.panel == null || request.session == null) {
      throw new Error("requirePanelContext não preencheu o contexto");
    }
    return { tenantId: request.panel.tenantId, userId: request.session.userId };
  }

  app.get("/api/settings/support-access", { preHandler: read }, async (request) => {
    return supportAccessStateSchema.parse(await deps.supportAccess.get(callerOf(request).tenantId));
  });

  app.post("/api/settings/support-access", { preHandler: write }, async (request, reply) => {
    if (request.body != null && !emptyBodySchema.safeParse(request.body).success) {
      return reply.code(400).send({ code: "invalid_request" });
    }
    const { tenantId, userId } = callerOf(request);
    return supportAccessStateSchema.parse(
      await withPanelWrite(
        request,
        deps,
        (tx) => createSupportAccessStore(tx).authorize(tenantId, userId),
        "support_grant",
      ),
    );
  });

  // Sem `requireWritable`: o dono de uma conta somente leitura também pode fechar o acesso.
  app.delete("/api/settings/support-access", { preHandler: read }, async (request, reply) => {
    if (request.body != null && !emptyBodySchema.safeParse(request.body).success) {
      return reply.code(400).send({ code: "invalid_request" });
    }
    const { tenantId, userId } = callerOf(request);
    return supportAccessStateSchema.parse(
      await withPanelWrite(
        request,
        deps,
        (tx) => createSupportAccessStore(tx).revoke(tenantId, userId),
        "support_revoke",
      ),
    );
  });
};
