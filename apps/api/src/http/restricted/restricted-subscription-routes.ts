import { ownedSubscriptionListSchema } from "@app/core/contracts";
import type { OwnedUnitsStore } from "@app/db";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { CheckEntry } from "../../modules/auth/check-session";
import {
  createSubscriptionService,
  type SubscriptionCaller,
  type SubscriptionServiceDeps,
} from "../../modules/subscription/subscription-service";
import { authError } from "../auth/auth-messages";
import { toWebHeaders } from "../auth/require-session";
import { type FullExportDeps, registerFullExport } from "../subscription/full-export-routes";
import {
  registerSubscription,
  subscriptionErrorHandler,
} from "../subscription/subscription-routes";

export type RestrictedSubscriptionDeps = SubscriptionServiceDeps &
  FullExportDeps & {
    /** Aceita sessão completa e restrita (DD-33); só confere a sessão, sem `fr_ctx`. */
    readonly checkEntry: CheckEntry;
    readonly ownedUnits: Pick<OwnedUnitsStore, "ownedCompanies">;
  };

declare module "fastify" {
  interface FastifyRequest {
    /** Dono sem unidade e a empresa do vínculo pedido. Nunca vira `request.panel`. */
    owned: SubscriptionCaller | null;
  }
}

const BASE = "/api/restricted/owned";
const idSchema = z.uuid();

/**
 * Assinatura e portabilidade do dono sem unidade ativa (RNF02.R8, DD-55). A empresa sai do vínculo
 * relido para a pessoa da sessão, nunca do corpo ou de cabeçalho; o id da URL só escolhe entre os
 * vínculos dela. Sem contexto de painel. Todo alvo que não serve responde o mesmo 404.
 */
export const restrictedSubscriptionRoutes: FastifyPluginAsync<{
  deps: RestrictedSubscriptionDeps;
}> = async (app, { deps }) => {
  app.decorateRequest("owned", null);
  app.setErrorHandler(subscriptionErrorHandler);

  /** Sessão válida (completa ou restrita); nulo já respondeu 401. */
  async function entryOf(request: FastifyRequest, reply: FastifyReply) {
    const entry = await deps.checkEntry(toWebHeaders(request));
    if (!entry.ok) {
      reply.code(401).send(authError(401));
      return null;
    }
    if (entry.setCookies.length > 0) reply.header("set-cookie", entry.setCookies);
    return entry;
  }

  const requireOwned = async (request: FastifyRequest, reply: FastifyReply) => {
    const entry = await entryOf(request, reply);
    if (!entry) return reply;
    const { userId, sessionId } = entry.session;
    const id = idSchema.safeParse((request.params as { membershipId?: unknown }).membershipId);
    const target = id.success
      ? (await deps.ownedUnits.ownedCompanies(userId)).find((c) => c.membershipId === id.data)
      : undefined;
    if (!target) return reply.code(404).send({ code: "not_found" });
    const { tenantId, membershipId } = target;
    request.owned = { tenantId, membershipId, userId, sessionId, panel: null };
  };
  const callerOf = ({ owned }: FastifyRequest) => {
    if (!owned) throw new Error("requireOwned não preencheu o dono");
    return owned;
  };

  app.get(BASE, async (request, reply) => {
    const entry = await entryOf(request, reply);
    if (!entry) return reply;
    if (entry.access === "restricted" && entry.reason === "no_membership")
      return reply.code(403).send({ code: "forbidden" });
    const companies = await deps.ownedUnits.ownedCompanies(entry.session.userId);
    return ownedSubscriptionListSchema.parse({
      items: companies.map(({ membershipId, tenantName, accountStatus }) => ({
        membershipId,
        tenantName,
        accountStatus,
      })),
    });
  });

  registerSubscription(app, `${BASE}/:membershipId`, {
    service: createSubscriptionService(deps),
    guards: () => [requireOwned],
    callerOf,
  });
  registerFullExport(app, {
    deps,
    route: `${BASE}/:membershipId/exports`,
    guards: [requireOwned],
    downloadGuards: [requireOwned],
    callerOf,
    pathOf: ({ membershipId }) => `${BASE}/${membershipId}/exports`,
  });
};
