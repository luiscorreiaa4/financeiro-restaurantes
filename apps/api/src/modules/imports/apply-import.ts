import {
  type Actor,
  type BusinessDate,
  type CatalogSnapshot,
  type Clock,
  type EntryChange,
  type EntryStore,
  type ImportApplyPrepared,
  type ImportAuthorGuard,
  type ImportRecord,
  type ImportRepo,
  type ImportRowForApply,
  type ImportSkippedDuplicate,
  lateDuplicates,
  normalizeName,
  type RowErrorCode,
  revalidateImportRow,
  supplierIndex,
} from "@app/core";
import { AccountAccessError, type PanelAccessStore } from "@app/db";
import type { JobLogger } from "../../infra/logger";
import { describeError } from "../inbound/process-inbound";
import { buildImportEntry } from "./build-entry";
import { loadImportAuthority } from "./import-access";
import { failImport, handleImportError } from "./job-failure";
import { type ImportJobAttempt, type ImportJobOutcome, importJobSchema } from "./queues";

export interface ApplyImportHooks {
  /** Roda após a leitura fora de transação e antes de entrar na transação de gravação. */
  readonly afterRead?: () => Promise<void>;
  /** Roda dentro da transação de gravação, após efeitos e antes do commit. */
  readonly afterEffect?: () => Promise<void>;
}

export interface ApplyImportDeps {
  readonly imports: ImportRepo;
  readonly store: Pick<EntryStore, "loadCatalog">;
  /** Vínculo atual de quem confirmou: o job refaz a autorização. */
  readonly access: PanelAccessStore;
  readonly clock: Clock;
  /** UUID v7. */
  readonly newId: () => string;
  readonly logger: JobLogger;
  /** Só para testes determinísticos de concorrência/rollback. */
  readonly hooks?: ApplyImportHooks;
}

/** Fornecedores citados que ainda não existem, um por nome; entram também em `index`. */
function missingSuppliers(
  index: Map<string, string>,
  rows: readonly ImportRowForApply[],
  newId: () => string,
): { id: string; name: string }[] {
  const created: { id: string; name: string }[] = [];
  for (const { supplierName } of rows) {
    if (supplierName === null) continue;
    const key = normalizeName(supplierName);
    if (index.has(key)) continue;
    const supplier = { id: newId(), name: supplierName };
    index.set(key, supplier.id);
    created.push(supplier);
  }
  return created;
}

function prepareApplyEntries(input: {
  readonly record: ImportRecord;
  readonly rows: readonly ImportRowForApply[];
  readonly skippedDuplicates: readonly ImportSkippedDuplicate[];
  readonly catalog: CatalogSnapshot;
  readonly existing: readonly {
    readonly entryId: string;
    readonly occurredOn: BusinessDate;
    readonly amountCents: number;
    readonly description: string;
  }[];
  readonly actor: Actor;
  readonly userId: string;
  readonly at: Date;
  readonly newId: () => string;
}): ImportApplyPrepared {
  const { record, rows, skippedDuplicates, catalog, existing, actor, userId, at, newId } = input;
  const { unitId } = record;
  const unit = catalog.units.find((candidate) => candidate.id === unitId);
  if (!unit) throw new AccountAccessError("forbidden");

  const supplierIds = supplierIndex(catalog);
  const suppliers = missingSuppliers(supplierIds, rows, newId);
  const late =
    rows.length > 0 ? lateDuplicates([...rows, ...skippedDuplicates], existing) : new Set<number>();

  const changes: { position: number; change: EntryChange }[] = [];
  const rowErrors: { position: number; errorCode: RowErrorCode }[] = [];
  for (const row of rows) {
    const current = revalidateImportRow(row, {
      catalog,
      unitDefaultChannelId: unit.defaultSalesChannelId,
    });
    const flagged = late.has(row.position)
      ? { ...current, flags: [...new Set([...current.flags, "possible_duplicate" as const])] }
      : current;
    const built = buildImportEntry(flagged, {
      catalog,
      supplierIds,
      kind: record.kind,
      tenantId: record.tenantId,
      unitId,
      userId,
      actor,
      id: newId(),
      at,
    });
    if ("errorCode" in built) {
      rowErrors.push({ position: row.position, errorCode: built.errorCode });
    } else {
      changes.push({ position: row.position, change: built.change });
    }
  }

  // Fornecedor só de linha recusada não é criado.
  const used = new Set(changes.map(({ change }) => change.entry.supplierId));
  return {
    changes,
    newSuppliers: suppliers.filter((supplier) => used.has(supplier.id)),
    rowErrors,
  };
}

