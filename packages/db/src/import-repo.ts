import {
  type Actor,
  type BusinessDate,
  ColumnMappingSchema,
  canSeeImportRows,
  type EntryFlag,
  entryScopeFor,
  flagEntry,
  type ImportDecision,
  type ImportDirection,
  type ImportKind,
  type ImportMappingSource,
  type ImportMatchKind,
  ImportPreviewSchema,
  type ImportRecord,
  type ImportRepo,
  type ImportRowDraft,
  type ImportRowForApply,
  type ImportRowStatus,
  type ImportSkippedDuplicate,
  type ImportSource,
  type ImportStatus,
  type ImportView,
  type ImportViewer,
  RECONCILE_NEAR_MAX_CENTS,
  type ReconcileCandidate,
  type RowErrorCode,
} from "@app/core";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  ne,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import {
  categories,
  entries,
  entryVersions,
  importRows,
  imports,
  memberships,
  paymentMethods,
  salesChannels,
  suppliers,
  units,
  users,
} from "../schema";
import { type Database, type Transaction, withTenant } from "./client";
import {
  arrayLiteral,
  InvalidCursorError,
  scopeConditions,
  sensitiveExpression,
  toCents,
} from "./entry-reader";
import { entryValues, toEntry, versionValues } from "./entry-store";
import { uuidv7 } from "./uuid";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Linhas por INSERT: o Postgres aceita no máximo 65.535 parâmetros por comando. */
const CHUNK = 500;
const PAGE_SIZE = 20;
const PAGE_MAX = 100;
/** Tipos em que a pessoa mapeia colunas. */
const REMAPPABLE: readonly string[] = ["spreadsheet_entries", "sales_report", "bank_statement"];

const pageSize = (limit: number) => Math.min(Math.max(1, Math.trunc(limit)), PAGE_MAX);

function chunks<T>(items: readonly T[]): T[][] {
  const result: T[][] = [];
  for (let start = 0; start < items.length; start += CHUNK) {
    result.push(items.slice(start, start + CHUNK));
  }
  return result;
}

/**
 * Erro de gravação sem o comando nem os valores: o erro do driver traz descrições, nomes e
 * centavos na mensagem, e ele acaba no log e na saída do job (RNF11). Guarda só o código do
 * Postgres e o nome da constraint, que `isUniqueViolation` lê.
 */
export class ImportWriteError extends Error {
  readonly code: string | undefined;
  readonly constraint: string | undefined;

  constructor(operation: string, pg: { code?: string; constraint?: string }) {
    super(`importRepo.${operation}: falha no banco (${pg.code ?? "sem código"})`);
    this.name = "ImportWriteError";
    this.code = pg.code;
    this.constraint = pg.constraint;
  }
}

async function sanitized<T>(operation: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (typeof error !== "object" || error === null) throw error;
    // Só os erros de consulta (Drizzle ou driver) carregam valores; os nossos passam.
    if (!("query" in error) && !("detail" in error)) throw error;
    const cause = "cause" in error && error.cause ? error.cause : error;
    throw new ImportWriteError(operation, cause as { code?: string; constraint?: string });
  }
}

type Row = typeof imports.$inferSelect;

const iso = (date: Date | null): string | null => (date ? date.toISOString() : null);

function toRecord(row: Row): ImportRecord {
  const mapping = ColumnMappingSchema.safeParse(row.mapping);
  const preview = ImportPreviewSchema.safeParse(row.preview);
  return {
    id: row.id,
    tenantId: row.tenantId,
    unitId: row.unitId,
    kind: row.kind as ImportKind,
    status: row.status as ImportStatus,
    source: row.source as ImportSource,
    inboundMessageId: row.inboundMessageId,
    clientRequestId: row.clientRequestId,
    fileKey: row.fileKey,
    fileName: row.fileName,
    fileSha256: row.fileSha256,
    fileSize: row.fileSize,
    mapping: mapping.success ? mapping.data : null,
    mappingSource: row.mappingSource as ImportMappingSource | null,
    preview: preview.success ? preview.data : null,
    rowCount: row.rowCount,
    importedCount: row.importedCount,
    duplicateCount: row.duplicateCount,
    errorCount: row.errorCount,
    errorCode: row.errorCode,
    version: row.version,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    confirmedBy: row.confirmedBy,
    confirmedAt: iso(row.confirmedAt),
    completedAt: iso(row.completedAt),
    undoneBy: row.undoneBy,
    undoneAt: iso(row.undoneAt),
  };
}

/**
 * Linha conciliada (RF35.Obs5): escolhida como `reconcile`, ou exata deixada como `skip`. É a
 * única definição; o apelido é texto fixo do código.
 */
const reconciledRow = (r: string) =>
  `(${r}.match_entry_id is not null and (${r}.decision = 'reconcile'
     or (${r}.decision = 'skip' and ${r}.match_kind = 'exact')))`;

