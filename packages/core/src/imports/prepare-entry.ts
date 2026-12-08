import type { BusinessDate } from "../entry/business-date";
import { type CatalogSnapshot, normalizeName, resolveFeeRule } from "../entry/catalog";
import type { EntryDraft } from "../entry/entry";
import type { EntryFlag } from "../entry/interpret";
import { NO_FEE } from "../money";
import type { ImportDirection, ImportKind, ImportRowStatus } from "./types";

/** Linha guardada em `import_rows` que vai ser gravada (linha com erro nunca chega aqui). */
export interface ImportRowForApply {
  readonly position: number;
  readonly occurredOn: BusinessDate;
  readonly description: string;
  readonly amountCents: number;
  readonly direction: ImportDirection;
  readonly categoryId: string | null;
  readonly paymentMethodId: string | null;
  readonly salesChannelId: string | null;
  readonly supplierName: string | null;
  readonly orders: number | null;
  readonly paidOn: BusinessDate | null;
  readonly flags: readonly EntryFlag[];
  readonly status: Exclude<ImportRowStatus, "error">;
}

/**
 * Nome ou apelido normalizado de cada fornecedor (RF12.R7), na mesma regra de `findSupplier`
 * (mesclado fora, o primeiro vence). Montado uma vez por arquivo, em vez de uma busca por linha.
 */
export function supplierIndex(catalog: CatalogSnapshot): Map<string, string> {
  const index = new Map<string, string>();
  for (const supplier of catalog.suppliers) {
    if ((supplier.mergedIntoId ?? null) !== null) continue;
    for (const name of [supplier.name, ...supplier.aliases]) {
      const key = normalizeName(name);
      if (!index.has(key)) index.set(key, supplier.id);
    }
  }
  return index;
}

/**
 * Rascunho do lançamento importado, com a mesma regra de taxa do painel (`createEntry` calcula
 * taxa e líquido). Receita de extrato bancário entra sem taxa: o valor do extrato já é o líquido
 * (RF35.Obs9, DD-50). Duplicada que a pessoa mandou importar ganha POSSIVEL_DUPLICIDADE; importação
 * não marca DATA_ANTIGA (RF35.Obs7). Fornecedor novo: quem chama o cria antes e o põe no
 * `catalog`; nome que não está lá (nem em `supplierIds`, o índice pronto) fica sem fornecedor.
 */
export function prepareImportEntry(
  row: ImportRowForApply,
  ctx: {
    catalog: CatalogSnapshot;
    unitId: string;
    supplierIds?: ReadonlyMap<string, string>;
    /** Tipo do lote. */
    kind?: ImportKind;
  },
): EntryDraft {
  const { catalog } = ctx;
  const isRevenue = row.direction === "revenue";
  const paymentMethod = catalog.paymentMethods.find((item) => item.id === row.paymentMethodId);
  const channel = isRevenue
    ? catalog.salesChannels.find((item) => item.id === row.salesChannelId)
    : undefined;
  const fee =
    isRevenue && ctx.kind !== "bank_statement"
      ? resolveFeeRule({ paymentMethod: paymentMethod ?? null, salesChannel: channel ?? null })
      : NO_FEE;

  const flags = new Set(row.flags);
  if (row.status === "duplicate") flags.add("possible_duplicate");

  return {
    unitId: ctx.unitId,
    type: row.direction,
    occurredOn: row.occurredOn,
    paidOn: row.paidOn ?? row.occurredOn,
    orders: isRevenue ? row.orders : null,
    description: row.description,
    quantity: null,
    quantityUnit: null,
    amountCents: row.amountCents as EntryDraft["amountCents"],
    feePercentBp: fee.feePercentBp,
    feeFixedCents: fee.feeFixedCents,
    categoryId: row.categoryId,
    supplierId:
      row.supplierName === null
        ? null
        : ((ctx.supplierIds ?? supplierIndex(catalog)).get(normalizeName(row.supplierName)) ??
          null),
    paymentMethodId: row.paymentMethodId,
    salesChannelId: isRevenue ? row.salesChannelId : null,
    inboundMessageId: null,
    flags: [...flags],
  };
}
