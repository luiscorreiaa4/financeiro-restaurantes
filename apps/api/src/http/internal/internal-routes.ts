import { effectiveLimits } from "@app/core";
import {
  type InternalErrorCode,
  internalAccountDetailSchema,
  internalAccountListQuerySchema,
  internalAccountListSchema,
  internalAlertListSchema,
  internalExtendTrialBodySchema,
  internalExtendTrialSchema,
  internalHealthSchema,
  internalLimitsBodySchema,
  internalLimitsSchema,
  internalMeSchema,
  internalMonthQuerySchema,
  internalOwnerEmailBodySchema,
  internalOwnerEmailConfirmBodySchema,
  internalOwnerEmailConfirmSchema,
  internalOwnerEmailRequestSchema,
  internalReferralCodeBodySchema,
  internalReferralCodeListSchema,
  internalReferralCodePatchSchema,
  internalReferralCodeSchema,
  internalReprocessBodySchema,
  internalReprocessSchema,
  internalUsageSchema,
  supportEntriesBodySchema,
  supportEntriesSchema,
} from "@app/core/contracts";
import {
  type createInternalAuditStore,
  type createInternalReader,
  type createReferralCodeAdmin,
  type createSupportEntriesReader,
  type createTenantLimitsAdmin,
  type createTenantTrialAdmin,
  InvalidCursorError,
} from "@app/db";
import type { FastifyError, FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import {
  type createOwnerEmailChange,
  OwnerEmailSendError,
} from "../../modules/internal/owner-email-change";
import {
  type createReprocessMessage,
  ReprocessEnqueueError,
} from "../../modules/internal/reprocess-message";
import { authError } from "../auth/auth-messages";
import { type InternalGuardDeps, requireInternalStaff } from "./internal-guard";

export type InternalRoutesDeps = InternalGuardDeps & {
  /** Leitor e trilha do papel `app_internal`, que só tem GRANT em metadado (RF38.R2). */
  readonly reader: ReturnType<typeof createInternalReader>;
  readonly audit: ReturnType<typeof createInternalAuditStore>;
  /** Escritas da equipe: cada uma grava a trilha na mesma transação da alteração (RF38.Obs2). */
  readonly limits: ReturnType<typeof createTenantLimitsAdmin>;
  readonly trial: ReturnType<typeof createTenantTrialAdmin>;
  /** Reprocessar mensagem com falha: UPDATE condicional, trilha e reenfileiramento (C13). */
  readonly reprocess: ReturnType<typeof createReprocessMessage>;
  /** Troca do e-mail do dono: código ao e-mail novo, sessões caem, aviso aos dois (RF03.Obs3, C12). */
  readonly ownerEmail: ReturnType<typeof createOwnerEmailChange>;
  /** Leitura de lançamentos com autorização do dono: visualização e trilha antes da leitura (C14). */
  readonly supportEntries: ReturnType<typeof createSupportEntriesReader>;
  /** Cadastro dos códigos de indicação (RF01.R14, C16): escrita e trilha na mesma transação. */
  readonly referralCodes: ReturnType<typeof createReferralCodeAdmin>;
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
  // `onRequest`, depois do `cache-control`: a guarda vale antes de qualquer leitura do corpo.
  app.addHook("onRequest", requireInternalStaff(deps));

  app.setErrorHandler((error: FastifyError, request, reply) => {
    // JSON malformado ou vazio nas escritas: o mesmo 422 do corpo inválido (o corpo nunca vai ao log).
    if (
      error.code === "FST_ERR_CTP_INVALID_JSON_BODY" ||
      error.code === "FST_ERR_CTP_EMPTY_JSON_BODY"
    ) {
      return fail(reply, 422, "invalid_request");
    }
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

  // Dado de cliente: a autorização vigente do dono é conferida a CADA pedido (o cursor não a
  // contorna). Ler grava a visualização e a trilha, então é POST (o `originGuard` cobre; um link
  // de outro site não consegue forjar visualização) e o motivo vai no corpo, que nunca vai ao
  // log nem a erro (RNF11). Corpo inválido é 422, como nas escritas; cursor ilegível, de outra
  // empresa ou mês é 400.
  app.post("/api/internal/accounts/:id/entries", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = supportEntriesBodySchema.safeParse(request.body);
    if (!body.success) return fail(reply, 422, "invalid_request");
    try {
      const result = await deps.supportEntries.list(id, {
        ...body.data,
        staffUserId: actorOf(request).userId,
      });
      if (result.kind === "not_found") return fail(reply, 404, "not_found");
      if (result.kind === "access_required") return fail(reply, 403, "support_access_required");
      return supportEntriesSchema.parse(result.entries);
    } catch (error) {
      if (error instanceof InvalidCursorError) return fail(reply, 400, "invalid_request");
      throw error;
    }
  });

  // Códigos de indicação (RF01.R14, C16). O código e o nome do parceiro nunca vão ao log; o autor
  // vem da sessão da equipe, nunca do corpo. Erro de corpo é 422 como nas outras escritas.
  app.get("/api/internal/referral-codes", async () =>
    internalReferralCodeListSchema.parse({ items: await deps.referralCodes.list() }),
  );

  app.post("/api/internal/referral-codes", async (request, reply) => {
    const body = internalReferralCodeBodySchema.safeParse(request.body);
    if (!body.success) return fail(reply, 422, "invalid_request");
    const result = await deps.referralCodes.create(body.data, actorOf(request).userId);
    if (result.kind === "taken") return fail(reply, 409, "referral_code_taken");
    return reply.code(201).send(internalReferralCodeSchema.parse(result.item));
  });

  app.patch("/api/internal/referral-codes/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = internalReferralCodePatchSchema.safeParse(request.body);
    if (!body.success) return fail(reply, 422, "invalid_request");
    const result = await deps.referralCodes.update(id, body.data, actorOf(request).userId);
    if (result.kind === "not_found") return fail(reply, 404, "not_found");
    return internalReferralCodeSchema.parse(result.item);
  });

  app.put("/api/internal/accounts/:id/limits", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = internalLimitsBodySchema.safeParse(request.body);
    if (!body.success) return fail(reply, 422, "invalid_request");
    // Escrita e trilha na mesma transação: sem trilha gravada, o limite não fica.
    const result = await deps.limits.setWithPlan(id, body.data, actorOf(request).userId);
    if (result === null) return fail(reply, 404, "not_found");
    return internalLimitsSchema.parse({
      overrides: result.after,
      effective: effectiveLimits(result.after, result.plan),
    });
  });

  app.post("/api/internal/accounts/:id/extend-trial", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = internalExtendTrialBodySchema.safeParse(request.body);
    if (!body.success) return fail(reply, 422, "invalid_request");
    const result = await deps.trial.extend(
      id,
      { days: body.data.days, now: () => deps.clock.now() },
      actorOf(request).userId,
    );
    if (result.kind === "not_found") return fail(reply, 404, "not_found");
    if (result.kind === "invalid") return fail(reply, 422, "invalid_request");
    return internalExtendTrialSchema.parse({ trialEndsAt: result.after.toISOString() });
  });

  app.post("/api/internal/messages/:id/reprocess", async (request, reply) => {
    const { id } = request.params as { id: string };
    // Sem corpo útil: ausente ou `{}`; qualquer chave é recusada antes de tocar na mensagem.
    if (!internalReprocessBodySchema.optional().safeParse(request.body).success) {
      return fail(reply, 422, "invalid_request");
    }
    try {
      const outcome = await deps.reprocess(id, actorOf(request).userId);
      if (outcome === "not_found") return fail(reply, 404, "not_found");
      if (outcome === "not_failed") return fail(reply, 409, "not_failed");
      if (outcome === "has_entries") return fail(reply, 409, "message_has_entries");
      if (outcome === "busy") return fail(reply, 409, "reprocess_pending");
      return internalReprocessSchema.parse({ status: "requeued" });
    } catch (error) {
      if (!(error instanceof ReprocessEnqueueError)) throw error;
      // A mensagem voltou a `failed`: o clique pode ser repetido quando a fila voltar.
      // O id da mensagem não é conteúdo; `reverted` diz se ela voltou a `failed`.
      request.log.error(
        { errorName: error.name, inboundMessageId: id, reverted: error.reverted },
        "falha ao reenfileirar mensagem",
      );
      return reply.code(503).send({ code: "internal" });
    }
  });

  app.post("/api/internal/accounts/:id/owner-email", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = internalOwnerEmailBodySchema.safeParse(request.body);
    if (!body.success) return fail(reply, 422, "invalid_request");
    try {
      const outcome = await deps.ownerEmail.request(id, actorOf(request).userId, body.data);
      if (outcome.kind === "tenant_not_found") return fail(reply, 404, "not_found");
      if (outcome.kind === "not_owner") return fail(reply, 422, "not_owner");
      if (outcome.kind === "email_in_use") return fail(reply, 409, "email_in_use");
      if (outcome.kind === "same_email") return fail(reply, 422, "same_email");
      if (outcome.kind === "staff_email") return fail(reply, 422, "staff_email");
      // Só o pedido e o prazo: nunca o código, o e-mail novo nem a nota (RF03.Obs3).
      return internalOwnerEmailRequestSchema.parse({
        changeId: outcome.changeId,
        expiresAt: outcome.expiresAt.toISOString(),
      });
    } catch (error) {
      if (!(error instanceof OwnerEmailSendError)) throw error;
      request.log.error({ errorName: error.name }, "código da troca de e-mail não saiu");
      return reply.code(503).send({ code: "internal" });
    }
  });

  app.post("/api/internal/accounts/:id/owner-email/confirm", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = internalOwnerEmailConfirmBodySchema.safeParse(request.body);
    if (!body.success) return fail(reply, 422, "invalid_request");
    const outcome = await deps.ownerEmail.confirm(id, actorOf(request).userId, body.data);
    switch (outcome.kind) {
      case "confirmed":
        return internalOwnerEmailConfirmSchema.parse({
          confirmedAt: outcome.confirmedAt.toISOString(),
        });
      case "invalid_code":
        return fail(reply, 422, "invalid_code");
      case "too_many_attempts":
        return fail(reply, 429, "too_many_attempts");
      case "expired":
        return fail(reply, 410, "expired");
      case "not_owner":
        return fail(reply, 422, "not_owner");
      case "email_in_use":
        return fail(reply, 409, "email_in_use");
      case "staff_email":
        return fail(reply, 422, "staff_email");
      case "not_found":
        return fail(reply, 404, "not_found");
    }
  });
};
