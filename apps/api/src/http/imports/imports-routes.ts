import { createHash } from "node:crypto";
import {
  type Clock,
  can,
  DOCUMENT_MAX_BYTES,
  type EntryStore,
  type ImportRecord,
  type ImportRepo,
  type ImportRowRecord,
  type ImportView,
  type ImportViewer,
  type ItemCategorizer,
  type JobQueue,
  type MediaStore,
  type PanelWriteProof,
} from "@app/core";
import {
  IMPORT_ERROR_CODES,
  IMPORT_MAPPABLE_KINDS,
  IMPORT_PREVIEW_ROWS,
  IMPORT_ROWS_PAGE,
  type ImportItem,
  type ImportRowItem,
  importConfirmBodySchema,
  importDecisionBodySchema,
  importDetailResponseSchema,
  importItemSchema,
  importListQuerySchema,
  importListResponseSchema,
  importMappingBodySchema,
  importNfeRefusalSchema,
  importResponseSchema,
  importRowSchema,
  importRowsQuerySchema,
  importRowsResponseSchema,
  importUndoResponseSchema,
  importUploadQuerySchema,
  importUploadResponseSchema,
} from "@app/core/contracts";
import {
  accountAuthorityIn,
  createImportRepo,
  IMPORTS_CLIENT_REQUEST_UNIQUE,
  isUniqueViolation,
  units as unitsTable,
} from "@app/db";
import { and, eq } from "drizzle-orm";
import type { FastifyError, FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { enqueueAnalyzeImport, enqueueApplyImport } from "../../modules/imports/queues";
import { redactCells } from "../../modules/imports/read-grid";
import { finishPanelNfe } from "../../modules/imports/register-panel-nfe";
import { createUndoImport, type UndoImportErrorCode } from "../../modules/imports/undo-import";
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

export type ImportsRoutesDeps = PanelDeps & {
  readonly clock: Clock;
  readonly imports: ImportRepo;
  readonly media: MediaStore;
  readonly queue: JobQueue;
  readonly store: EntryStore;
  /** Só do XML pelo painel; sem ele os itens vão para "Outras despesas". */
  readonly itemCategorizer: ItemCategorizer | null;
  /** UUID v7 do lote. */
  readonly newId: () => string;
};

const idSchema = z.uuid();
const positionSchema = z.coerce.number().int().min(0).max(1_000_000);

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  xml: "application/xml",
  ofx: "application/x-ofx",
};

const UNDO_STATUS: Readonly<Record<UndoImportErrorCode, number>> = {
  not_found: 404,
  forbidden: 403,
  invalid_state: 409,
  undo_window_closed: 409,
  import_has_restricted: 403,
  conflict: 409,
};

interface Caller {
  readonly tenantId: string;
  readonly membershipId: string;
  readonly sessionId: string;
  readonly contextUnitId: string;
  readonly viewer: ImportViewer;
}

/** Empresa e ator vêm do contexto revalidado, nunca do corpo, da URL ou do cabeçalho. */
function callerOf(request: FastifyRequest): Caller {
  if (request.panel == null || request.session == null) {
    throw new Error("requirePanelContext não preencheu o contexto");
  }
  return {
    tenantId: request.panel.tenantId,
    membershipId: request.panel.membershipId,
    sessionId: request.session.sessionId,
    contextUnitId: request.panel.unitId,
    viewer: { userId: request.session.userId, actor: request.panel.actor },
  };
}

const isMappable = (kind: string) => (IMPORT_MAPPABLE_KINDS as readonly string[]).includes(kind);

