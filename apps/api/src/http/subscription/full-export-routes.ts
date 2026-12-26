import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { type Clock, decideAccountAction, type ExportFileStore, effectiveAccount } from "@app/core";
import {
  EXPORT_LINK_TTL_SECONDS,
  type ExportStatus,
  type FullExportErrorCode,
  fullExportCreateResponseSchema,
  fullExportLinkResponseSchema,
  fullExportPackageSchema,
  fullExportRequestSchema,
} from "@app/core/contracts";
import {
  AccountAccessError,
  cancellationGeneration,
  exportsRepo,
  type FileGate,
  findPackage,
  listPackageParts,
  type PackageRow,
  type PartRow,
  readAccount,
  savePartLink,
  type Transaction,
} from "@app/db";
import type {
  FastifyInstance,
  FastifyPluginAsync,
  FastifyReply,
  FastifyRequest,
  preHandlerAsyncHookHandler,
} from "fastify";
import { z } from "zod";
import {
  type createFullExport,
  TooManyPendingPackages,
} from "../../modules/subscription/full-export";
import {
  authorityOf,
  createOwnerAccess,
  type OwnerAccessDeps,
  refuse,
  type SubscriptionCaller,
} from "../../modules/subscription/subscription-service";
import { admitDownload } from "../exports/exports-routes";
import {
  decoratePanelRequest,
  type PanelDeps,
  requirePanelContext,
  requirePermission,
  requireTenantRoute,
} from "../panel/panel-context";
import { panelCaller, subscriptionErrorHandler } from "./subscription-routes";

export interface FullExportDeps {
  readonly requestFullExport: ReturnType<typeof createFullExport>["requestFullExport"];
  /** Falso onde nenhum worker da assinatura roda: o pedido ficaria preso na fila. */
  readonly generationAvailable: boolean;
  readonly store: Pick<ExportFileStore, "get">;
  /** Dreno do encerramento (RF37.R6), o mesmo da exportação comum. */
  readonly gate: Pick<FileGate, "enter">;
}

export type FullExportRoutesDeps = PanelDeps & FullExportDeps & { readonly clock: Clock };

const idSchema = z.uuid();
const param = (request: FastifyRequest, name: string) => {
  const id = idSchema.safeParse((request.params as Record<string, unknown>)[name]);
  if (!id.success) throw refuse(404, "not_found");
  return id.data;
};

/** Só o pacote pronto entrega, e só a cópia dentro do prazo (RF29.R5). */
const isAvailable = (pkg: PackageRow, part: PartRow, now: Date) =>
  pkg.status === "ready" &&
  part.fileKey !== null &&
  part.expiresAt !== null &&
  part.expiresAt > now;

/**
 * O banco guarda só este resumo. Ele cobre o caminho inteiro (família de rotas, vínculo, pacote e
 * parte), a pessoa e a empresa: o token não serve em nenhum outro lugar.
 */
const linkHash = (path: string, caller: SubscriptionCaller, token: string) =>
  createHash("sha256")
    .update(JSON.stringify(["full-export-link-v1", path, caller.tenantId, caller.userId, token]))
    .digest("hex");

const sameHash = (a: string, b: string) =>
  a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/**
 * Pacote integral do dono (RF37.R6, Spec §7), sob `/api/subscription/exports` na sessão completa e
 * `/api/restricted/owned/:membershipId/exports` para o dono sem unidade. Cada operação reautoriza
 * sessão, vínculo, papel, situação e geração na própria transação. Pacote alheio responde 404.
 */
