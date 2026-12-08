import {
  type Clock,
  can,
  type EntryChange,
  type EntryStore,
  err,
  type ImportRepo,
  type ImportViewer,
  ok,
  type Result,
  softDeleteEntry,
  UNDO_WINDOW_DAYS,
  unflagEntry,
} from "@app/core";

const REASON = "Importação desfeita";
const DAY_MS = 86_400_000;

export type UndoImportErrorCode =
  /** Não existe, é de outra empresa ou de unidade fora do acesso: 404. */
  | "not_found"
  | "forbidden"
  /** Só lote `completed` se desfaz. */
  | "invalid_state"
  | "undo_window_closed"
  /** Há lançamento que a pessoa não pode excluir (folha ou outra unidade). */
  | "import_has_restricted"
  /** Os lançamentos mudaram durante o desfazer: tentar de novo. */
  | "conflict";

export interface UndoImportDeps {
  readonly imports: Pick<ImportRepo, "findForActor" | "entriesForUndo" | "markUndone">;
  readonly store: Pick<EntryStore, "applyChanges">;
  readonly clock: Clock;
}

/**
 * Desfazer (RF35.Obs1): até 30 dias da conclusão, todos os lançamentos criados pelo lote vão para
 * a lixeira, mesmo os já editados; o conciliado com diferença (RF35.Obs5) já existia antes e só
 * perde VALOR_A_REVISAR. Canal `web`, tudo ou nada. A situação da conta (RF37) é conferida pelo
 * guard da rota.
 */
export function createUndoImport(deps: UndoImportDeps) {
  return async (input: {
    tenantId: string;
    importId: string;
    viewer: ImportViewer;
  }): Promise<Result<{ removed: number }, { code: UndoImportErrorCode }>> => {
    const { tenantId, importId, viewer } = input;
    const fail = (code: UndoImportErrorCode) => err({ code });
    const view = await deps.imports.findForActor(tenantId, importId, viewer);
    if (!view) return fail("not_found");
    const { summary } = view;
    if (!can(viewer.actor, "import:data")) return fail("forbidden");
    if (summary.status !== "completed" || summary.completedAt === null) {
      return fail("invalid_state");
    }
    const now = deps.clock.now();
    if (now.getTime() - Date.parse(summary.completedAt) > UNDO_WINDOW_DAYS * DAY_MS) {
      return fail("undo_window_closed");
    }

    // Quem não vê folha: a gravação recusa se a categoria virou sensível depois desta leitura.
    const forbidSensitive = !can(viewer.actor, "entry:delete", { categoryIsSensitive: true });
    let removed = 0;
    // Duas voltas: uma edição no meio recusa a transação inteira, e a releitura a resolve.
    for (let round = 0; ; round++) {
      const found = await deps.imports.entriesForUndo(tenantId, importId);
      const allowed = found.every(({ entry, categoryIsSensitive }) =>
        can(viewer.actor, "entry:delete", { unitId: entry.unitId, categoryIsSensitive }),
      );
      if (!allowed) return fail("import_has_restricted");
      const context = { actorId: viewer.userId, channel: "web" as const, at: now };
      const changes: EntryChange[] = found.map(({ entry, reconciled }) => {
        const change = reconciled
          ? unflagEntry(entry, "amount_to_review", context)
          : softDeleteEntry(entry, context, { reason: REASON });
        if (!change.ok) throw new Error(`desfazer recusado pelo domínio: ${change.error.code}`);
        return change.value;
      });
      if (
        changes.length === 0 ||
        (await deps.store.applyChanges(tenantId, changes, { forbidSensitive }))
      ) {
        removed = found.filter(({ reconciled }) => !reconciled).length;
        break;
      }
      if (round > 0) return fail("conflict");
    }

    // Se cair antes daqui, repetir acha a lista vazia e só marca o lote.
    if (!(await deps.imports.markUndone(tenantId, importId, viewer.userId)) && removed === 0) {
      return fail("invalid_state");
    }
    return ok({ removed });
  };
}
