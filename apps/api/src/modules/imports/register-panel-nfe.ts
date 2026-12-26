import {
  type Clock,
  type EntryStore,
  entryScopeFor,
  type ImportRecord,
  type ImportRepo,
  type ImportViewer,
  type ItemCategorizer,
  type MediaStore,
  type PanelWriteProof,
} from "@app/core";
import {
  AccountAccessError,
  type Database,
  entryReader,
  PanelSessionExpired,
  withTenant,
} from "@app/db";
import { type RegisterNfeError, registerNfeXml } from "../fiscal/register-nfe-xml";

export interface PanelNfeDeps {
  readonly imports: ImportRepo;
  readonly store: EntryStore;
  readonly media: Pick<MediaStore, "get">;
  readonly appDb: Database;
  readonly itemCategorizer: ItemCategorizer | null;
  readonly clock: Clock;
  /** UUID v7. */
  readonly newId: () => string;
}

export type PanelNfeOutcome =
  | { readonly kind: "completed"; readonly missingCnpj: boolean }
  /** O lote ficou `failed` com o código da recusa. */
  | { readonly kind: "refused"; readonly error: RegisterNfeError };

/**
 * Registra o XML de um lote `nfe_xml` em `importing` e o conclui (DD-48): sem fila e sem prévia.
 * Distingue recuperação de lote que já tem lançamento gravado (caminho técnico comprovado,
 * inclusive após bloqueio) de nova criação (sujeita à guarda definitiva na transação de
 * `registerNfeXml`/`entry-store`).
 */
export async function finishPanelNfe(
  deps: PanelNfeDeps,
  input: { record: ImportRecord; viewer: ImportViewer; panelWrite?: PanelWriteProof },
): Promise<PanelNfeOutcome> {
  const { record, viewer, panelWrite } = input;
  const { tenantId, id, unitId } = record;

  /** Conclui em caminho técnico comprovado se o lote já tem lançamento gravado. */
  const completeIfSaved = async (): Promise<boolean> => {
    if (deps.imports.completeSavedNfe) {
      return deps.imports.completeSavedNfe(tenantId, id);
    }
    if ((await deps.imports.countEntries(tenantId, id)) === 0) return false;
    await deps.imports.apply(tenantId, id, [], []);
    return true;
  };
  const completed = (missingCnpj: boolean): PanelNfeOutcome => ({
    kind: "completed",
    missingCnpj,
  });

  if (await completeIfSaved()) return completed(false);

  const file = await deps.media.get(record.fileKey);
  // Arquivo sumido depois de aceito: não há o que repetir.
  if (!file) {
    await deps.imports.markFailed(tenantId, id, "file_not_found", "importing");
    throw new Error("arquivo da importação não encontrado");
  }
  const catalog = await deps.store.loadCatalog(tenantId);
  const { actor, userId } = viewer;
  const unitIds = actor.units === "all" ? catalog.units.map((unit) => unit.id) : [...actor.units];

  let result: Awaited<ReturnType<typeof registerNfeXml>>;
  try {
    result = await registerNfeXml(
      {
        store: deps.store,
        itemCategorizer: deps.itemCategorizer,
        clock: deps.clock,
        newId: deps.newId,
        // Duplicidade contra tudo o que quem envia vê, em todas as suas unidades (a nota pode ir
        // para outra pelo CNPJ); a folha invisível não se revela pelo sinal (RF06.R3).
        findRecent: async (since) => {
          const scope = entryScopeFor({ actor, userId, activeUnitId: "all" });
          if (!scope.ok) return [];
          return withTenant(deps.appDb, tenantId, (tx) =>
            entryReader.recent(tx, scope.value, since),
          );
        },
      },
      {
        tenantId,
        actor: { userId, actor, unitIds },
        senderUnitId: unitId,
        bytes: file.bytes,
        fileKey: record.fileKey,
        origin: { kind: "import", importId: id },
        channel: "import",
        ...(panelWrite ? { panelWrite } : {}),
      },
    );
  } catch (error) {
    // A outra tentativa do mesmo lote gravou primeiro.
    if (await completeIfSaved()) return completed(false);
    if (error instanceof AccountAccessError || error instanceof PanelSessionExpired) {
      await deps.imports
        .markFailed(tenantId, id, "not_allowed", "importing")
        .catch(() => undefined);
    }
    throw error;
  }

  if (result.ok) {
    await completeIfSaved();
    return completed(result.value.missingCnpj);
  }
  // `markFailed` recusa lote com lançamento: uma tentativa simultânea pode ter acabado de gravar.
  if (!(await deps.imports.markFailed(tenantId, id, result.error.code, "importing"))) {
    if (await completeIfSaved()) return completed(false);
  }
  return { kind: "refused", error: result.error };
}
