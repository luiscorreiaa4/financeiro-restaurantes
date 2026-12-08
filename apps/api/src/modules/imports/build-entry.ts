import {
  type Actor,
  type CatalogSnapshot,
  createEntry,
  type EntryChange,
  type ImportKind,
  type ImportRowForApply,
  prepareImportEntry,
  type RowErrorCode,
} from "@app/core";
import { canCreateInCategory } from "./import-access";

/**
 * Linha virando lançamento, o mesmo caminho no ensaio da análise e na gravação: o que a prévia
 * mostra como erro é o que a gravação recusaria.
 */
export function buildImportEntry(
  row: ImportRowForApply,
  ctx: {
    catalog: CatalogSnapshot;
    /** `supplierIndex` do cadastro, mais os fornecedores que o lote vai criar. */
    supplierIds: ReadonlyMap<string, string>;
    /** Do lote: receita de extrato entra sem taxa (DD-50). */
    kind: ImportKind;
    tenantId: string;
    unitId: string;
    userId: string;
    actor: Actor;
    id: string;
    at: Date;
  },
): { change: EntryChange } | { errorCode: RowErrorCode } {
  if (!canCreateInCategory(ctx.actor, ctx.catalog, ctx.unitId, row.categoryId)) {
    return { errorCode: "category_not_allowed" };
  }
  const draft = prepareImportEntry(row, ctx);
  const created = createEntry(draft, {
    id: ctx.id,
    tenantId: ctx.tenantId,
    actorId: ctx.userId,
    channel: "import",
    at: ctx.at,
  });
  if (created.ok) return { change: created.value };
  if (created.error.code === "FeeExceedsAmount") return { errorCode: "fee_exceeds_amount" };
  if (created.error.code === "SalesChannelRequired") return { errorCode: "sales_channel_required" };
  // O resto a interpretação já barrou: chegar aqui é defeito, não erro do arquivo.
  throw new Error(`lançamento importado recusado pelo domínio: ${created.error.code}`);
}