export function registerFullExport(
  app: FastifyInstance,
  options: {
    readonly deps: FullExportDeps & OwnerAccessDeps;
    readonly route: string;
    readonly guards: preHandlerAsyncHookHandler[];
    /** Download é navegação: só cookies, sem `X-Context`. */
    readonly downloadGuards: preHandlerAsyncHookHandler[];
    readonly callerOf: (request: FastifyRequest) => SubscriptionCaller;
    /** O caminho real da família para este dono, com ids do servidor. */
    readonly pathOf: (caller: SubscriptionCaller) => string;
  },
) {
  const { deps, route, guards, downloadGuards, callerOf, pathOf } = options;
  const { asOwner, authorize } = createOwnerAccess(deps);

  /**
   * O pacote do próprio dono que ainda pode ser entregue. O automático exige a geração vigente do
   * cancelamento; o pedido por ele, a leitura comum, que acaba em D90.
   */
  async function ownPackage(tx: Transaction, caller: SubscriptionCaller, id: string) {
    const { tenantId, userId } = caller;
    const pkg = await findPackage(tx, tenantId, id);
    if (pkg === null || pkg.userId !== userId) throw refuse(404, "not_found");
    const automatic = pkg.clientRequestId === null;
    const account = effectiveAccount(await readAccount(tx, tenantId), deps.clock.now());
    if (automatic) {
      const current =
        account.status === "canceled" &&
        pkg.generation !== null &&
        pkg.generation === (await cancellationGeneration(tx, tenantId));
      if (!current) throw refuse(404, "not_found");
    }
    const intent = automatic ? "delivery" : "full_export";
    const decision = decideAccountAction(account, authorityOf(caller), intent);
    if (!decision.allowed) throw new AccountAccessError(decision.reason);
    return { pkg, parts: await listPackageParts(tx, tenantId, pkg.id) };
  }

  async function ownPart(tx: Transaction, caller: SubscriptionCaller, id: string, partId: string) {
    const { pkg, parts } = await ownPackage(tx, caller, id);
    const part = parts.find((candidate) => candidate.id === partId);
    if (!part) throw refuse(404, "not_found");
    const path = `${pathOf(caller)}/${pkg.id}/parts/${part.id}/download`;
    return { pkg, part, path };
  }

  app.post(route, { preHandler: guards }, async (request, reply) => {
    const body = fullExportRequestSchema.safeParse(request.body);
    if (!body.success) throw refuse(400, "invalid_request");
    const caller = callerOf(request);
    const ref = await deps
      .requestFullExport(caller, body.data.clientRequestId, (run) =>
        asOwner(caller, async (tx) => {
          await authorize(tx, caller, "full_export");
          if (!deps.generationAvailable) throw refuse(503, "service_unavailable");
          return run(tx);
        }),
      )
      .catch((error: unknown) => {
        throw error instanceof TooManyPendingPackages ? refuse(429, "rate_limited") : error;
      });
    return reply
      .code(ref.created ? 202 : 200)
      .send(fullExportCreateResponseSchema.parse({ id: ref.id, status: ref.status }));
  });

  app.get(`${route}/:id`, { preHandler: guards }, async (request) => {
    const caller = callerOf(request);
    const id = param(request, "id");
    return asOwner(caller, async (tx) => {
      const { pkg, parts } = await ownPackage(tx, caller, id);
      const now = deps.clock.now();
      const failure: FullExportErrorCode =
        pkg.errorCode === "forbidden" ? "forbidden" : "generation_failed";
      return fullExportPackageSchema.parse({
        id: pkg.id,
        status: pkg.status as ExportStatus,
        parts: parts.map((part) => ({
          id: part.id,
          position: part.position,
          rowCount: part.rowCount,
          available: isAvailable(pkg, part, now),
          expiresAt: part.expiresAt?.toISOString() ?? null,
        })),
        errorCode: pkg.status === "failed" ? failure : null,
      });
    });
  });

  app.post(`${route}/:id/parts/:partId/link`, { preHandler: guards }, async (request) => {
    const caller = callerOf(request);
    const id = param(request, "id");
    const partId = param(request, "partId");
    return asOwner(caller, async (tx) => {
      const { pkg, part, path } = await ownPart(tx, caller, id, partId);
      const now = deps.clock.now();
      if (!isAvailable(pkg, part, now) || part.expiresAt === null)
        throw refuse(410, "link_expired");
      const token = randomBytes(32).toString("base64url");
      const linkExpiresAt = new Date(
        Math.min(now.getTime() + EXPORT_LINK_TTL_SECONDS * 1000, part.expiresAt.getTime()),
      );
      const link = { linkHash: linkHash(path, caller, token), linkExpiresAt };
      if (!(await savePartLink(tx, caller.tenantId, part, link))) throw refuse(410, "link_expired");
      return fullExportLinkResponseSchema.parse({
        url: `${path}?t=${token}`,
        expiresAt: linkExpiresAt.toISOString(),
      });
    });
  });

  /** Dono, pacote, geração, cópia e link, conferidos juntos. Sem dizer qual parte do link falhou. */
  async function deliverable(tx: Transaction, caller: SubscriptionCaller, request: FastifyRequest) {
    const { pkg, part, path } = await ownPart(
      tx,
      caller,
      param(request, "id"),
      param(request, "partId"),
    );
    const now = deps.clock.now();
    const token = (request.query as { t?: unknown }).t;
    const valid =
      isAvailable(pkg, part, now) &&
      typeof token === "string" &&
      part.linkHash !== null &&
      part.linkExpiresAt !== null &&
      part.linkExpiresAt >= now &&
      sameHash(linkHash(path, caller, token), part.linkHash);
    if (!valid || part.fileKey === null) throw refuse(410, "link_expired");
    return { packageId: pkg.id, fileKey: part.fileKey, number: part.position + 1 };
  }

  app.get(
    `${route}/:id/parts/:partId/download`,
    { preHandler: downloadGuards },
    async (request, reply: FastifyReply) => {
      const caller = callerOf(request);
      const { fileKey } = await asOwner(caller, (tx) => deliverable(tx, caller, request));
      if (!(await admitDownload(deps.gate, caller.tenantId, reply)))
        throw refuse(410, "link_expired");
      const bytes = await deps.store.get(fileKey);
      if (bytes === null) throw refuse(410, "link_expired");
      // A leitura pode demorar: nada sai se o acesso, o link ou a cópia mudaram enquanto isso.
      const { number } = await asOwner(caller, async (tx) => {
        const current = await deliverable(tx, caller, request);
        if (current.fileKey !== fileKey) throw refuse(410, "link_expired");
        await exportsRepo.audit(tx, {
          tenantId: caller.tenantId,
          actorId: caller.userId,
          action: "export_downloaded",
          exportId: current.packageId,
          metadata: { content: "integral", part: current.number },
        });
        return current;
      });
      return reply
        .header("Content-Type", "application/zip")
        .header(
          "Content-Disposition",
          `attachment; filename="exportacao-completa_parte-${number}.zip"`,
        )
        .header("Cache-Control", "no-store")
        .header("X-Content-Type-Options", "nosniff")
        .send(Buffer.from(bytes));
    },
  );
}

/** Pacote integral na sessão completa: `/api/subscription/exports*`. */
export const fullExportRoutes: FastifyPluginAsync<{ deps: FullExportRoutesDeps }> = async (
  app,
  { deps },
) => {
  decoratePanelRequest(app);
  if (!app.hasRequestDecorator("session")) app.decorateRequest("session", null);
  app.setErrorHandler(subscriptionErrorHandler);
  // Depois de D90 a entrega continua; quem recusa o resto é a decisão de cada operação.
  const context = requirePanelContext(deps, "delivery");
  const owner = requirePermission("subscription:manage");
  registerFullExport(app, {
    deps,
    route: "/api/subscription/exports",
    guards: [context, requireTenantRoute(), owner],
    downloadGuards: [
      context,
      async (request, reply) => {
        if (request.panel?.source === "invalid_cookie")
          return reply.code(403).send({ code: "context_invalid" });
      },
      owner,
    ],
    callerOf: panelCaller,
    pathOf: () => "/api/subscription/exports",
  });
};