/**
 * O lançamento (apelido `e`) já é uma linha de importação concluída: conciliado com uma, ou criado
 * por um extrato.
 */
const TAKEN_BY_COMPLETED = `(exists (
    select 1 from import_rows r join imports i on i.id = r.import_id
     where r.match_entry_id = e.id and i.status = 'completed' and ${reconciledRow("r")})
  or exists (
    select 1 from imports i
     where i.id = e.import_id and i.kind = 'bank_statement' and i.status = 'completed'))`;

/** Extrato lido sem colunas (OFX): não há o que mapear. */
const isOfx = (batch: Row) =>
  batch.kind === "bank_statement" && batch.mapping === null && batch.errorCode === null;

/** Valor que se compara com a linha do extrato: o líquido na receita, o valor na despesa. */
const comparableCents = (entry: { type: string; amountCents: number; netCents: number }) =>
  entry.type === "revenue" ? entry.netCents : entry.amountCents;

/** Lançamentos ativos da unidade no recorte do ator (apelidos `e` e `c`); nulo sem recorte. */
function visibleEntry(viewer: ImportViewer, unitId: string): SQL | null {
  const scope = entryScopeFor({
    actor: viewer.actor,
    userId: viewer.userId,
    activeUnitId: unitId,
  });
  if (!scope.ok) return null;
  return sql.join(
    [sql`e.deleted_at is null`, ...scopeConditions(scope.value, "visible")],
    sql` and `,
  );
}

/**
 * O lote traz folha: uma linha lida, um lançamento que ele gravou (pode ter sido reclassificado
 * depois), ou um lançamento casado ou candidato de uma linha. Categoria preenchida que não se
 * resolve conta (`sensitiveExpression`), e id de lançamento que não se resolve também.
 */
const HAS_SENSITIVE_ROWS = sql.raw(`(
  exists (select 1 from import_rows r left join categories c on c.id = r.category_id
           where r.tenant_id = imports.tenant_id and r.import_id = imports.id
             and ${sensitiveExpression("r", "c")})
  or exists (select 1 from entries e left join categories c on c.id = e.category_id
              where e.tenant_id = imports.tenant_id and e.import_id = imports.id
                and ${sensitiveExpression("e", "c")})
  or exists (select 1 from import_rows r
              cross join lateral unnest(array_append(r.candidate_entry_ids, r.match_entry_id)) m(id)
              left join entries e on e.tenant_id = r.tenant_id and e.id = m.id
              left join categories c on c.id = e.category_id
              where r.tenant_id = imports.tenant_id and r.import_id = imports.id
                and m.id is not null
                and (e.id is null or ${sensitiveExpression("e", "c")}))
)`);

function toView(
  row: { batch: Row; unitName: string; createdByName: string | null; hasSensitiveRows: boolean },
  viewer: ImportViewer,
): ImportView {
  const {
    tenantId: _tenant,
    inboundMessageId: _message,
    clientRequestId: _key,
    fileKey: _file,
    fileSha256: _sha,
    preview: _preview,
    mapping,
    ...summary
  } = toRecord(row.batch);
  const canSeeRows = canSeeImportRows(viewer, summary.createdBy, row.hasSensitiveRows);
  return {
    summary: {
      ...summary,
      mapping: canSeeRows ? mapping : null,
      unitName: row.unitName,
      createdByName: row.createdByName ?? "",
    },
    canSeeRows,
  };
}

/** Lotes com o nome da unidade e de quem enviou, só das unidades de acesso do ator. */
function selectViews(tx: Transaction, actor: Actor, ...where: (SQL | undefined)[]) {
  return tx
    .select({
      batch: imports,
      unitName: units.name,
      createdByName: sql<string | null>`coalesce(${memberships.displayName}, ${users.name})`,
      hasSensitiveRows: sql<boolean>`${HAS_SENSITIVE_ROWS}`,
    })
    .from(imports)
    .innerJoin(units, and(eq(units.tenantId, imports.tenantId), eq(units.id, imports.unitId)))
    .leftJoin(users, eq(users.id, imports.createdBy))
    .leftJoin(
      memberships,
      and(eq(memberships.tenantId, imports.tenantId), eq(memberships.userId, imports.createdBy)),
    )
    .where(
      and(
        actor.units === "all"
          ? undefined
          : sql`${imports.unitId} = any(${arrayLiteral(actor.units)}::uuid[])`,
        ...where,
      ),
    );
}

/** Trava o lote até o fim da transação: dois workers (ou duas telas) passam um de cada vez. */
async function lock(tx: Transaction, importId: string): Promise<Row | null> {
  const [row] = await tx.select().from(imports).where(eq(imports.id, importId)).for("update");
  return row ?? null;
}

/** Muda o lote já travado e sobe a versão. */
async function advance(
  tx: Transaction,
  batch: Row,
  values: Partial<typeof imports.$inferInsert>,
): Promise<number> {
  const version = batch.version + 1;
  await tx
    .update(imports)
    .set({ ...values, version })
    .where(eq(imports.id, batch.id));
  return version;
}

