import {
  type AiUsageRecord,
  type CatalogSnapshot,
  type Clock,
  type ColumnMapper,
  type ColumnMapping,
  decodeText,
  type EntryStore,
  FALLBACK_CATEGORY,
  fallbackCategoryId,
  IMPORT_MAX_ROWS,
  IMPORT_PREVIEW_LIMITS,
  type ImportAuthorGuard,
  type ImportDirection,
  type ImportPreview,
  type ImportRecord,
  type ImportRepo,
  type ImportRowDraft,
  type ImportRowForApply,
  type ImportViewer,
  type InterpretedRow,
  type ItemCategorizer,
  interpretImportRows,
  type MediaStore,
  matchDuplicates,
  normalizeName,
  OFX_COLUMN_MAPPING,
  ofxCells,
  parseOfx,
  RECONCILE_WINDOW_DAYS,
  reconcile,
  supplierIndex,
} from "@app/core";
import { AccountAccessError, type PanelAccessStore } from "@app/db";
import type { JobLogger } from "../../infra/logger";
import { describeError } from "../inbound/process-inbound";
import { buildImportEntry } from "./build-entry";
import { loadImportAuthority } from "./import-access";
import { failImport, handleImportError } from "./job-failure";
import {
  type ImportErrorCode,
  type ImportJobAttempt,
  type ImportJobOutcome,
  importJobSchema,
} from "./queues";
import { firstFilledRow, isBlank, readGrid, redactCells } from "./read-grid";

export interface AnalyzeImportDeps {
  readonly imports: ImportRepo;
  readonly store: Pick<EntryStore, "loadCatalog" | "recordAiUsage">;
  /** Vínculo atual de quem enviou: o job refaz a autorização. */
  readonly access: PanelAccessStore;
  readonly media: Pick<MediaStore, "get">;
  readonly columnMapper: ColumnMapper;
  /** Sem categorizador (ou com falha da IA), as linhas vão para "Outras" com categoria a revisar. */
  readonly itemCategorizer: ItemCategorizer | null;
  readonly clock: Clock;
  /** UUID v7. */
  readonly newId: () => string;
  readonly logger: JobLogger;
  /** Gancho determinístico só para testes: roda antes da transação `saveAnalysis`. */
  readonly beforeSave?: () => Promise<void>;
}

/** Folhas ativas e não sensíveis do tipo: é tudo o que a IA pode escolher (nunca a folha). */
function categorizable(catalog: CatalogSnapshot, direction: ImportDirection): Map<string, string> {
  const parents = new Set(
    catalog.categories.flatMap((category) => (category.parentId ? [category.parentId] : [])),
  );
  const fallback = normalizeName(FALLBACK_CATEGORY[direction]);
  return new Map(
    catalog.categories
      .filter(
        (category) =>
          category.kind === direction &&
          (category.status === undefined || category.status === "active") &&
          category.isSensitive === false &&
          !parents.has(category.id) &&
          normalizeName(category.name) !== fallback,
      )
      .map((category) => [category.name, category.id]),
  );
}

/** A prévia guardada no lote: a mesma amostra da IA, com colunas e células cortadas. */
function previewOf(headerRow: number, header: string[], sample: string[][]): ImportPreview {
  const { columns, cellChars } = IMPORT_PREVIEW_LIMITS;
  const cut = (row: string[]) =>
    row.slice(0, columns).map((cell) => [...cell].slice(0, cellChars).join(""));
  return { headerRow, header: cut(header), sample: sample.map(cut) };
}

type OkRow = Extract<InterpretedRow, { status: "ok" }>;

/**
 * Categoria das linhas que o arquivo não nomeou: a IA escolhe por descrição distinta, um tipo por
 * vez. Sem resposta, "Outras ..." com CATEGORIA_A_REVISAR.
 */
