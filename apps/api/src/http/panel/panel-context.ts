import {
  type AccountStatus,
  type Action,
  accountAllows,
  type ContextSource,
  can,
  decideAccountAction,
  effectiveAccount,
  formatContextValue,
  isInternalStaff,
  type PanelContext,
  type PlanCatalog,
  parseContextValue,
  resolvePanelContext,
} from "@app/core";
import {
  AccountAccessError,
  assertPanelSessionIn,
  assertWritableIn,
  type Database,
  type PanelAccessStore,
  type PanelAccountMembership,
  PanelSessionExpired,
  PlanCapacityError,
  readAccount,
  type Transaction,
  withTenant,
} from "@app/db";
import { DrizzleQueryError } from "drizzle-orm";
import type {
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
  preHandlerAsyncHookHandler,
} from "fastify";
import type {
  AuthGateway,
  AuthSession,
  CheckEntry,
  CheckSession,
} from "../../modules/auth/check-session";
import { authError } from "../auth/auth-messages";
import { toWebHeaders } from "../auth/require-session";

export type PanelRequestContext = PanelContext & {
  source: ContextSource;
  companies: readonly PanelAccountMembership[];
};

declare module "fastify" {
  interface FastifyRequest {
    /** Preenchida por `requirePanelContext`; nas rotas sem ela fica `null`. */
    panel: PanelRequestContext | null;
  }
}

/** O que as rotas do painel recebem da composição: sessão, vínculos e o banco do papel `app`. */
export interface PanelDeps {
  readonly checkSession: CheckSession;
  readonly clock?: { now(): Date };
  readonly planCatalog?: PlanCatalog;
  /** Aceita também o modo restrito (DD-33); só `GET /api/me` o usa. */
  readonly checkEntry: CheckEntry;
  readonly access: PanelAccessStore;
  /** Banco do papel `app` (RLS): dado de tenant só dentro de `withTenant` (regra 2). */
  readonly appDb: Database;
  /** Cookie `__Secure-` e atributo `Secure` (fora de development). */
  readonly secure: boolean;
}

/** Um ano, em segundos (RF02.CA06: o contexto lembrado sobrevive entre sessões). */
const CONTEXT_MAX_AGE = 31_536_000;

export const CONTEXT_COOKIE = (secure: boolean): "fr_ctx" | "__Secure-fr_ctx" =>
  secure ? "__Secure-fr_ctx" : "fr_ctx";

/** Valor já no formato `<tenantId>.<unitId|all>` (validado por quem chama). */
export function contextCookieHeader(value: string, secure: boolean): string {
  const parts = [
    `${CONTEXT_COOKIE(secure)}=${value}`,
    `Max-Age=${CONTEXT_MAX_AGE}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

/** Apaga o contexto lembrado (login, cadastro e sair): a próxima pessoa nunca herda a empresa. */
export function expiredContextCookie(secure: boolean): string {
  return `${CONTEXT_COOKIE(secure)}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
}

/** Lê o cookie de contexto; ausente ou fora do formato vale como ausente, nunca erro. */
export function readContextCookie(
  request: FastifyRequest,
  secure: boolean,
): { tenantId: string; unitId: string } | null {
  const header = request.headers.cookie;
  if (typeof header !== "string") return null;
  const name = CONTEXT_COOKIE(secure);
  for (const piece of header.split(";")) {
    const eq = piece.indexOf("=");
    if (eq < 0) continue;
    if (piece.slice(0, eq).trim() !== name) continue;
    return parseContextValue(piece.slice(eq + 1).trim());
  }
  return null;
}

/** Decora `request.panel` uma vez só (vários plugins podem pedir). */
export function decoratePanelRequest(app: FastifyInstance): void {
  if (!app.hasRequestDecorator("panel")) app.decorateRequest("panel", null);
}

function requirePanel(request: FastifyRequest): PanelRequestContext {
  if (request.panel == null) throw new Error("requirePanelContext não preencheu o contexto");
  return request.panel;
}

/**
 * Sessão válida e contexto efetivo (cookie ou fallback). 401 sem sessão ou sem nenhum vínculo
 * de painel (DD-25, RF02.CA07). Nunca loga o cookie (regra 9).
 */
export function requirePanelContext(
  deps: {
    checkSession: CheckSession;
    access: PanelAccessStore;
    secure: boolean;
  },
  allowLimited?: "support" | "context" | "delivery" | "reverse",
): preHandlerAsyncHookHandler {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const result = await deps.checkSession(toWebHeaders(request));
    if (!result.ok) return reply.code(401).send(authError(401));
    return loadPanelContext(request, reply, deps, result, allowLimited !== undefined);
  };
}

