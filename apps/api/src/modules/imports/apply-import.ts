import {
  type Clock,
  type EntryChange,
  type EntryStore,
  type ImportRepo,
  type ImportRowForApply,
  lateDuplicates,
  normalizeName,
  type RowErrorCode,
  revalidateImportRow,
  supplierIndex,
} from "@app/core";
import type { PanelAccessStore } from "@app/db";
import type { JobLogger } from "../../infra/logger";
import { describeError } from "../inbound/process-inbound";
import { buildImportEntry } from "./build-entry";
import { loadImportActor } from "./import-access";
import { failImport, handleImportError } from "./job-failure";
import { type ImportJobAttempt, type ImportJobOutcome, importJobSchema } from "./queues";

export interface ApplyImportDeps {
  readonly imports: ImportRepo;
  readonly store: Pick<EntryStore, "loadCatalog">;
  /** Vínculo atual de quem confirmou: o job refaz a autorização. */
  readonly access: PanelAccessStore;
  readonly clock: Clock;
  /** UUID v7. */
  readonly newId: () => string;
  readonly logger: JobLogger;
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

/**
 * Worker `apply-import` (E14b, RF35): grava a importação confirmada numa transação só
 * (`ImportRepo.apply`, que trava o lote: repetir o job ou rodar em dois workers não duplica).
 * Autor e permissões são de quem confirmou, lidos agora; canal `import`.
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
      // O extrato (conciliação) chega na E14c.
      if (record.kind === "bank_statement") {
        return await failImport(deps, record, "importing", "unsupported_kind");
      }
      const userId = record.confirmedBy;
      const actor =
        userId === null ? null : await loadImportActor(deps.access, { tenantId, unitId, userId });
      if (userId === null || !actor) {
        return await failImport(deps, record, "importing", "not_allowed");
      }

      // Relido a cada tentativa: um fornecedor criado no meio passa a existir.
      const catalog = await deps.store.loadCatalog(tenantId);
      const unit = catalog.units.find((candidate) => candidate.id === unitId);
      if (!unit) return await failImport(deps, record, "importing", "not_allowed");
      const supplierIds = supplierIndex(catalog);
      const suppliers = missingSuppliers(supplierIds, rows, deps.newId);

      // Duplicidade conferida de novo: outro lote do mesmo arquivo pode ter gravado depois da
      // prévia. No recorte de quem confirma, e sem os lançamentos deste lote.
      const dates = rows.map((row) => row.occurredOn).sort();
      const from = dates[0];
      const to = dates.at(-1);
      const late =
        from && to
          ? lateDuplicates(
              [...rows, ...claim.skippedDuplicates],
              await deps.imports.existingForDuplicates(
                tenantId,
                { userId, actor },
                unitId,
                from,
                to,
                importId,
              ),
            )
          : new Set<number>();

      const at = deps.clock.now();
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
          tenantId,
          unitId,
          userId,
          actor,
          id: deps.newId(),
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
      const result = await deps.imports.apply(
        tenantId,
        importId,
        changes,
        suppliers.filter((supplier) => used.has(supplier.id)),
        rowErrors,
      );
      if (!result.applied) return "skipped";
      deps.logger.info(
        { importId, importedCount: result.importedCount, errorCount: result.errorCount },
        "importação gravada",
      );
      return "done";
    } catch (error) {
      await handleImportError(deps, record, "importing", error, attempt);
      throw error;
    }
  };
}