async function categorize(
  deps: Pick<AnalyzeImportDeps, "itemCategorizer" | "logger">,
  rows: readonly OkRow[],
  catalog: CatalogSnapshot,
  onUsage: (record: AiUsageRecord) => void,
): Promise<(row: OkRow) => Pick<ImportRowForApply, "categoryId" | "flags">> {
  const chosen = new Map<string, string>();
  const keyOf = (direction: ImportDirection, description: string) => `${direction}:${description}`;
  for (const direction of ["expense", "revenue"] as const) {
    const descriptions = [
      ...new Set(
        rows
          .filter((row) => row.direction === direction && row.categoryId === null)
          .map((row) => row.description),
      ),
    ];
    const allowed = categorizable(catalog, direction);
    if (descriptions.length === 0 || allowed.size === 0 || !deps.itemCategorizer) continue;
    try {
      const answer = await deps.itemCategorizer.categorize({
        kind: direction,
        items: descriptions.map((description) => ({ description, ncm: null })),
        categories: [...allowed.keys()],
        onUsage,
      });
      if (!answer.ok || answer.value.length !== descriptions.length) continue;
      descriptions.forEach((description, index) => {
        const name = answer.value[index];
        const id = name == null ? undefined : allowed.get(name);
        if (id) chosen.set(keyOf(direction, description), id);
      });
    } catch (error) {
      deps.logger.warn({ error: describeError(error) }, "classificação da importação falhou");
    }
  }

  return (row) => {
    const categoryId = row.categoryId ?? chosen.get(keyOf(row.direction, row.description));
    if (categoryId) return { categoryId, flags: row.flags };
    return {
      categoryId: fallbackCategoryId(catalog, row.direction),
      flags: [...row.flags, "category_to_review"],
    };
  };
}

/** Uma linha de dados do arquivo, seja qual for o formato. */
interface SourceRow {
  /** O que a interpretação lê. */
  readonly cells: readonly string[];
  /** O que o lote guarda. */
  readonly stored: readonly string[];
  /** A linha do arquivo (planilha) ou a ordem da transação (OFX). */
  readonly position: number;
  readonly numeric?: ReadonlySet<number> | undefined;
  /** FITID do OFX. */
  readonly externalId: string | null;
}

/** A coluna do valor em `ofxCells`: decimal com ponto, que não é número de cartão. */
const OFX_NUMERIC: ReadonlySet<number> = new Set([1]);

/**
 * Extrato OFX, pela extensão ou pelo conteúdo; nulo quando é CSV ou XLSX do banco, que segue o
 * caminho de planilha.
 */
function readStatement(
  bytes: Uint8Array,
  fileName: string,
): { data: SourceRow[] } | { errorCode: ImportErrorCode } | null {
  // O banco recusa o NUL, como na grade das planilhas.
  const source = decodeText(bytes).replaceAll("\u0000", "");
  if (!fileName.trim().toLowerCase().endsWith(".ofx") && !/<OFX>/i.test(source)) return null;
  const parsed = parseOfx(source);
  if (!parsed.ok) return { errorCode: parsed.error.code };
  if (parsed.value.length === 0) return { errorCode: "empty_file" };
  if (parsed.value.length > IMPORT_MAX_ROWS) return { errorCode: "too_many_rows" };
  return {
    data: parsed.value.map((transaction, index) => {
      const cells = ofxCells(transaction);
      return {
        cells,
        stored: redactCells(cells, OFX_NUMERIC),
        position: index + 1,
        externalId: transaction.fitId || null,
      };
    }),
  };
}

type ReadyRow = Extract<ImportRowDraft, { status: "ok" | "duplicate" }>;

const daysEarlier = (date: string, days: number) =>
  new Date(Date.parse(date) - days * 86_400_000).toISOString().slice(0, 10);

/**
 * Conciliação das linhas novas do extrato (RF35.Obs5), só com os lançamentos que quem enviou
 * enxerga e que nenhuma outra linha consumiu como duplicata (um lançamento cobre uma linha). Exata e ambígua começam fora da gravação; a próxima vai conciliada.
 */