/**
 * Só para `GET /api/me`: aceita também a sessão restrita (DD-33), que recebe apenas quem é
 * (`access: "restricted"`), sem vínculo, contexto nem `fr_ctx`. A equipe do produto sem empresa
 * que sirva ao painel recebe `access: "internal"` (C7). O acesso completo segue o caminho de
 * `requirePanelContext`, sem checar a sessão duas vezes.
 */
export function requireMeEntry(deps: {
  checkEntry: CheckEntry;
  access: PanelAccessStore;
  secure: boolean;
  gateway: Pick<AuthGateway, "readSession">;
  internalStaff: ReadonlySet<string>;
}): preHandlerAsyncHookHandler {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const headers = toWebHeaders(request);
    const entry = await deps.checkEntry(headers);
    if (entry.ok && entry.access === "full") {
      return loadPanelContext(request, reply, deps, entry, true);
    }
    // `checkEntry` recusa quem tem vínculo que não serve ao painel; a equipe ainda tem sessão.
    const session = entry.ok ? entry.session : await deps.gateway.readSession(headers);
    if (session === null) return reply.code(401).send(authError(401));
    const internalStaff = isInternalStaff(session.email, deps.internalStaff);
    if (entry.ok && entry.setCookies.length > 0) reply.header("set-cookie", entry.setCookies);
    const { userId, name, email } = session;
    if (internalStaff && (!entry.ok || entry.reason === "no_membership")) {
      return reply.send({ access: "internal", userId, name, email, internalStaff });
    }
    if (!entry.ok) return reply.code(401).send(authError(401));
    const { reason } = entry;
    return reply.send({ access: "restricted", reason, userId, name, email, internalStaff });
  };
}

async function loadPanelContext(
  request: FastifyRequest,
  reply: FastifyReply,
  deps: { access: PanelAccessStore; secure: boolean },
  result: { session: AuthSession; setCookies: string[] },
  allowLimited: boolean,
) {
  if (result.setCookies.length > 0) reply.header("set-cookie", result.setCookies);
  let memberships: PanelAccountMembership[];
  try {
    memberships = await deps.access.listPanelMemberships(result.session.userId);
  } catch (error) {
    // Só o tipo do erro: a mensagem do driver traz SQL e parâmetros (regra 9).
    request.log.error(
      { errorName: error instanceof Error ? error.name : typeof error },
      "falha ao ler os vínculos do painel",
    );
    return reply.code(500).send({ code: "internal" });
  }
  const resolution = resolvePanelContext(memberships, readContextCookie(request, deps.secure));
  if (!resolution.ok) return reply.code(401).send(authError(401));
  // CONVIDADO vira ATIVO na primeira requisição em que o vínculo serve ao contexto, só nesta
  // empresa (RF05.R8, DD-51). Se a ativação falhar, a requisição falha: a próxima tenta de novo.
  const { membershipId } = resolution.context;
  const chosen = memberships.find((c) => c.membershipId === membershipId);
  if (chosen?.limitedAccess && !allowLimited) return reply.code(403).send({ code: "forbidden" });
  if (chosen?.status === "invited") {
    try {
      await deps.access.activateInvited({
        tenantId: chosen.tenantId,
        membershipId,
        userId: result.session.userId,
      });
    } catch (error) {
      request.log.error(
        { errorName: error instanceof Error ? error.name : typeof error },
        "falha ao ativar o vínculo convidado",
      );
      return reply.code(500).send({ code: "internal" });
    }
  }
  request.session = result.session;
  request.panel = {
    ...resolution.context,
    source: resolution.source,
    companies: resolution.companies,
  };
}

