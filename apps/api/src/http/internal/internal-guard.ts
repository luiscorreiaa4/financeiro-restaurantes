import { type Clock, hasFreshSecondFactor, isInternalStaff } from "@app/core";
import type { InternalErrorCode } from "@app/core/contracts";
import type { onRequestAsyncHookHandler } from "fastify";
import type { AuthGateway } from "../../modules/auth/check-session";
import { authError } from "../auth/auth-messages";
import { toWebHeaders } from "../auth/require-session";

declare module "fastify" {
  interface FastifyRequest {
    /** Preenchida por `requireInternalStaff`; nas rotas sem ela fica `null`. */
    internalActor: { readonly userId: string; readonly email: string } | null;
  }
}

export interface InternalGuardDeps {
  readonly gateway: Pick<AuthGateway, "readSession">;
  /** `INTERNAL_STAFF_EMAILS` (RF38.Obs1). */
  readonly internalStaff: ReadonlySet<string>;
  readonly clock: Pick<Clock, "now">;
}

const refused = (code: InternalErrorCode) => ({ code });

/**
 * A porta do painel interno (RF38.Obs1): sessão válida, e-mail na lista e segundo fator nesta
 * sessão há menos de 12 h. Não olha vínculo nem `fr_ctx`: a equipe não age dentro de uma empresa.
 * A lista vem antes do segundo fator, para quem é de fora não saber que ela existe. Roda em
 * `onRequest`, antes de o corpo ser lido: só olha cabeçalhos, e quem não passou nunca recebe erro
 * de corpo (nem tem o corpo processado).
 */
export function requireInternalStaff(deps: InternalGuardDeps): onRequestAsyncHookHandler {
  return async (request, reply) => {
    const session = await deps.gateway.readSession(toWebHeaders(request));
    if (session === null) return reply.code(401).send(authError(401));
    if (!isInternalStaff(session.email, deps.internalStaff)) {
      return reply.code(403).send(refused("forbidden"));
    }
    if (
      !session.twoFactorEnabled ||
      !hasFreshSecondFactor(session.secondFactorAt, deps.clock.now())
    ) {
      return reply.code(403).send(refused("internal_second_factor_required"));
    }
    request.internalActor = { userId: session.userId, email: session.email };
  };
}