function rowValues(tenantId: string, importId: string, row: ImportRowDraft) {
  const base = {
    id: uuidv7(),
    tenantId,
    importId,
    position: row.position,
    cells: [...row.cells],
    status: row.status,
  };
  if (row.status === "error") {
    return { ...base, errorCode: row.errorCode, decision: "skip" };
  }
  return {
    ...base,
    decision: row.decision,
    occurredOn: row.occurredOn,
    description: row.description,
    amountCents: row.amountCents,
    direction: row.direction,
    categoryId: row.categoryId,
    paymentMethodId: row.paymentMethodId,
    salesChannelId: row.salesChannelId,
    supplierName: row.supplierName,
    orders: row.orders,
    paidOn: row.paidOn,
    externalId: row.externalId ?? null,
    flags: [...row.flags],
    matchEntryId: row.matchEntryId ?? null,
    matchKind: row.matchKind ?? null,
    candidateEntryIds: [...(row.candidateEntryIds ?? [])],
  };
}

/**
 * Confere de novo as linhas conciliadas do lote travado (RF35.Obs5): solta as que já não valem e
 * põe VALOR_A_REVISAR nos lançamentos casados com diferença, com a versão.
 */
async function reconcileRows(
  tx: Transaction,
  batch: Row,
  context: { readonly viewer: ImportViewer; readonly at: Date } | undefined,
): Promise<void> {
  const lines = await tx
    .select({
      position: importRows.position,
      entryId: sql<string>`${importRows.matchEntryId}`,
      decision: importRows.decision,
      amountCents: importRows.amountCents,
      direction: importRows.direction,
    })
    .from(importRows)
    .where(and(eq(importRows.importId, batch.id), sql.raw(reconciledRow('"import_rows"'))))
    .orderBy(asc(importRows.position));
  if (lines.length === 0) return;
  if (!context) throw new Error("importRepo.apply: linha conciliada sem quem confirma");

  const ids = [...new Set(lines.map((line) => line.entryId))];
  // Trava antes de conferir (em ordem de id, para dois lotes não se travarem em cruz): quem
  // chega depois espera e já enxerga o que o outro concluiu. `no key update` não disputa com a
  // checagem de chave estrangeira de quem só referencia o lançamento (outra análise).
  const locked = await tx
    .select()
    .from(entries)
    .where(inArray(entries.id, ids))
    .orderBy(asc(entries.id))
    .for("no key update");
  const byId = new Map(locked.map((row) => [row.id, row]));

  const condition = visibleEntry(context.viewer, batch.unitId);
  const e = alias(entries, "e");
  const c = alias(categories, "c");
  const visible = condition
    ? await tx
        .select({ id: e.id })
        .from(e)
        .leftJoin(c, eq(c.id, e.categoryId))
        .where(and(inArray(e.id, ids), condition))
    : [];
  const allowed = new Set(visible.map((row) => row.id));

  const others = await tx
    .select({ entryId: sql<string>`${importRows.matchEntryId}` })
    .from(importRows)
    .innerJoin(imports, eq(imports.id, importRows.importId))
    .where(
      and(
        eq(imports.status, "completed"),
        ne(imports.id, batch.id),
        inArray(importRows.matchEntryId, ids),
        sql.raw(reconciledRow('"import_rows"')),
      ),
    );
  const taken = new Set(others.map((row) => row.entryId));

  const released: number[] = [];
  const flagged: number[] = [];
  for (const line of lines) {
    const row = allowed.has(line.entryId) ? byId.get(line.entryId) : undefined;
    const equal = row !== undefined && comparableCents(row) === line.amountCents;
    if (
      !row ||
      taken.has(line.entryId) ||
      row.type !== line.direction ||
      (line.decision === "skip" && !equal) ||
      Math.abs(comparableCents(row) - Number(line.amountCents)) > RECONCILE_NEAR_MAX_CENTS
    ) {
      released.push(line.position);
      continue;
    }
    taken.add(line.entryId);
    if (equal) continue;
    const result = flagEntry(toEntry(row), "amount_to_review", {
      actorId: context.viewer.userId,
      channel: "import",
      at: context.at,
    });
    // Já tinha o sinal: não é deste lote, e o desfazer não o tira.
    if (!result.ok) continue;
    const { entry } = result.value;
    const updated = await tx
      .update(entries)
      .set({ flags: [...entry.flags], version: entry.version, updatedAt: entry.updatedAt })
      .where(and(eq(entries.id, entry.id), eq(entries.version, row.version)))
      .returning({ id: entries.id });
    if (updated.length !== 1) throw new Error("importRepo.apply: o lançamento mudou na gravação");
    await tx.insert(entryVersions).values(versionValues(result.value));
    flagged.push(line.position);
  }

  const atPositions = (positions: number[]) =>
    and(eq(importRows.importId, batch.id), inArray(importRows.position, positions));
  if (released.length > 0) {
    await tx
      .update(importRows)
      // Com erro, nunca em silêncio: uma transação do extrato não pode sumir do lote.
      .set({
        status: "error",
        errorCode: "match_lost" satisfies RowErrorCode,
        matchEntryId: null,
        matchKind: null,
        decision: "skip",
      })
      .where(atPositions(released));
  }
  if (flagged.length > 0) {
    await tx.update(importRows).set({ matchFlagged: true }).where(atPositions(flagged));
  }
}

