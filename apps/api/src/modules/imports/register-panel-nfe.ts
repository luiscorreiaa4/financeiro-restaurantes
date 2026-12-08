import {
  type Clock,
  type EntryStore,
  entryScopeFor,
  type ImportRecord,
  type ImportRepo,
  type ImportViewer,
  type ItemCategorizer,
  type MediaStore,
} from "@app/core";
import { type Database, entryReader, withTenant } from "@app/db";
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
 * Gravar e concluir são duas transações, por isso a função é repetível: lote que já tem lançamento
 * é só concluído, nunca marcado como falha. Erro inesperado deixa o lote em `importing` para a
 * repetição da mesma chave terminar.
 */
export async function finishPanelNfe(
  deps: PanelNfeDeps,
  input: { record: ImportRecord; viewer: ImportViewer },
): Promise<PanelNfeOutcome> {
  const { record, viewer } = input;
  const { tenantId, id, unitId } = record;

  /** Conclui se o lote já tem lançamento (desta tentativa ou de outra simultânea). */
  const completeIfSaved = async (): Promise<boolean> => {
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
      },
    );
  } catch (error) {
    // A outra tentativa do mesmo lote gravou primeiro.
    if (await completeIfSaved()) return completed(false);
    throw error;
  }

  if (result.ok) {
    await deps.imports.apply(tenantId, id, [], []);
    return completed(result.value.missingCnpj);
  }
  // `markFailed` recusa lote com lançamento: uma tentativa simultânea pode ter acabado de gravar.
  if (!(await deps.imports.markFailed(tenantId, id, result.error.code, "importing"))) {
    if (await completeIfSaved()) return completed(false);
  }
  return { kind: "refused", error: result.error };
}
