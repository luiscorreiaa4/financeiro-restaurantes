import { type DomainError, type EmailSender, planAccountantReactivate } from "@app/core";
import {
  accountantInviteBodySchema,
  accountantListResponseSchema,
  accountantReactivateBodySchema,
  accountantResponseSchema,
} from "@app/core/contracts";
import type { AccessRepo, AccountantRecord, MemberDirectory } from "@app/db";
import { createAccessRepo, createMembersRepo, type Transaction } from "@app/db";
import type { FastifyError, FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { createInviteAccountant } from "../../modules/accountants/invite-accountant";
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

export type AccountantsRoutesDeps = PanelDeps & {
  readonly accountants: AccessRepo;
  readonly directory: Pick<MemberDirectory, "findUserIdByEmail">;
  readonly clock: { now(): Date };
  readonly email: Pick<EmailSender, "sendAccountantInvite">;
  /** Link do login do painel (de `APP_URL`, nunca da requisição). */
  readonly loginUrl: string;
};

const idSchema = z.uuid();

/** Último filtro da saída: sem o `userId`, e o e-mail só para quem é dono (RF05.Obs1). */
function present(record: AccountantRecord, includeEmail: boolean) {
  const { userId: _userId, email, ...rest } = record;
  return { ...rest, email: includeEmail ? email : null };
}

function sendDomainError(reply: FastifyReply, error: DomainError) {
  switch (error.code) {
    case "PayrollNoticeNotAccepted":
      return reply.code(422).send({ code: "payroll_notice_required" });
    case "InvalidName":
      return reply.code(422).send({ code: "validation" });
    default:
      throw new Error(`erro de domínio inesperado no contador: ${error.code}`);
  }
}

const notFound = (reply: FastifyReply) => reply.code(404).send({ code: "not_found" });

/**
 * Contador da empresa (F13a, RF36): leitura com `user:view`; convidar, revogar e reativar só com
 * `user:manage` (dono) e conta gravável. Só enxerga vínculos de contador: id de outro papel é
 * 404. Erros só com `{ code }`; nome, e-mail, cookie e `X-Context` nunca vão para o log (regra 9).
 */
export const accountantsRoutes: FastifyPluginAsync<{ deps: AccountantsRoutesDeps }> = async (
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
      request.log.error({ errorName: error.name, errorCode: error.code }, "falha no contador");
      return reply.code(500).send({ code: "internal" });
    }
    return reply.code(status).send({ code: "invalid_request" });
  });

  const inviteIn = (tx: Transaction) =>
    createInviteAccountant({
      accountants: createAccessRepo(tx),
      directory: deps.directory,
      now: () => deps.clock.now(),
    });

  const read = [requirePanelContext(deps), requireTenantRoute(), requirePermission("user:view")];
  const write = [
    requirePanelContext(deps),
    requireTenantRoute(),
    requirePermission("user:manage"),
    requireWritable(),
  ];

  function callerOf(request: FastifyRequest) {
    const { panel, session } = request;
    if (panel == null || session == null) {
      throw new Error("requirePanelContext não preencheu o contexto");
    }
    return {
      tenantId: panel.tenantId,
      inviter: panel.actor,
      inviterUserId: session.userId,
      inviterName: session.name,
      tenantName: panel.companies.find((c) => c.tenantId === panel.tenantId)?.tenantName ?? "",
    };
  }

  const membershipIdOf = (request: FastifyRequest): string | null => {
    const parsed = idSchema.safeParse((request.params as { membershipId?: unknown }).membershipId);
    return parsed.success ? parsed.data : null;
  };

  /** Estado atual depois de uma escrita (só o dono escreve, então leva o e-mail). */
  async function sendCurrent(reply: FastifyReply, tenantId: string, membershipId: string) {
    const record = await deps.accountants.getAccountant(tenantId, membershipId);
    if (record === null) return notFound(reply);
    return reply.send(accountantResponseSchema.parse({ item: present(record, true) }));
  }

  app.get("/api/settings/accountants", { preHandler: read }, async (request) => {
    const caller = callerOf(request);
    const includeEmail = caller.inviter.role === "owner";
    const records = await deps.accountants.listAccountants(caller.tenantId);
    return accountantListResponseSchema.parse({
      items: records.map((record) => present(record, includeEmail)),
    });
  });

  app.post("/api/settings/accountants", { preHandler: write }, async (request, reply) => {
    const parsed = accountantInviteBodySchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ code: "invalid_request" });
    const caller = callerOf(request);
    const outcome = await withPanelWrite(request, deps, (tx) => inviteIn(tx)(caller, parsed.data));
    if (outcome.kind === "domain") return sendDomainError(reply, outcome.error);
    if (outcome.kind === "already_member") {
      return reply.code(409).send({ code: "already_member" });
    }
    const item = present(outcome.value, true);
    try {
      await deps.email.sendAccountantInvite({
        to: parsed.data.email,
        tenantName: caller.tenantName,
        inviterName: caller.inviterName,
        loginUrl: deps.loginUrl,
      });
    } catch (error) {
      // O convite fica; só o tipo do erro vai ao log (o endereço nunca).
      request.log.error(
        { errorName: error instanceof Error ? error.name : typeof error },
        "falha ao enviar o convite do contador",
      );
    }
    return reply.code(201).send(accountantResponseSchema.parse({ item }));
  });

  app.post(
    "/api/settings/accountants/:membershipId/revoke",
    { preHandler: write },
    async (request, reply) => {
      const id = membershipIdOf(request);
      if (id === null) return notFound(reply);
      const { tenantId, inviterUserId } = callerOf(request);
      const result = await withPanelWrite(request, deps, async (tx) => {
        if (!(await createAccessRepo(tx).getAccountant(tenantId, id))) return null;
        return createMembersRepo(tx).setStatus(tenantId, id, "deactivated", inviterUserId);
      });
      if (result === null) return notFound(reply);
      if (!result.ok) return sendDomainError(reply, result.error);
      // As sessões continuam (DD-51): o contador atende outras empresas e a API recalcula o
      // acesso a cada pedido.
      return sendCurrent(reply, tenantId, id);
    },
  );

  app.post(
    "/api/settings/accountants/:membershipId/reactivate",
    { preHandler: write },
    async (request, reply) => {
      const id = membershipIdOf(request);
      if (id === null) return notFound(reply);
      const parsed = accountantReactivateBodySchema.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ code: "invalid_request" });
      const caller = callerOf(request);
      const current = await deps.accountants.getAccountant(caller.tenantId, id);
      if (current === null) return notFound(reply);
      const plan = planAccountantReactivate({
        inviter: caller.inviter,
        inviterUserId: caller.inviterUserId,
        accountantUserId: current.userId,
        acceptedPayrollNotice: parsed.data.acceptedPayrollNotice,
        now: deps.clock.now(),
      });
      if (!plan.ok) return sendDomainError(reply, plan.error);
      const result = await withPanelWrite(request, deps, (tx) =>
        createAccessRepo(tx).reactivateAccountant(caller.tenantId, id, plan.value.audit),
      );
      if (result === "not_found") return notFound(reply);
      return sendCurrent(reply, caller.tenantId, id);
    },
  );
};