/** Rotas de dado de tenant: cookie inválido é 403; `X-Context` velho é 409 (duas abas). */
export function requireTenantRoute(): preHandlerAsyncHookHandler {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const panel = requirePanel(request);
    if (panel.source === "invalid_cookie") {
      return reply.code(403).send({ code: "context_invalid" });
    }
    const raw = request.headers["x-context"];
    const sent = parseContextValue(typeof raw === "string" ? raw : null);
    if (sent === null || formatContextValue(sent) !== formatContextValue(panel)) {
      return reply.code(409).send({ code: "context_changed" });
    }
  };
}

export function requirePermission(action: Action): preHandlerAsyncHookHandler {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const panel = requirePanel(request);
    const unitId = panel.unitId === "all" ? undefined : panel.unitId;
    if (!can(panel.actor, action, { unitId })) {
      return reply.code(403).send({ code: "forbidden" });
    }
  };
}

export function requireWritable(): preHandlerAsyncHookHandler {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const panel = requirePanel(request);
    const status: AccountStatus = panel.accountStatus;
    if (!accountAllows(status, panel.actor.role).write) {
      return reply.code(403).send({ code: "account_read_only" });
    }
  };
}

/** O repositório recebe a própria transação. withTenant aninhado usa SAVEPOINT
 * na mesma conexão. O callback pode ser repetido. Resposta, convite e fila só após o commit. */
export function withPanelWrite<T>(
  request: FastifyRequest,
  deps: PanelDeps,
  run: (tx: Transaction) => Promise<T>,
  intent: "business_write" | "support_grant" | "support_revoke" = "business_write",
) {
  const panel = requirePanel(request);
  if (!request.session) throw new AccountAccessError("forbidden");
  const { sessionId } = request.session;
  const writer = {
    kind: "panel" as const,
    userId: request.session.userId,
    membershipId: panel.membershipId,
    unitId: panel.unitId,
  };
  const attempt = () =>
    withTenant(deps.appDb, panel.tenantId, async (tx) => {
      const clock = deps.clock ?? { now: () => new Date() };
      await assertWritableIn(tx, panel.tenantId, writer, intent, clock, panel.actor);
      const expiry = await assertPanelSessionIn(tx, panel.tenantId, writer, sessionId, clock);
      const result = await run(tx);
      // Uma trava do recurso também pode atravessar o vencimento. O próprio comando
      // pode ter reduzido o acesso do ator, por isso só reavaliamos a conta aqui.
      const current = effectiveAccount(await readAccount(tx, panel.tenantId), clock.now());
      if (!(expiry > clock.now())) throw new PanelSessionExpired();
      const decision = decideAccountAction(current, panel.actor, intent);
      if (!decision.allowed) throw new AccountAccessError(decision.reason);
      return result;
    });
  // Donos de empresas distintas podem tentar revogar a sessão um do outro.
  // Após o rollback do deadlock, reautorize a escrita inteira uma única vez.
  return attempt().catch((error: unknown) => {
    const pg = error instanceof DrizzleQueryError ? error.cause : error;
    if (!(pg instanceof Error && "code" in pg && pg.code === "40P01")) throw error;
    return attempt();
  });
}

export function sendAccountDenial(error: unknown, reply: FastifyReply) {
  if (error instanceof PanelSessionExpired) {
    reply.code(401).send(authError(401));
    return true;
  }
  if (error instanceof PlanCapacityError) {
    reply.code(422).send({ code: "plan_limits_exceeded", ...error.excess });
    return true;
  }
  if (!(error instanceof AccountAccessError)) return false;
  reply.code(403).send({ code: error.reason === "forbidden" ? "forbidden" : "account_read_only" });
  return true;
}
