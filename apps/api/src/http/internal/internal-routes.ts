import {
  type InternalErrorCode,
  internalAccountDetailSchema,
  internalAccountListQuerySchema,
  internalAccountListSchema,
  internalAlertListSchema,
  internalHealthSchema,
  internalMeSchema,
  internalMonthQuerySchema,
  internalUsageSchema,
} from "@app/core/contracts";
import {
  type createInternalAuditStore,
  type createInternalReader,
  InvalidCursorError,
} from "@app/db";
import type { FastifyError, FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { authError } from "../auth/auth-messages";
import { type InternalGuardDeps, requireInternalStaff } from "./internal-guard";

export type InternalRoutesDeps = InternalGuardDeps & {
  /** Leitor e trilha do papel `app_internal`, que só tem GRANT em metadado (RF38.R2). */
  readonly reader: ReturnType<typeof createInternalReader>;
  readonly audit: ReturnType<typeof createInternalAuditStore>;
};

function fail(reply: FastifyReply, status: number, code: InternalErrorCode) {
  return reply.code(status).send({ code });
}

function actorOf(request: FastifyRequest) {
  if (request.internalActor == null) throw new Error("requireInternalStaff não preencheu o ator");
  return request.internalActor;
}

/**
 * `/api/internal/*`: leituras do painel interno (RF38). A guarda vale para o plugin inteiro, então
 * rota nova aqui já nasce protegida. Toda resposta passa pelo schema `.strict()` do contrato. A
 * query string leva CNPJ e final de celular: nunca vai para o log (RNF11).
 */
export const internalRoutes: FastifyPluginAsync<{ deps: InternalRoutesDeps }> = async (
  app,
  { deps },
) => {
  app.decorateRequest("internalActor", null);

  app.addHook("onRequest", async (_request, reply) => {
    reply.header("cache-control", "no-store");
  });
  app.addHook("preHandler", requireInternalStaff(deps));

  app.setErrorHandler((error: FastifyError, request, reply) => {
    const status =
      error.statusCode !== undefined && error.statusCode < 500 ? error.statusCode : 500;
    if (status >= 500) {
      // Só o tipo do erro: a mensagem do driver traz SQL e parâmetros (a busca, por exemplo).
      request.log.error(
        { errorName: error.name, errorCode: error.code },
        "falha no painel interno",
      );
      return reply.code(500).send({ code: "internal" });
    }
    return reply.code(status).send(authError(status));
  });

  app.get("/api/internal/me", async (request) =>
    internalMeSchema.parse({ email: actorOf(request).email }),
  );

  app.get("/api/internal/accounts", async (request, reply) => {
    const query = internalAccountListQuerySchema.safeParse(request.query);
    if (!query.success) return fail(reply, 400, "invalid_request");
    try {
      return internalAccountListSchema.parse(await deps.reader.listAccounts(query.data));
    } catch (error) {
      if (error instanceof InvalidCursorError) return fail(reply, 400, "invalid_request");
      throw error;
    }
  });

  app.get("/api/internal/accounts/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const account = await deps.reader.getAccount(id);
    if (account === null) return fail(reply, 404, "not_found");
    const body = internalAccountDetailSchema.parse(account);
    // Antes de entregar: sem trilha gravada, o dado não sai (RF38.Obs2, C9).
    await deps.audit.record({
      actorUserId: actorOf(request).userId,
      action: "account.view",
      tenantId: body.id,
    });
    return body;
  });

  app.get("/api/internal/usage", async (request, reply) => {
    const query = internalMonthQuerySchema.safeParse(request.query);
    if (!query.success) return fail(reply, 400, "invalid_request");
    return internalUsageSchema.parse(await deps.reader.usageByMonth(query.data.month));
  });

  app.get("/api/internal/health", async () =>
    internalHealthSchema.parse(await deps.reader.health(deps.clock.now())),
  );

  app.get("/api/internal/alerts", async (request, reply) => {
    const query = internalMonthQuerySchema.safeParse(request.query);
    if (!query.success) return fail(reply, 400, "invalid_request");
    return internalAlertListSchema.parse(await deps.reader.listAlerts(query.data.month));
  });
};