const countRows = (importId: string, status: ImportRowStatus) =>
  sql<number>`(select count(*)::int from ${importRows}
    where ${importRows.importId} = ${importId}::uuid and ${importRows.status} = ${status})`;

/** Adaptador de `ImportRepo`: papel `app`, sempre dentro de `withTenant` (regra 2). */
export function createImportRepo(db: Database): ImportRepo {
  const inTenant = <T>(tenantId: string, fn: (tx: Transaction) => Promise<T>) =>
    withTenant(db, tenantId, fn);

  async function findOne(tenantId: string, ...where: SQL[]): Promise<ImportRecord | null> {
    const [row] = await inTenant(tenantId, (tx) =>
      tx
        .select()
        .from(imports)
        .where(and(...where))
        .limit(1),
    );
    return row ? toRecord(row) : null;
  }

  return {
    async create(input) {
      return sanitized("create", () =>
        inTenant(input.tenantId, async (tx) => {
          const [row] = await tx
            .insert(imports)
            .values({ ...input, status: input.status ?? "analyzing" })
            .returning();
          if (!row) throw new Error("importRepo.create: o insert não devolveu a linha");
          return toRecord(row);
        }),
      );
    },

    async findByClientRequest(tenantId, userId, clientRequestId) {
      if (!UUID.test(clientRequestId)) return null;
      return findOne(
        tenantId,
        eq(imports.createdBy, userId),
        eq(imports.clientRequestId, clientRequestId),
      );
    },

    async findByInboundMessage(tenantId, inboundMessageId) {
      return findOne(tenantId, eq(imports.inboundMessageId, inboundMessageId));
    },

    async findRecord(tenantId, importId) {
      if (!UUID.test(importId)) return null;
      return findOne(tenantId, eq(imports.id, importId));
    },

    async countEntries(tenantId, importId) {
      if (!UUID.test(importId)) return 0;
      const [row] = await inTenant(tenantId, (tx) =>
        tx
          .select({ total: sql<number>`count(*)::int` })
          .from(entries)
          .where(eq(entries.importId, importId)),
      );
      return row?.total ?? 0;
    },

    async findForActor(tenantId, importId, viewer) {
      if (!UUID.test(importId)) return null;
      const [row] = await inTenant(tenantId, (tx) =>
        selectViews(tx, viewer.actor, eq(imports.id, importId)).limit(1),
      );
      return row ? toView(row, viewer) : null;
    },

    async list(tenantId, viewer, cursor, limit = PAGE_SIZE) {
      if (cursor && !UUID.test(cursor)) throw new InvalidCursorError();
      const size = pageSize(limit);
      // O cursor é o id do último lote; o instante é lido no banco, sem perder microssegundos.
      const after = cursor
        ? sql`(${imports.createdAt}, ${imports.id}) <
            (select i.created_at, i.id from imports i where i.id = ${cursor}::uuid)`
        : undefined;
      const rows = await inTenant(tenantId, (tx) =>
        selectViews(tx, viewer.actor, after)
          .orderBy(desc(imports.createdAt), desc(imports.id))
          .limit(size + 1),
      );
      const page = rows.slice(0, size);
      return {
        items: page.map((row) => toView(row, viewer)),
        nextCursor: rows.length > size ? (page.at(-1)?.batch.id ?? null) : null,
      };
    },

    async claimForAnalysis(tenantId, importId) {
      if (!UUID.test(importId)) return null;
      return findOne(tenantId, eq(imports.id, importId), eq(imports.status, "analyzing"));
    },

    async claimForApply(tenantId, importId) {
      if (!UUID.test(importId)) return null;
      return inTenant(tenantId, async (tx) => {
        const [batch] = await tx
          .select()
          .from(imports)
          .where(and(eq(imports.id, importId), eq(imports.status, "importing")));
        if (!batch) return null;
        const stored = await tx
          .select()
          .from(importRows)
          .where(
            and(
              eq(importRows.importId, importId),
              or(eq(importRows.decision, "import"), eq(importRows.status, "duplicate")),
              ne(importRows.status, "error"),
            ),
          )
          .orderBy(asc(importRows.position));
        const skippedDuplicates: ImportSkippedDuplicate[] = stored.flatMap((row) =>
          row.decision === "skip" && row.occurredOn !== null && row.amountCents !== null
            ? [
                {
                  position: row.position,
                  status: "duplicate" as const,
                  occurredOn: row.occurredOn,
                  amountCents: row.amountCents,
                  description: row.description,
                },
              ]
            : [],
        );
        const wanted = stored.filter((row) => row.decision === "import");
        const rows: ImportRowForApply[] = wanted.map((row) => {
          const { occurredOn, amountCents, direction } = row;
          // Linha sem erro sem estes campos é dado corrompido: não adivinha.
          if (occurredOn === null || amountCents === null || direction === null) {
            throw new Error("importRepo.claimForApply: linha incompleta");
          }
          return {
            position: row.position,
            occurredOn,
            description: row.description,
            amountCents,
            direction: direction as ImportDirection,
            categoryId: row.categoryId,
            paymentMethodId: row.paymentMethodId,
            salesChannelId: row.salesChannelId,
            supplierName: row.supplierName,
            orders: row.orders,
            paidOn: row.paidOn,
            flags: row.flags as EntryFlag[],
            status: row.status as ImportRowForApply["status"],
          };
        });
        return { record: toRecord(batch), rows, skippedDuplicates };
      });
    },

    async saveAnalysis(tenantId, importId, analysis) {
      return sanitized("saveAnalysis", () =>
        inTenant(tenantId, async (tx) => {
          const batch = await lock(tx, importId);
          if (batch?.status !== "analyzing" || batch.version !== analysis.expectedVersion) {
            return false;
          }
          await tx.delete(importRows).where(eq(importRows.importId, importId));
          for (const part of chunks(analysis.rows)) {
            await tx.insert(importRows).values(part.map((r) => rowValues(tenantId, importId, r)));
          }
          await advance(tx, batch, {
            status: "awaiting_confirmation",
            mapping: analysis.mapping,
            mappingSource: analysis.mappingSource,
            preview: analysis.preview,
            ...analysis.counts,
            errorCode: analysis.errorCode,
          });
          return true;
        }),
      );
    },

    async setMapping(tenantId, importId, change, expectedVersion) {
      if (!UUID.test(importId)) return { ok: false, reason: "not_found" };
      return inTenant(tenantId, async (tx) => {
        const batch = await lock(tx, importId);
        if (!batch) return { ok: false, reason: "not_found" };
        if (
          batch.status !== "awaiting_confirmation" ||
          !REMAPPABLE.includes(batch.kind) ||
          !REMAPPABLE.includes(change.kind ?? batch.kind) ||
          isOfx(batch)
        ) {
          return { ok: false, reason: "invalid_state" };
        }
        if (batch.version !== expectedVersion) return { ok: false, reason: "stale_version" };
        const version = await advance(tx, batch, {
          status: "analyzing",
          mapping: change.mapping,
          mappingSource: "user",
          errorCode: null,
          ...(change.kind ? { kind: change.kind } : {}),
        });
        return { ok: true, version };
      });
    },

    async setDecision(tenantId, importId, position, { decision, entryId }, viewer) {
      if (!UUID.test(importId)) return { ok: false, reason: "not_found" };
      return inTenant(tenantId, async (tx) => {
        const batch = await lock(tx, importId);
        if (!batch) return { ok: false, reason: "not_found" };
        if (batch.status !== "awaiting_confirmation") return { ok: false, reason: "invalid_state" };
        const where = and(eq(importRows.importId, importId), eq(importRows.position, position));
        const [row] = await tx.select().from(importRows).where(where);
        if (!row) return { ok: false, reason: "not_found" };
        if (decision !== "skip" && row.status === "error") {
          return { ok: false, reason: "row_has_error" };
        }
        if (decision !== "reconcile") {
          // A escolha entre candidatos é da pessoa e some com ela: alternar decisões nunca
          // deixa duas linhas conciliadas com o mesmo lançamento.
          const forget =
            row.candidateEntryIds.length > 0 ? { matchEntryId: null, matchKind: null } : {};
          await tx
            .update(importRows)
            .set({ decision, ...forget })
            .where(where);
          return { ok: true, version: await advance(tx, batch, {}) };
        }

        const offered =
          entryId !== undefined &&
          (entryId === row.matchEntryId || row.candidateEntryIds.includes(entryId));
        const condition = visibleEntry(viewer, batch.unitId);
        if (!offered || !condition) return { ok: false, reason: "invalid_entry" };
        const e = alias(entries, "e");
        const c = alias(categories, "c");
        const [entry] = await tx
          .select({
            type: e.type,
            amountCents: e.amountCents,
            netCents: e.netCents,
            taken: sql<boolean>`${sql.raw(TAKEN_BY_COMPLETED)}`,
          })
          .from(e)
          .leftJoin(c, eq(c.id, e.categoryId))
          .where(and(eq(e.id, entryId), condition));
        if (!entry || entry.type !== row.direction) return { ok: false, reason: "invalid_entry" };
        const [other] = await tx
          .select({ position: importRows.position })
          .from(importRows)
          .where(
            and(
              eq(importRows.importId, importId),
              ne(importRows.position, position),
              eq(importRows.matchEntryId, entryId),
              sql.raw(reconciledRow('"import_rows"')),
            ),
          )
          .limit(1);
        if (entry.taken || other) return { ok: false, reason: "entry_taken" };
        const matchKind: ImportMatchKind =
          comparableCents(entry) === row.amountCents ? "exact" : "near";
        await tx
          .update(importRows)
          .set({ decision, matchEntryId: entryId, matchKind })
          .where(where);
        return { ok: true, version: await advance(tx, batch, {}) };
      });
    },

    async confirm(tenantId, importId, expectedVersion, userId) {
      if (!UUID.test(importId)) return { ok: false, reason: "not_found" };
      return inTenant(tenantId, async (tx) => {
        const batch = await lock(tx, importId);
        if (!batch) return { ok: false, reason: "not_found" };
        if (batch.status !== "awaiting_confirmation" || (batch.mapping === null && !isOfx(batch))) {
          return { ok: false, reason: "invalid_state" };
        }
        if (batch.version !== expectedVersion) return { ok: false, reason: "stale_version" };
        const version = await advance(tx, batch, {
          status: "importing",
          confirmedBy: userId,
          confirmedAt: new Date(),
        });
        return { ok: true, version };
      });
    },

    async monthlyTotals(tenantId, importId) {
      if (!UUID.test(importId)) return [];
      const month = sql<string>`to_char(${importRows.occurredOn}, 'YYYY-MM')`;
      const rows = await inTenant(tenantId, (tx) =>
        tx
          .select({
            month,
            direction: importRows.direction,
            count: sql<number>`count(*)::int`,
            total: sql<string>`sum(${importRows.amountCents})::text`,
          })
          .from(importRows)
          .where(
            and(
              eq(importRows.importId, importId),
              eq(importRows.decision, "import"),
              ne(importRows.status, "error"),
              isNotNull(importRows.occurredOn),
              isNotNull(importRows.amountCents),
              isNotNull(importRows.direction),
            ),
          )
          .groupBy(month, importRows.direction)
          .orderBy(month, importRows.direction),
      );
      return rows.map((row) => ({
        month: row.month,
        direction: row.direction as ImportDirection,
        count: row.count,
        totalCents: toCents(row.total),
      }));
    },

    async rows(tenantId, importId, page) {
      if (!UUID.test(importId)) return { rows: [], nextCursor: null };
      const size = pageSize(page.limit);
      const found = await inTenant(tenantId, (tx) =>
        tx
          .select({
            row: importRows,
            categoryName: categories.name,
            paymentMethodName: paymentMethods.name,
            salesChannelName: salesChannels.name,
          })
          .from(importRows)
          .leftJoin(categories, eq(categories.id, importRows.categoryId))
          .leftJoin(paymentMethods, eq(paymentMethods.id, importRows.paymentMethodId))
          .leftJoin(salesChannels, eq(salesChannels.id, importRows.salesChannelId))
          .where(
            and(
              eq(importRows.importId, importId),
              page.status ? eq(importRows.status, page.status) : undefined,
              page.cursor == null ? undefined : gt(importRows.position, page.cursor),
            ),
          )
          .orderBy(asc(importRows.position))
          .limit(size + 1),
      );
      const slice = found.slice(0, size);
      return {
        rows: slice.map(({ row, ...names }) => {
          const {
            id: _id,
            tenantId: _tenant,
            importId: _import,
            matchFlagged: _flagged,
            ...fields
          } = row;
          return {
            ...fields,
            ...names,
            direction: row.direction as ImportDirection | null,
            status: row.status as ImportRowStatus,
            errorCode: row.errorCode as RowErrorCode | null,
            decision: row.decision as ImportDecision,
            flags: row.flags as EntryFlag[],
            matchKind: row.matchKind as ImportMatchKind | null,
          };
        }),
        nextCursor: found.length > size ? (slice.at(-1)?.row.position ?? null) : null,
      };
    },

    async existingForDuplicates(
      tenantId,
      viewer,
      unitId,
      from: BusinessDate,
      to: BusinessDate,
      excludeImportId,
    ) {
      const scope = entryScopeFor({
        actor: viewer.actor,
        userId: viewer.userId,
        activeUnitId: unitId,
      });
      if (!scope.ok) return [];
      // Os apelidos "e" e "c" são os que `scopeConditions` e `sensitiveExpression` esperam.
      const e = alias(entries, "e");
      const c = alias(categories, "c");
      return inTenant(tenantId, (tx) =>
        tx
          .select({
            entryId: e.id,
            occurredOn: e.occurredOn,
            amountCents: e.amountCents,
            description: e.description,
          })
          .from(e)
          .leftJoin(c, eq(c.id, e.categoryId))
          .where(
            sql.join(
              [
                sql`e.deleted_at is null`,
                sql`e.occurred_on between ${from}::date and ${to}::date`,
                ...(excludeImportId
                  ? [sql`e.import_id is distinct from ${excludeImportId}::uuid`]
                  : []),
                ...scopeConditions(scope.value, "visible"),
              ],
              sql` and `,
            ),
          )
          // Ordem fixa: qual dos iguais cada linha consome não depende do banco.
          .orderBy(asc(e.id)),
      );
    },

    async reconcileCandidates(tenantId, viewer, unitId, from: BusinessDate, to: BusinessDate) {
      const condition = visibleEntry(viewer, unitId);
      if (!condition) return [];
      const e = alias(entries, "e");
      const c = alias(categories, "c");
      const settledOn = sql<string>`coalesce(e.paid_on, e.occurred_on)::text`;
      const rows = await inTenant(tenantId, (tx) =>
        tx
          .select({
            entryId: e.id,
            settledOn,
            type: e.type,
            amountCents: e.amountCents,
            netCents: e.netCents,
          })
          .from(e)
          .leftJoin(c, eq(c.id, e.categoryId))
          .where(
            and(
              condition,
              sql`coalesce(e.paid_on, e.occurred_on) between ${from}::date and ${to}::date`,
              sql.raw(`not ${TAKEN_BY_COMPLETED}`),
            ),
          ),
      );
      return rows.map(
        (row): ReconcileCandidate => ({
          entryId: row.entryId,
          settledOn: row.settledOn,
          comparableCents: comparableCents(row),
          direction: row.type as ImportDirection,
        }),
      );
    },

    async previousFitIds(tenantId, viewer, unitId, fitIds) {
      const condition = visibleEntry(viewer, unitId);
      if (fitIds.length === 0 || !condition) return new Set();
      // Os apelidos "e" e "c" são os que `visibleEntry` espera.
      const visible = (link: string) =>
        sql`exists (select 1 from entries e left join categories c on c.id = e.category_id
          where ${sql.raw(link)} and ${condition})`;
      const rows = await sanitized("previousFitIds", () =>
        inTenant(tenantId, (tx) =>
          tx
            .selectDistinct({ externalId: sql<string>`${importRows.externalId}` })
            .from(importRows)
            .innerJoin(imports, eq(imports.id, importRows.importId))
            .where(
              and(
                eq(imports.status, "completed"),
                eq(imports.unitId, unitId),
                inArray(importRows.externalId, [...fitIds]),
                sql`(${visible(
                  'e.import_id = "import_rows".import_id and e.position = "import_rows".position',
                )} or (${sql.raw(reconciledRow('"import_rows"'))} and ${visible(
                  'e.id = "import_rows".match_entry_id',
                )}))`,
              ),
            ),
        ),
      );
      return new Set(rows.map((row) => row.externalId));
    },

    async previousSameFile(tenantId, sha256, excludeImportId) {
      const [row] = await inTenant(tenantId, (tx) =>
        tx
          .select({
            id: imports.id,
            unitId: imports.unitId,
            status: imports.status,
            completedAt: imports.completedAt,
          })
          .from(imports)
          .where(
            and(
              eq(imports.fileSha256, sha256),
              inArray(imports.status, ["completed", "awaiting_confirmation", "importing"]),
              excludeImportId ? ne(imports.id, excludeImportId) : undefined,
            ),
          )
          .orderBy(
            desc(sql`${imports.status} = 'completed'`),
            desc(imports.completedAt),
            desc(imports.createdAt),
          )
          .limit(1),
      );
      return row
        ? {
            id: row.id,
            unitId: row.unitId,
            status: row.status as "completed" | "awaiting_confirmation" | "importing",
            completedAt: iso(row.completedAt),
          }
        : null;
    },

    async apply(tenantId, importId, changes, newSuppliers, rowErrors = [], reconciliation) {
      return sanitized("apply", () =>
        inTenant(tenantId, async (tx) => {
          const batch = await lock(tx, importId);
          if (batch?.status !== "importing") return { applied: false };

          const stored = await tx
            .select({ position: importRows.position })
            .from(importRows)
            .where(
              and(
                eq(importRows.importId, importId),
                eq(importRows.decision, "import"),
                ne(importRows.status, "error"),
              ),
            );
          const saved = await tx
            .select({ position: entries.position })
            .from(entries)
            .where(eq(entries.importId, importId));
          const done = new Set(saved.map((row) => row.position));
          const pending = new Set(
            stored.map((row) => row.position).filter((position) => !done.has(position)),
          );
          // `delete` também descarta a posição repetida na própria lista.
          const wanted = changes.filter((item) => pending.delete(item.position));
          if (wanted.some((item) => item.change.entry.unitId !== batch.unitId)) {
            throw new Error("importRepo.apply: lançamento de unidade diferente da do lote");
          }
          // Sobrou posição a gravar: concluir agora a perderia sem aviso.
          for (const item of rowErrors) pending.delete(item.position);
          if (pending.size > 0) {
            throw new Error("importRepo.apply: posição pendente sem lançamento nem recusa");
          }

          if (newSuppliers.length > 0) {
            for (const part of chunks(newSuppliers)) {
              await tx.insert(suppliers).values(
                part.map((supplier) => ({
                  id: supplier.id,
                  tenantId,
                  name: supplier.name,
                  origin: "import" as const,
                })),
              );
            }
          }
          for (const part of chunks(wanted)) {
            await tx.insert(entries).values(
              part.map((item) => ({
                ...entryValues(item.change.entry, item.position),
                tenantId,
                importId,
              })),
            );
            await tx.insert(entryVersions).values(part.map((item) => versionValues(item.change)));
          }

          const written = new Set([...done, ...wanted.map((item) => item.position)]);
          const refused = rowErrors.filter((item) => !written.has(item.position));
          for (const code of new Set(refused.map((item) => item.errorCode))) {
            const positions = refused
              .filter((item) => item.errorCode === code)
              .map((item) => item.position);
            await tx
              .update(importRows)
              // Sem o casamento: linha com erro nunca conta como conciliada.
              .set({
                status: "error",
                errorCode: code,
                decision: "skip",
                matchEntryId: null,
                matchKind: null,
              })
              .where(
                and(eq(importRows.importId, importId), inArray(importRows.position, positions)),
              );
          }

          await reconcileRows(tx, batch, reconciliation);

          const [counts] = await tx
            .update(imports)
            .set({
              status: "completed",
              completedAt: new Date(),
              version: batch.version + 1,
              importedCount: sql<number>`(select count(*)::int from ${entries}
                where ${entries.importId} = ${importId}::uuid)`,
              duplicateCount: countRows(importId, "duplicate"),
              errorCount: countRows(importId, "error"),
            })
            .where(eq(imports.id, importId))
            .returning({ importedCount: imports.importedCount, errorCount: imports.errorCount });
          if (!counts) throw new Error("importRepo.apply: o lote sumiu durante a gravação");
          return { applied: true, ...counts };
        }),
      );
    },

    async entriesForUndo(tenantId, importId) {
      if (!UUID.test(importId)) return [];
      const e = alias(entries, "e");
      const c = alias(categories, "c");
      const sensitive = sql<boolean>`${sql.raw(sensitiveExpression("e", "c"))}`;
      const [created, matched] = await inTenant(tenantId, async (tx) => [
        await tx
          .select({ row: e, sensitive })
          .from(e)
          .leftJoin(c, eq(c.id, e.categoryId))
          .where(and(eq(e.importId, importId), isNull(e.deletedAt)))
          .orderBy(asc(e.position)),
        await tx
          .select({ row: e, sensitive })
          .from(importRows)
          .innerJoin(e, eq(e.id, importRows.matchEntryId))
          .leftJoin(c, eq(c.id, e.categoryId))
          .where(
            and(
              eq(importRows.importId, importId),
              eq(importRows.matchFlagged, true),
              isNull(e.deletedAt),
              sql`'amount_to_review' = any(e.flags)`,
            ),
          )
          .orderBy(asc(importRows.position)),
      ]);
      const toUndo = (reconciled: boolean) => (found: (typeof created)[number]) => ({
        entry: toEntry(found.row),
        categoryIsSensitive: found.sensitive,
        reconciled,
      });
      return [...created.map(toUndo(false)), ...matched.map(toUndo(true))];
    },

    async markUndone(tenantId, importId, userId) {
      if (!UUID.test(importId)) return false;
      const rows = await inTenant(tenantId, (tx) =>
        tx
          .update(imports)
          .set({
            status: "undone",
            undoneBy: userId,
            undoneAt: new Date(),
            version: sql`${imports.version} + 1`,
          })
          .where(and(eq(imports.id, importId), eq(imports.status, "completed")))
          .returning({ id: imports.id }),
      );
      return rows.length === 1;
    },

    async markFailed(tenantId, importId, code, from, expectedVersion) {
      if (!UUID.test(importId)) return false;
      return inTenant(tenantId, async (tx) => {
        const batch = await lock(tx, importId);
        if (batch?.status !== from) return false;
        if (expectedVersion !== undefined && batch.version !== expectedVersion) return false;
        // Lote com lançamento gravado nunca vira falha: a leitura vem depois da trava, que espera
        // o `EntryStore.register` em andamento.
        if (from === "importing") {
          const [saved] = await tx
            .select({ id: entries.id })
            .from(entries)
            .where(eq(entries.importId, importId))
            .limit(1);
          if (saved) return false;
        }
        await advance(tx, batch, { status: "failed", errorCode: code });
        return true;
      });
    },
  };
}