function toItem({ summary, canSeeRows }: ImportView): ImportItem {
  const { errorCode } = summary;
  return importItemSchema.parse({
    id: summary.id,
    unitId: summary.unitId,
    unitName: summary.unitName,
    kind: summary.kind,
    status: summary.status,
    source: summary.source,
    fileName: summary.fileName,
    fileSize: summary.fileSize,
    mapping: canSeeRows ? summary.mapping : null,
    mappingSource: summary.mappingSource,
    rowCount: summary.rowCount,
    importedCount: summary.importedCount,
    duplicateCount: summary.duplicateCount,
    errorCount: summary.errorCount,
    errorCode:
      errorCode === null
        ? null
        : (IMPORT_ERROR_CODES.find((code) => code === errorCode) ?? "job_failed"),
    version: summary.version,
    createdBy: { id: summary.createdBy, name: summary.createdByName },
    createdAt: summary.createdAt,
    confirmedAt: summary.confirmedAt,
    completedAt: summary.completedAt,
    undoneAt: summary.undoneAt,
    canSeeRows,
  });
}

const toRow = (row: ImportRowRecord): ImportRowItem =>
  importRowSchema.parse({
    position: row.position,
    cells: redactCells(row.cells, "any"),
    occurredOn: row.occurredOn,
    description: row.description,
    amountCents: row.amountCents,
    direction: row.direction,
    categoryName: row.categoryName,
    paymentMethodName: row.paymentMethodName,
    salesChannelName: row.salesChannelName,
    supplierName: row.supplierName,
    orders: row.orders,
    paidOn: row.paidOn,
    status: row.status,
    errorCode: row.errorCode,
    decision: row.decision,
    flags: row.flags,
    matchEntryId: row.matchEntryId,
    matchKind: row.matchKind,
    candidateEntryIds: row.candidateEntryIds,
  });

/**
 * Importação do painel (E14b, RF35, DD-48). Planilha: dono e gerente (`import:data`); XML de NF-e:
 * também o lançador (`fiscal:send_xml`), processado na própria requisição. Toda rota por id chama
 * `findForActor` antes de qualquer outra leitura (o repositório só recorta ali), e quem não vê as
 * linhas recebe só contagens e não confirma, não remapeia nem decide. Erros só com `{ code }` (a
 * recusa do XML leva também o lote); nada de nome, conteúdo ou valor do arquivo em log (regra 9).
 */