async function reconcileStatement(
  imports: Pick<ImportRepo, "reconcileCandidates">,
  where: { tenantId: string; unitId: string; viewer: ImportViewer },
  rows: readonly ImportRowDraft[],
  consumed: ReadonlySet<string>,
): Promise<readonly ImportRowDraft[]> {
  const open = rows.filter((row): row is ReadyRow => row.status === "ok");
  const dates = open.map((row) => row.occurredOn).sort();
  const first = dates[0];
  const last = dates.at(-1);
  if (!first || !last) return rows;
  const candidates = await imports.reconcileCandidates(
    where.tenantId,
    where.viewer,
    where.unitId,
    daysEarlier(first, RECONCILE_WINDOW_DAYS),
    last,
  );
  const free = candidates.filter((candidate) => !consumed.has(candidate.entryId));
  const results = new Map(reconcile(open, free).map((item) => [item.position, item]));
  return rows.map((row): ImportRowDraft => {
    const match = row.status === "ok" ? results.get(row.position) : undefined;
    if (row.status !== "ok" || !match || match.kind === "none") return row;
    if (match.kind === "ambiguous") {
      return { ...row, candidateEntryIds: match.candidateIds, decision: "skip" };
    }
    return {
      ...row,
      matchEntryId: match.entryId,
      matchKind: match.kind,
      decision: match.kind === "exact" ? "skip" : "reconcile",
    };
  });
}

/**
 * Worker `analyze-import` (E14b, RF35): lê o arquivo e monta a prévia. Não grava lançamento
 * (RF35.R3). A IA só sugere colunas e categorias; datas e valores saem do arquivo. O lote é a
 * fonte da verdade e `saveAnalysis` é guardado pela versão. Nada do arquivo vai para o log.
 */
