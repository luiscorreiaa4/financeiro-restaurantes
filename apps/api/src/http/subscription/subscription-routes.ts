import {
  invoiceQuerySchema,
  quoteRequestSchema,
  subscriptionCommandSchema,
  subscriptionErrorSchema,
} from "@app/core/contracts";
import { AccountAccessError, PanelSessionExpired } from "@app/db";
import type {
  FastifyError,
  FastifyInstance,
  FastifyPluginAsync,
  FastifyReply,
  FastifyRequest,
  preHandlerAsyncHookHandler,
} from "fastify";
import {
  createSubscriptionService,
  Refusal,
  readCursor,
  refuse,
  type SubscriptionCaller,
  type SubscriptionServiceDeps,
} from "../../modules/subscription/subscription-service";
import { authError } from "../auth/auth-messages";
import {
  decoratePanelRequest,
  type PanelDeps,
  requirePanelContext,
  requirePermission,
  requireTenantRoute,
} from "../panel/panel-context";

export type SubscriptionRoutesDeps = PanelDeps & SubscriptionServiceDeps;

/** Erros das rotas da F9: só códigos da C1, e no log só o tipo (a mensagem do driver traz SQL). */
export function subscriptionErrorHandler(
  error: FastifyError,
  request: FastifyRequest,
  reply: FastifyReply,
) {
  const send = (status: number, body: unknown) =>
    reply.code(status).send(subscriptionErrorSchema.parse(body));
  if (error instanceof Refusal) return send(error.status, error.body);
  if (error instanceof PanelSessionExpired) return reply.code(401).send(authError(401));
  if (error instanceof AccountAccessError) return denial(error, send);
  if (error.statusCode !== undefined && error.statusCode < 500)
    return send(error.statusCode, { code: "invalid_request" });
  request.log.error({ errorName: error.name, errorCode: error.code }, "falha na assinatura");
  return send(503, { code: "service_unavailable" });
}

function denial(error: AccountAccessError, send: (s: number, b: unknown) => FastifyReply) {
  const codes = {
    forbidden: "forbidden",
    read_only: "account_read_only",
    canceled: "account_canceled",
    closed: "account_closed",
  } as const;
  return error.reason === "inconsistent"
    ? send(503, { code: "service_unavailable" })
    : send(403, { code: codes[error.reason] });
}

/** Quem chama, na sessão completa: empresa e vínculo do contexto já conferido. */
export function panelCaller({ panel, session }: FastifyRequest): SubscriptionCaller {
  if (panel == null || !session) throw new Error("requirePanelContext não preencheu o contexto");
  const { tenantId, membershipId } = panel;
  return { tenantId, membershipId, userId: session.userId, sessionId: session.sessionId, panel };
}

/**
 * As quatro operações da assinatura, sob `/api` na sessão completa e sob
 * `/api/restricted/owned/:membershipId` para o dono sem unidade. Mesmo serviço, contrato e erros.
 */
export function registerSubscription(
  app: FastifyInstance,
  prefix: string,
  options: {
    readonly service: ReturnType<typeof createSubscriptionService>;
    /** `limited`: rotas que seguem depois de D90 (RF37.R6). */
    readonly guards: (limited: boolean) => preHandlerAsyncHookHandler[];
    readonly callerOf: (request: FastifyRequest) => SubscriptionCaller;
  },
) {
  const { service, guards, callerOf } = options;

  app.get(`${prefix}/subscription`, { preHandler: guards(true) }, async (request) =>
    service.view(callerOf(request)),
  );

  app.patch(`${prefix}/subscription`, { preHandler: guards(true) }, async (request, reply) => {
    const body = subscriptionCommandSchema.safeParse(request.body);
    if (!body.success) throw refuse(400, "invalid_request");
    const outcome = await service.command(callerOf(request), body.data);
    const done = outcome.replay || outcome.result.status === "applied";
    return reply.code(done ? 200 : 202).send(outcome.result);
  });

  app.post(`${prefix}/subscription/quote`, { preHandler: guards(false) }, async (request) => {
    const body = quoteRequestSchema.safeParse(request.body);
    if (!body.success) throw refuse(400, "invalid_request");
    return service.quote(callerOf(request), body.data);
  });

  app.get(`${prefix}/subscription/invoices`, { preHandler: guards(false) }, async (request) => {
    const query = invoiceQuerySchema.safeParse(request.query);
    if (!query.success) throw refuse(400, "invalid_request");
    const after = readCursor(query.data.cursor);
    return service.invoices(callerOf(request), { after, limit: query.data.limit });
  });
}

/** Assinatura do dono na sessão completa (RF37, Spec §7): `/api/subscription*`. */
export const subscriptionRoutes: FastifyPluginAsync<{ deps: SubscriptionRoutesDeps }> = async (
  app,
  { deps },
) => {
  decoratePanelRequest(app);
  if (!app.hasRequestDecorator("session")) app.decorateRequest("session", null);
  app.setErrorHandler(subscriptionErrorHandler);
  registerSubscription(app, "/api", {
    service: createSubscriptionService(deps),
    guards: (limited) => [
      requirePanelContext(deps, limited ? "reverse" : undefined),
      requireTenantRoute(),
      requirePermission("subscription:manage"),
    ],
    callerOf: panelCaller,
  });
};