/**
 * Worker `apply-import` (E14b, RF35): grava a importação confirmada numa transação só
 * (`ImportRepo.applyAuthorized`, que trava assinatura, vínculo, unidade e lote e relê catálogo,
 * duplicidade e conciliação com a autoridade atual). Autor e permissões são de quem confirmou;
 * canal `import`.
 */
export function createApplyImport(
  deps: ApplyImportDeps,
): (payload: unknown, attempt?: ImportJobAttempt) => Promise<ImportJobOutcome> {
  return async (payload, attempt) => {
    const parsed = importJobSchema.safeParse(payload);
    if (!parsed.success) {
      deps.logger.error({ issues: parsed.error.issues.length }, "job apply-import inválido");
      return "skipped";
    }
    const { tenantId, importId } = parsed.data;
    const claim = await deps.imports.claimForApply(tenantId, importId).catch((error: unknown) => {
      deps.logger.error(
        { importId, error: describeError(error) },
        "falha ao assumir a gravação da importação",
      );
      throw error;
    });
    // XML de nota é concluído por quem o registrou; concluir aqui esconderia uma falha dele.
    if (!claim || claim.record.kind === "nfe_xml") {
      deps.logger.info({ importId }, "importação sem gravação pendente, job ignorado");
      return "skipped";
    }
    const { record, rows } = claim;
    const { unitId } = record;

    try {
      const userId = record.confirmedBy;
      const authority =
        userId === null
          ? null
          : await loadImportAuthority(deps.access, { tenantId, unitId, userId });
      if (userId === null || !authority) {
        return await failImport(deps, record, "importing", "not_allowed");
      }
      const { actor, membershipId } = authority;
      const guard: ImportAuthorGuard = {
        userId,
        membershipId,
        unitId,
        clock: deps.clock,
        expected: actor,
      };
      if (deps.imports.checkWritable && !(await deps.imports.checkWritable(tenantId, guard))) {
        return await failImport(deps, record, "importing", "not_allowed");
      }

      await deps.hooks?.afterRead?.();

      let result: Awaited<ReturnType<ImportRepo["apply"]>>;
      if (deps.imports.applyAuthorized) {
        result = await deps.imports.applyAuthorized({
          tenantId,
          importId,
          guard,
          prepare: (ctx) =>
            prepareApplyEntries({
              ...ctx,
              userId,
              newId: deps.newId,
            }),
          afterEffect: deps.hooks?.afterEffect,
        });
      } else {
        const catalog = await deps.store.loadCatalog(tenantId);
        const dates = rows.map((row) => row.occurredOn).sort();
        const from = dates[0];
        const to = dates.at(-1);
        const existing =
          from && to
            ? await deps.imports.existingForDuplicates(
                tenantId,
                { userId, actor },
                unitId,
                from,
                to,
                importId,
              )
            : [];
        const at = deps.clock.now();
        const prepared = prepareApplyEntries({
          record,
          rows,
          skippedDuplicates: claim.skippedDuplicates,
          catalog,
          existing,
          actor,
          userId,
          at,
          newId: deps.newId,
        });
        result = await deps.imports.apply(
          tenantId,
          importId,
          prepared.changes,
          prepared.newSuppliers,
          prepared.rowErrors,
          { viewer: { userId, actor }, at },
          guard,
        );
      }

      if (!result.applied) return "skipped";
      deps.logger.info(
        { importId, importedCount: result.importedCount, errorCount: result.errorCount },
        "importação gravada",
      );
      return "done";
    } catch (error) {
      if (error instanceof AccountAccessError) {
        return await failImport(deps, record, "importing", "not_allowed");
      }
      await handleImportError(deps, record, "importing", error, attempt);
      throw error;
    }
  };
}