export function createAnalyzeImport(
  deps: AnalyzeImportDeps,
): (payload: unknown, attempt?: ImportJobAttempt) => Promise<ImportJobOutcome> {
  async function analyze(
    record: ImportRecord,
    onUsage: (usage: AiUsageRecord) => void,
  ): Promise<ImportJobOutcome> {
    const { tenantId, unitId } = record;
    const fail = (code: ImportErrorCode) => failImport(deps, record, "analyzing", code);

    const authority = await loadImportAuthority(deps.access, {
      tenantId,
      unitId,
      userId: record.createdBy,
    });
    if (!authority) return fail("not_allowed");
    const { actor, membershipId } = authority;
    const guard: ImportAuthorGuard = {
      userId: record.createdBy,
      membershipId,
      unitId,
      clock: deps.clock,
      expected: actor,
    };
    if (deps.imports.checkWritable && !(await deps.imports.checkWritable(tenantId, guard))) {
      return fail("not_allowed");
    }

    const file = await deps.media.get(record.fileKey);
    if (!file) return fail("file_not_found");

    const save = async (analysis: {
      rowCount: number;
      preview: ImportPreview | null;
      mapping: ColumnMapping | null;
      mappingSource: "ai" | "user" | null;
      rows: readonly ImportRowDraft[];
      errorCode: ImportErrorCode | null;
    }): Promise<ImportJobOutcome> => {
      await deps.beforeSave?.();
      const { rowCount, rows, ...rest } = analysis;
      try {
        const done = await deps.imports.saveAnalysis(
          tenantId,
          record.id,
          {
            ...rest,
            expectedVersion: record.version,
            rows,
            counts: {
              rowCount,
              duplicateCount: rows.filter((row) => row.status === "duplicate").length,
              errorCount: rows.filter((row) => row.status === "error").length,
            },
          },
          guard,
        );
        return done ? "done" : "skipped";
      } catch (error) {
        if (error instanceof AccountAccessError) return fail("not_allowed");
        throw error;
      }
    };

    let data: readonly SourceRow[];
    let mapping: ColumnMapping;
    // O OFX não tem colunas: o mapeamento é fixo e não fica no lote.
    let saved: { mapping: ColumnMapping | null; mappingSource: "ai" | "user" | null };
    let preview: ImportPreview | null = null;

    const statement =
      record.kind === "bank_statement" ? readStatement(file.bytes, record.fileName) : null;
    if (statement) {
      if ("errorCode" in statement) return fail(statement.errorCode);
      data = statement.data;
      mapping = OFX_COLUMN_MAPPING;
      saved = { mapping: null, mappingSource: null };
    } else {
      const grid = readGrid(file.bytes, record.fileName);
      if ("errorCode" in grid) return fail(grid.errorCode);

      // O mapeamento da pessoa vale como está, inclusive a linha do cabeçalho.
      const userMapping = record.mappingSource === "user" ? record.mapping : null;
      const headerRow = userMapping?.headerRow ?? firstFilledRow(grid);
      // Linha toda vazia não é dado nem erro; a posição é a do arquivo, contada antes de tirá-la.
      data =
        headerRow < 0
          ? []
          : grid.rows
              .map((cells, index) => ({
                cells,
                stored: cells,
                position: index + 1,
                numeric: grid.numericColumns?.[index],
                externalId: null,
              }))
              .slice(headerRow + 1)
              .filter((row) => !isBlank(row.cells));
      if (data.length === 0 && !userMapping) return fail("empty_file");
      if (data.length > IMPORT_MAX_ROWS) return fail("too_many_rows");

      // Cabeçalho e amostra sem CPF nem cartão: é o que a IA recebe e o que a tela mostra.
      const headerCells = grid.rows[headerRow];
      const header = redactCells(headerCells ?? []);
      const sample = data
        .slice(0, IMPORT_PREVIEW_LIMITS.sampleRows)
        .map((row) => redactCells(row.cells, row.numeric));
      preview = headerCells ? previewOf(headerRow, header, sample) : null;

      if (userMapping) {
        mapping = userMapping;
      } else {
        const suggested = await deps.columnMapper.suggest({
          kind: record.kind,
          header,
          sample,
          onUsage,
        });
        if (!suggested.ok) {
          return save({
            rowCount: data.length,
            preview,
            mapping: null,
            mappingSource: null,
            rows: [],
            errorCode: "mapping_needed",
          });
        }
        mapping = { ...suggested.value, headerRow };
      }
      saved = { mapping, mappingSource: userMapping ? "user" : "ai" };
    }

    const catalog = await deps.store.loadCatalog(tenantId);
    const unit = catalog.units.find((candidate) => candidate.id === unitId);
    if (!unit) return fail("not_allowed");
    const interpreted = interpretImportRows(
      data.map((row) => row.cells),
      mapping,
      {
        kind: record.kind,
        catalog,
        unitDefaultChannelId: unit.defaultSalesChannelId,
        today: deps.clock.today(unit.timezone),
      },
      data.some((row) => row.numeric)
        ? data.map((row) => row.numeric ?? new Set<number>())
        : undefined,
    );

    const categoryOf = await categorize(
      deps,
      interpreted.filter((row): row is OkRow => row.status === "ok"),
      catalog,
      onUsage,
    );

    const now = deps.clock.now();
    const supplierIds = supplierIndex(catalog);
    const drafts: ImportRowDraft[] = interpreted.map((row, index) => {
      const source = data[index];
      if (!source) throw new Error("linha interpretada sem origem");
      const { position, externalId } = source;
      const cells = [...source.stored];
      if (row.status === "error") {
        return { position, cells, status: "error", errorCode: row.errorCode };
      }
      const { categoryName: _name, status: _status, ...fields } = row;
      const category = categoryOf(row);
      // Categoria escrita que não casou: a sugestão fica, mas a pessoa precisa conferir.
      const column = mapping.columns.category;
      const unmatched =
        row.categoryId === null && column !== null && (source.cells[column] ?? "").trim() !== "";
      const ready: ImportRowForApply = {
        ...fields,
        categoryId: category.categoryId,
        flags: unmatched
          ? [...new Set([...category.flags, "category_to_review" as const])]
          : category.flags,
        position,
        status: "ok",
      };
      // Ensaio da gravação: o que ela recusaria já aparece como erro na prévia.
      const built = buildImportEntry(ready, {
        catalog,
        supplierIds,
        kind: record.kind,
        tenantId,
        unitId,
        userId: record.createdBy,
        actor,
        id: deps.newId(),
        at: now,
      });
      if ("errorCode" in built) {
        return { position, cells, status: "error", errorCode: built.errorCode };
      }
      return { ...ready, cells, externalId, decision: "import" };
    });

    // Transação que uma importação concluída da unidade já trouxe (FITID).
    const viewer: ImportViewer = { userId: record.createdBy, actor };
    const known = await deps.imports.previousFitIds(
      tenantId,
      viewer,
      unitId,
      data.flatMap((row) => (row.externalId ? [row.externalId] : [])),
    );
    const ready = drafts
      .filter((row): row is ReadyRow => row.status !== "error")
      .map(
        (row): ReadyRow =>
          row.externalId && known.has(row.externalId) ? { ...row, status: "duplicate" } : row,
      );
    const dates = ready.map((row) => row.occurredOn).sort();
    const from = dates[0];
    const to = dates.at(-1);
    // Duplicidade no recorte de quem enviou: salário que ele não vê não é revelado (RF06.R3).
    // As repetidas pelo FITID ficam primeiro com o lançamento delas.
    const same =
      from && to
        ? matchDuplicates(
            ready,
            await deps.imports.existingForDuplicates(tenantId, viewer, unitId, from, to),
          )
        : new Map<number, { entryId: string }>();
    const duplicates = new Set([
      ...same.keys(),
      ...ready.filter((row) => row.status === "duplicate").map((row) => row.position),
    ]);
    const marked = drafts.map(
      (row): ImportRowDraft =>
        row.status !== "error" && duplicates.has(row.position)
          ? { ...row, status: "duplicate", decision: "skip" }
          : row,
    );
    const rows =
      record.kind === "bank_statement"
        ? await reconcileStatement(
            deps.imports,
            { tenantId, unitId, viewer },
            marked,
            // O da repetida pelo FITID não entra aqui: o repositório já o tira dos candidatos.
            new Set([...same.values()].map((found) => found.entryId)),
          )
        : marked;
    return save({
      rowCount: data.length,
      preview,
      ...saved,
      rows,
      errorCode: null,
    });
  }

  return async (payload, attempt) => {
    const parsed = importJobSchema.safeParse(payload);
    if (!parsed.success) {
      deps.logger.error({ issues: parsed.error.issues.length }, "job analyze-import inválido");
      return "skipped";
    }
    const { tenantId, importId } = parsed.data;
    const record = await deps.imports
      .claimForAnalysis(tenantId, importId)
      .catch((error: unknown) => {
        deps.logger.error(
          { importId, error: describeError(error) },
          "falha ao assumir a análise da importação",
        );
        throw error;
      });
    // XML de nota é processado na requisição, nunca pelas filas.
    if (!record || record.kind === "nfe_xml") {
      deps.logger.info({ importId }, "importação sem análise pendente, job ignorado");
      return "skipped";
    }

    const usage: AiUsageRecord[] = [];
    const startedAt = performance.now();
    try {
      const outcome = await analyze(record, (item) => usage.push(item));
      deps.logger.info(
        { importId, outcome, durationMs: Math.round(performance.now() - startedAt) },
        "análise da importação concluída",
      );
      return outcome;
    } catch (error) {
      await handleImportError(deps, record, "analyzing", error, attempt);
      throw error;
    } finally {
      // O custo da IA já aconteceu, com a análise dando certo ou não (RNF08).
      if (usage.length > 0) {
        await deps.store
          .recordAiUsage({ tenantId, inboundMessageId: null, usage })
          .catch((error: unknown) =>
            deps.logger.error(
              { importId, error: describeError(error) },
              "uso de IA não registrado",
            ),
          );
      }
    }
  };
}