export const importsRoutes: FastifyPluginAsync<{ deps: ImportsRoutesDeps }> = async (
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
      request.log.error({ errorName: error.name, errorCode: error.code }, "falha na importação");
      return reply.code(500).send({ code: "internal" });
    }
    return reply.code(status).send({ code: status === 413 ? "file_too_large" : "invalid_request" });
  });

  // O arquivo vem como corpo bruto; o parser vale só dentro deste plugin.
  app.addContentTypeParser(
    "application/octet-stream",
    { parseAs: "buffer", bodyLimit: DOCUMENT_MAX_BYTES },
    (_request, body, done) => done(null, body),
  );

  const base = [requirePanelContext(deps), requireTenantRoute()];
  const read = [...base, requirePermission("import:data")];
  const write = [...read, requireWritable()];

  const undoImport = createUndoImport(deps);

  const refuse = (reply: FastifyReply, status: number, code: string) =>
    reply.code(status).send({ code });
  const notFound = (reply: FastifyReply) => refuse(reply, 404, "not_found");

  /** O lote do `:id` no recorte do ator, ou `null` (outra empresa e outra unidade respondem igual). */
  async function visible(request: FastifyRequest): Promise<ImportView | null> {
    const id = idSchema.safeParse((request.params as { id?: unknown }).id);
    if (!id.success) return null;
    const { tenantId, viewer } = callerOf(request);
    return deps.imports.findForActor(tenantId, id.data, viewer);
  }

  async function reread(caller: Caller, importId: string): Promise<ImportItem> {
    const view = await deps.imports.findForActor(caller.tenantId, importId, caller.viewer);
    if (!view) throw new Error("o lote sumiu depois da escrita");
    return toItem(view);
  }

  /**
   * O job vai DEPOIS do commit. No primeiro envio, fila fora não pode deixar o lote parado: vira
   * `failed` (só se ainda está nesta versão). No reenvio nada muda, porque o job do primeiro envio
   * pode estar na fila. `false` quando falhou.
   */
  async function enqueue(
    request: FastifyRequest,
    phase: "analyzing" | "importing",
    job: { tenantId: string; importId: string },
    version: number,
    onFailure: "mark_failed" | "keep",
  ): Promise<boolean> {
    try {
      const send = phase === "analyzing" ? enqueueAnalyzeImport : enqueueApplyImport;
      await send(deps.queue, job, version);
      return true;
    } catch (error) {
      request.log.error(
        { errorName: error instanceof Error ? error.name : typeof error },
        "falha ao enfileirar a importação",
      );
      if (onFailure === "mark_failed") {
        await deps.imports
          .markFailed(job.tenantId, job.importId, "queue_unavailable", phase, version)
          .catch((failure: unknown) => {
            request.log.error(
              { errorName: failure instanceof Error ? failure.name : typeof failure },
              "falha ao marcar a importação como falha",
            );
          });
      }
      return false;
    }
  }

  /** Remove chave de tentativa rejeitada com propriedade comprovada. Nunca falha a resposta. */
  async function deleteOrphan(
    request: FastifyRequest,
    tenantId: string,
    key: string,
  ): Promise<void> {
    try {
      await deps.media.delete({ tenantId, key });
    } catch (error) {
      request.log.error(
        { errorName: error instanceof Error ? error.name : typeof error },
        "falha ao remover arquivo órfão da importação",
      );
    }
  }

  /**
   * Em erro durante criação (commit incerto), só remove se o banco confirmar que o lote não foi
   * gravado nem referencia esta chave. Se a conferência falhar, preserva o arquivo para o dreno.
   */
  async function cleanupIfUnreferenced(
    request: FastifyRequest,
    tenantId: string,
    importId: string,
    userId: string,
    clientRequestId: string,
    key: string,
  ): Promise<void> {
    try {
      const [byId, byKey] = await Promise.all([
        deps.imports.findRecord(tenantId, importId),
        deps.imports.findByClientRequest(tenantId, userId, clientRequestId),
      ]);
      if (byId?.fileKey === key || byKey?.fileKey === key) return;
      await deleteOrphan(request, tenantId, key);
    } catch (error) {
      request.log.error(
        { errorName: error instanceof Error ? error.name : typeof error },
        "commit incerto na importação: arquivo preservado",
      );
    }
  }

  /** XML: registra na própria requisição e responde com o lote concluído ou com a recusa. */
  async function processNfe(
    reply: FastifyReply,
    caller: Caller,
    record: ImportRecord,
    created: 200 | 201,
  ) {
    const panelWrite: PanelWriteProof = {
      membershipId: caller.membershipId,
      userId: caller.viewer.userId,
      sessionId: caller.sessionId,
      contextUnitId: caller.contextUnitId,
      actor: caller.viewer.actor,
      clock: deps.clock,
      requiredAction: "fiscal:send_xml",
    };
    const outcome = await finishPanelNfe(deps, { record, viewer: caller.viewer, panelWrite });
    const item = await reread(caller, record.id);
    if (outcome.kind === "completed") {
      return reply
        .code(created)
        .send(importUploadResponseSchema.parse({ item, missingCnpj: outcome.missingCnpj }));
    }
    const { code, registeredAt, userName } = outcome.error;
    return reply.code(code === "nfe_duplicate" ? 409 : 422).send(
      importNfeRefusalSchema.parse({
        code,
        item,
        ...(registeredAt ? { registeredAt: registeredAt.toISOString() } : {}),
        ...(userName !== undefined ? { registeredBy: userName } : {}),
      }),
    );
  }

  /** Repetição da chave: o mesmo lote, pelo recorte atual; termina o que ficou pelo caminho. */
  async function replay(
    request: FastifyRequest,
    reply: FastifyReply,
    caller: Caller,
    record: ImportRecord,
  ) {
    if (record.kind !== "nfe_xml" && !can(caller.viewer.actor, "import:data")) {
      return refuse(reply, 403, "forbidden");
    }
    const view = await deps.imports.findForActor(caller.tenantId, record.id, caller.viewer);
    if (!view) return refuse(reply, 409, "already_submitted");
    if (record.kind === "nfe_xml" && record.status === "importing") {
      return processNfe(reply, caller, record, 200);
    }
    // A API pode ter caído entre o commit e o enqueue: reenfileira com a mesma chave de job.
    if (record.status === "analyzing") {
      const job = { tenantId: caller.tenantId, importId: record.id };
      if (!(await enqueue(request, "analyzing", job, record.version, "keep"))) {
        return refuse(reply, 503, "queue_unavailable");
      }
    }
    return reply
      .code(200)
      .send(importUploadResponseSchema.parse({ item: toItem(view), missingCnpj: false }));
  }

  app.post(
    "/api/imports",
    {
      bodyLimit: DOCUMENT_MAX_BYTES,
      // Antes de ler o corpo: quem não pode enviar não faz a API guardar 10 MB.
      onRequest: [
        ...base,
        async (request: FastifyRequest, reply: FastifyReply) => {
          const { viewer } = callerOf(request);
          const isXml = (request.query as { kind?: unknown }).kind === "nfe_xml";
          const unit = request.panel?.unitId;
          const allowed = can(viewer.actor, isXml ? "fiscal:send_xml" : "import:data", {
            unitId: unit === "all" ? undefined : unit,
          });
          if (!allowed) return reply.code(403).send({ code: "forbidden" });
        },
        requireWritable(),
      ],
    },
    async (request, reply) => {
      const query = importUploadQuerySchema.safeParse(request.query);
      const key = idSchema.safeParse(request.headers["x-client-request-id"]);
      const bytes = request.body;
      if (!query.success || !key.success || !Buffer.isBuffer(bytes)) {
        return refuse(reply, 400, "invalid_request");
      }
      const { kind, unitId, fileName } = query.data;
      const caller = callerOf(request);
      const { tenantId, viewer } = caller;
      const { units } = viewer.actor;
      if (units !== "all" && !units.includes(unitId)) return notFound(reply);

      const byKey = () => deps.imports.findByClientRequest(tenantId, viewer.userId, key.data);
      const existing = await byKey();
      if (existing) return replay(request, reply, caller, existing);

      const catalog = await deps.store.loadCatalog(tenantId);
      const unit = catalog.units.find((candidate) => candidate.id === unitId);
      if (!unit) return notFound(reply);
      if (unit.status !== "active") return refuse(reply, 422, "unit_inactive");
      if (bytes.length === 0) return refuse(reply, 422, "empty_file");

      // A chave do arquivo é gerada pelo armazenamento: o nome enviado nunca vira caminho.
      const extension = fileName.slice(fileName.lastIndexOf(".") + 1).toLowerCase();
      const stored = await deps.media.put({
        tenantId,
        bytes,
        contentType:
          kind === "nfe_xml" ? "application/xml" : (CONTENT_TYPES[extension] ?? "text/csv"),
      });

      const newImportId = deps.newId();
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const requiredAction = kind === "nfe_xml" ? "fiscal:send_xml" : "import:data";
      type CreateOutcome =
        | { kind: "created"; record: ImportRecord }
        | { kind: "replay"; record: ImportRecord }
        | { kind: "not_found" }
        | { kind: "unit_inactive" }
        | { kind: "forbidden" };

      let outcome: CreateOutcome;
      try {
        outcome = await withPanelWrite(request, deps, async (tx) => {
          const txRepo = createImportRepo(tx);
          const already = await txRepo.findByClientRequest(tenantId, viewer.userId, key.data);
          if (already) return { kind: "replay", record: already } as const;
          if (!can(viewer.actor, requiredAction, { unitId })) {
            return { kind: "forbidden" } as const;
          }
          if (viewer.actor.units !== "all" && !viewer.actor.units.includes(unitId)) {
            return { kind: "not_found" } as const;
          }
          const [targetUnit] = await tx
            .select({ id: unitsTable.id, status: unitsTable.status })
            .from(unitsTable)
            .where(and(eq(unitsTable.tenantId, tenantId), eq(unitsTable.id, unitId)))
            .for("share");
          if (!targetUnit) return { kind: "not_found" } as const;
          if (targetUnit.status !== "active") return { kind: "unit_inactive" } as const;

          const created = await txRepo.create({
            id: newImportId,
            tenantId,
            unitId,
            kind,
            status: kind === "nfe_xml" ? "importing" : "analyzing",
            source: "web",
            clientRequestId: key.data,
            fileKey: stored.key,
            fileName,
            fileSha256: sha256,
            fileSize: bytes.length,
            createdBy: viewer.userId,
          });
          return { kind: "created", record: created } as const;
        });
      } catch (error) {
        if (isUniqueViolation(error, IMPORTS_CLIENT_REQUEST_UNIQUE)) {
          // Corrida com a mesma chave: a transação perdedora sumiu; relê em transação nova.
          const winner = await byKey();
          if (winner && winner.fileKey !== stored.key) {
            await deleteOrphan(request, tenantId, stored.key);
            return replay(request, reply, caller, winner);
          }
          if (winner) return replay(request, reply, caller, winner);
          await cleanupIfUnreferenced(
            request,
            tenantId,
            newImportId,
            viewer.userId,
            key.data,
            stored.key,
          );
          return refuse(reply, 409, "already_submitted");
        }
        await cleanupIfUnreferenced(
          request,
          tenantId,
          newImportId,
          viewer.userId,
          key.data,
          stored.key,
        );
        throw error;
      }

      if (outcome.kind === "replay") {
        if (outcome.record.fileKey !== stored.key) {
          await deleteOrphan(request, tenantId, stored.key);
        }
        return replay(request, reply, caller, outcome.record);
      }
      if (outcome.kind === "not_found") {
        await deleteOrphan(request, tenantId, stored.key);
        return notFound(reply);
      }
      if (outcome.kind === "unit_inactive") {
        await deleteOrphan(request, tenantId, stored.key);
        return refuse(reply, 422, "unit_inactive");
      }
      if (outcome.kind === "forbidden") {
        await deleteOrphan(request, tenantId, stored.key);
        return refuse(reply, 403, "forbidden");
      }
      const { record } = outcome;

      if (kind === "nfe_xml") return processNfe(reply, caller, record, 201);

      const job = { tenantId, importId: record.id };
      if (!(await enqueue(request, "analyzing", job, record.version, "mark_failed"))) {
        return refuse(reply, 503, "queue_unavailable");
      }
      const item = await reread(caller, record.id);
      return reply.code(202).send(importUploadResponseSchema.parse({ item, missingCnpj: false }));
    },
  );

  app.get("/api/imports", { preHandler: read }, async (request, reply) => {
    const query = importListQuerySchema.safeParse(request.query);
    if (!query.success) return refuse(reply, 400, "invalid_request");
    const { tenantId, viewer } = callerOf(request);
    const page = await deps.imports.list(tenantId, viewer, query.data.cursor);
    return importListResponseSchema.parse({
      items: page.items.map(toItem),
      nextCursor: page.nextCursor,
    });
  });

  app.get("/api/imports/:id", { preHandler: read }, async (request, reply) => {
    const view = await visible(request);
    if (!view) return notFound(reply);
    const caller = callerOf(request);
    const { tenantId, viewer } = caller;
    const { id, status, kind } = view.summary;
    // Durante a análise as linhas gravadas são as da leitura anterior: não aparecem.
    const showRows = view.canSeeRows && status !== "analyzing";
    const pending = status === "analyzing" || status === "awaiting_confirmation";
    const record = pending ? await deps.imports.findRecord(tenantId, id) : null;

    const [totals, rows, problems] = showRows
      ? await Promise.all([
          deps.imports.monthlyTotals(tenantId, id),
          deps.imports.rows(tenantId, id, { limit: IMPORT_PREVIEW_ROWS }),
          deps.imports.rows(tenantId, id, { status: "error", limit: IMPORT_PREVIEW_ROWS }),
        ])
      : [[], { rows: [] }, { rows: [] }];

    // Guardada pela análise: a requisição não abre o arquivo.
    const file =
      view.canSeeRows && status === "awaiting_confirmation" && isMappable(kind)
        ? (record?.preview ?? null)
        : null;

    const previous =
      record && kind !== "nfe_xml"
        ? await deps.imports.previousSameFile(tenantId, record.fileSha256, id)
        : null;
    // O id do lote anterior só para quem o enxerga.
    const previousVisible = previous
      ? await deps.imports.findForActor(tenantId, previous.id, viewer)
      : null;

    return importDetailResponseSchema.parse({
      item: toItem(view),
      totals,
      rows: rows.rows.map(toRow),
      problems: problems.rows.map(toRow),
      file,
      previousSameFile: previous
        ? {
            importId: previousVisible ? previous.id : null,
            status: previous.status,
            completedAt: previous.completedAt,
          }
        : null,
    });
  });

  app.get("/api/imports/:id/rows", { preHandler: read }, async (request, reply) => {
    const view = await visible(request);
    if (!view) return notFound(reply);
    if (!view.canSeeRows) return refuse(reply, 403, "forbidden");
    const query = importRowsQuerySchema.safeParse(request.query);
    if (!query.success) return refuse(reply, 400, "invalid_request");
    if (view.summary.status === "analyzing") {
      return importRowsResponseSchema.parse({ rows: [], nextCursor: null });
    }
    const page = await deps.imports.rows(callerOf(request).tenantId, view.summary.id, {
      status: query.data.status,
      cursor: query.data.cursor,
      limit: IMPORT_ROWS_PAGE,
    });
    return importRowsResponseSchema.parse({
      rows: page.rows.map(toRow),
      nextCursor: page.nextCursor,
    });
  });

  app.patch("/api/imports/:id/mapping", { preHandler: write }, async (request, reply) => {
    const id = idSchema.safeParse((request.params as { id?: unknown }).id);
    if (!id.success) return notFound(reply);
    const body = importMappingBodySchema.safeParse(request.body);
    if (!body.success) return refuse(reply, 400, "invalid_request");
    const caller = callerOf(request);
    const importId = id.data;
    const outcome = await withPanelWrite(request, deps, async (tx) => {
      const txRepo = createImportRepo(tx);
      const view = await txRepo.findForActor(caller.tenantId, importId, caller.viewer);
      if (!view) return { kind: "not_found" } as const;
      if (!view.canSeeRows) return { kind: "forbidden" } as const;
      await accountAuthorityIn(tx, caller.tenantId, {
        kind: "panel",
        membershipId: caller.membershipId,
        userId: caller.viewer.userId,
        unitId: view.summary.unitId,
      });
      const result = await txRepo.setMapping(
        caller.tenantId,
        importId,
        { mapping: body.data.mapping, kind: body.data.kind },
        body.data.expectedVersion,
      );
      return { kind: "done", result } as const;
    });
    if (outcome.kind === "not_found") return notFound(reply);
    if (outcome.kind === "forbidden") return refuse(reply, 403, "forbidden");
    if (!outcome.result.ok) {
      return refuse(
        reply,
        outcome.result.reason === "not_found" ? 404 : 409,
        outcome.result.reason,
      );
    }
    const job = { tenantId: caller.tenantId, importId };
    if (!(await enqueue(request, "analyzing", job, outcome.result.version, "mark_failed"))) {
      return refuse(reply, 503, "queue_unavailable");
    }
    const item = await reread(caller, importId);
    return reply.code(202).send(importResponseSchema.parse({ item }));
  });

  app.patch("/api/imports/:id/rows/:position", { preHandler: write }, async (request, reply) => {
    const id = idSchema.safeParse((request.params as { id?: unknown }).id);
    if (!id.success) return notFound(reply);
    const body = importDecisionBodySchema.safeParse(request.body);
    if (!body.success) return refuse(reply, 400, "invalid_request");
    const position = positionSchema.safeParse((request.params as { position?: unknown }).position);
    if (!position.success) return notFound(reply);
    const caller = callerOf(request);
    const importId = id.data;
    const outcome = await withPanelWrite(request, deps, async (tx) => {
      const txRepo = createImportRepo(tx);
      const view = await txRepo.findForActor(caller.tenantId, importId, caller.viewer);
      if (!view) return { kind: "not_found" } as const;
      if (!view.canSeeRows) return { kind: "forbidden" } as const;
      await accountAuthorityIn(tx, caller.tenantId, {
        kind: "panel",
        membershipId: caller.membershipId,
        userId: caller.viewer.userId,
        unitId: view.summary.unitId,
      });
      const result = await txRepo.setDecision(
        caller.tenantId,
        importId,
        position.data,
        body.data,
        caller.viewer,
      );
      return { kind: "done", result } as const;
    });
    if (outcome.kind === "not_found") return notFound(reply);
    if (outcome.kind === "forbidden") return refuse(reply, 403, "forbidden");
    if (!outcome.result.ok) {
      const status = {
        not_found: 404,
        invalid_state: 409,
        row_has_error: 422,
        invalid_entry: 422,
        entry_taken: 409,
      }[outcome.result.reason];
      return refuse(reply, status, outcome.result.reason);
    }
    return importResponseSchema.parse({ item: await reread(caller, importId) });
  });

  app.post("/api/imports/:id/confirm", { preHandler: write }, async (request, reply) => {
    const id = idSchema.safeParse((request.params as { id?: unknown }).id);
    if (!id.success) return notFound(reply);
    const body = importConfirmBodySchema.safeParse(request.body);
    if (!body.success) return refuse(reply, 400, "invalid_request");
    const caller = callerOf(request);
    const importId = id.data;
    const { expectedVersion } = body.data;

    const outcome = await withPanelWrite(request, deps, async (tx) => {
      const txRepo = createImportRepo(tx);
      const view = await txRepo.findForActor(caller.tenantId, importId, caller.viewer);
      if (!view) return { kind: "not_found" } as const;
      if (!view.canSeeRows) return { kind: "forbidden" } as const;
      await accountAuthorityIn(tx, caller.tenantId, {
        kind: "panel",
        membershipId: caller.membershipId,
        userId: caller.viewer.userId,
        unitId: view.summary.unitId,
      });
      const { status, version } = view.summary;
      const resend = status === "importing" && version === expectedVersion + 1;
      if (resend) return { kind: "ok", version, resend: true } as const;
      const result = await txRepo.confirm(
        caller.tenantId,
        importId,
        expectedVersion,
        caller.viewer.userId,
      );
      if (!result.ok) return { kind: "error", reason: result.reason } as const;
      return { kind: "ok", version: result.version, resend: false } as const;
    });
    if (outcome.kind === "not_found") return notFound(reply);
    if (outcome.kind === "forbidden") return refuse(reply, 403, "forbidden");
    if (outcome.kind === "error") {
      return refuse(reply, outcome.reason === "not_found" ? 404 : 409, outcome.reason);
    }
    const job = { tenantId: caller.tenantId, importId };
    const onFailure = outcome.resend ? "keep" : "mark_failed";
    if (!(await enqueue(request, "importing", job, outcome.version, onFailure))) {
      return refuse(reply, 503, "queue_unavailable");
    }
    const item = await reread(caller, importId);
    return reply.code(202).send(importResponseSchema.parse({ item }));
  });

  app.post("/api/imports/:id/undo", { preHandler: write }, async (request, reply) => {
    const id = idSchema.safeParse((request.params as { id?: unknown }).id);
    if (!id.success) return notFound(reply);
    const caller = callerOf(request);
    // O caso de uso executa `undoIn` atômico com trava da assinatura, sessão exata e folha.
    const result = await undoImport({
      tenantId: caller.tenantId,
      importId: id.data,
      viewer: caller.viewer,
      guard: {
        membershipId: caller.membershipId,
        unitId: caller.contextUnitId,
        sessionId: caller.sessionId,
        clock: deps.clock,
      },
    });
    if (!result.ok) return refuse(reply, UNDO_STATUS[result.error.code], result.error.code);
    return importUndoResponseSchema.parse({
      item: await reread(caller, id.data),
      removed: result.value.removed,
    });
  });
};
