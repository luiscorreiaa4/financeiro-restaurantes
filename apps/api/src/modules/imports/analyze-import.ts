import {
  type Actor,
  type AiUsageRecord,
  type CatalogSnapshot,
  type Clock,
  type ColumnMapper,
  type ColumnMapping,
  type EntryStore,
  FALLBACK_CATEGORY,
  fallbackCategoryId,
  IMPORT_MAX_ROWS,
  IMPORT_PREVIEW_LIMITS,
  type ImportDirection,
  type ImportPreview,
  type ImportRecord,
  type ImportRepo,
  type ImportRowDraft,
  type ImportRowForApply,
  type InterpretedRow,
  type ItemCategorizer,
  interpretImportRows,
  type MediaStore,
  markDuplicates,
  normalizeName,
  supplierIndex,
} from "@app/core";
import type { PanelAccessStore } from "@app/db";
import type { JobLogger } from "../../infra/logger";
import { describeError } from "../inbound/process-inbound";
import { buildImportEntry } from "./build-entry";
import { loadImportActor } from "./import-access";
import { failImport, handleImportError } from "./job-failure";
import {
  type ImportErrorCode,
  type ImportJobAttempt,
  type ImportJobOutcome,
  importJobSchema,
} from "./queues";
import { firstFilledRow, isBlank, readGrid, redactCells } from "./read-grid";

const SPREADSHEET_KINDS: readonly string[] = ["spreadsheet_entries", "sales_report"];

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

    if (!SPREADSHEET_KINDS.includes(record.kind)) return fail("unsupported_kind");
    const actor: Actor | null = await loadImportActor(deps.access, {
      tenantId,
      unitId,
      userId: record.createdBy,
    });
    if (!actor) return fail("not_allowed");

    const file = await deps.media.get(record.fileKey);
    if (!file) return fail("file_not_found");
    const grid = readGrid(file.bytes, record.fileName);
    if ("errorCode" in grid) return fail(grid.errorCode);

    // O mapeamento da pessoa vale como está, inclusive a linha do cabeçalho.
    const userMapping = record.mappingSource === "user" ? record.mapping : null;
    const headerRow = userMapping?.headerRow ?? firstFilledRow(grid);
    // Linha toda vazia não é dado nem erro; a posição é a do arquivo, contada antes de tirá-la.
    const data =
      headerRow < 0
        ? []
        : grid.rows
            .map((cells, index) => ({
              cells,
              position: index + 1,
              numeric: grid.numericColumns?.[index],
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
    const preview = headerCells ? previewOf(headerRow, header, sample) : null;

    const save = (
      mapping: ColumnMapping | null,
      rows: readonly ImportRowDraft[],
      errorCode: ImportErrorCode | null,
    ) =>
      deps.imports.saveAnalysis(tenantId, record.id, {
        expectedVersion: record.version,
        mapping,
        mappingSource: mapping ? (userMapping ? "user" : "ai") : null,
        rows,
        counts: {
          rowCount: data.length,
          duplicateCount: rows.filter((row) => row.status === "duplicate").length,
          errorCount: rows.filter((row) => row.status === "error").length,
        },
        errorCode,
        preview,
      });

    let mapping = userMapping;
    if (!mapping) {
      const suggested = await deps.columnMapper.suggest({
        kind: record.kind,
        header,
        sample,
        onUsage,
      });
      if (!suggested.ok) {
        return (await save(null, [], "mapping_needed")) ? "done" : "skipped";
      }
      mapping = { ...suggested.value, headerRow };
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
      grid.numericColumns ? data.map((row) => row.numeric ?? new Set<number>()) : undefined,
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
      const { position } = source;
      const cells = [...source.cells];
      if (row.status === "error") {
        return { position, cells, status: "error", errorCode: row.errorCode };
      }
      const { categoryName: _name, status: _status, ...fields } = row;
      const category = categoryOf(row);
      // Categoria escrita que não casou: a sugestão fica, mas a pessoa precisa conferir.
      const column = mapping.columns.category;
      const unmatched =
        row.categoryId === null && column !== null && (cells[column] ?? "").trim() !== "";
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
      return { ...ready, cells, decision: "import" };
    });

    const candidates = drafts.filter((row) => row.status !== "error");
    const dates = candidates.map((row) => row.occurredOn).sort();
    const from = dates[0];
    const to = dates.at(-1);
    // Duplicidade no recorte de quem enviou: salário que ele não vê não é revelado (RF06.R3).
    const duplicates =
      from && to
        ? markDuplicates(
            candidates,
            await deps.imports.existingForDuplicates(
              tenantId,
              { userId: record.createdBy, actor },
              unitId,
              from,
              to,
            ),
          )
        : new Set<number>();
    const rows = drafts.map(
      (row): ImportRowDraft =>
        row.status !== "error" && duplicates.has(row.position)
          ? { ...row, status: "duplicate", decision: "skip" }
          : row,
    );
    return (await save(mapping, rows, null)) ? "done" : "skipped";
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
