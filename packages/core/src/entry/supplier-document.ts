import { comparableCnpj } from "../fiscal/cnpj";
import { formatCnpj } from "../registry/unit";
import { type CatalogSnapshot, type CatalogSupplier, normalizeName } from "./catalog";

export type SupplierByDocument =
  | { readonly kind: "existing"; readonly supplierId: string; readonly setDocument: boolean }
  | { readonly kind: "new"; readonly name: string; readonly document: string };

/** Segue `mergedIntoId` até o fornecedor vivo; nulo se o destino sumiu ou há ciclo (RF10). */
function followMerge(catalog: CatalogSnapshot, start: CatalogSupplier): CatalogSupplier | null {
  const seen = new Set<string>();
  let current: CatalogSupplier | undefined = start;
  while (current !== undefined) {
    const next: string | null = current.mergedIntoId ?? null;
    if (next === null) return current;
    if (seen.has(current.id)) return null;
    seen.add(current.id);
    current = catalog.suppliers.find((supplier) => supplier.id === next);
  }
  return null;
}

/**
 * Fornecedor do emitente da nota (RF10.CA01, E14a). Ordem:
 * 1. pelo CNPJ (mesmo em fornecedor mesclado: segue até o destino; `setDocument` se o destino
 *    não tem CNPJ);
 * 2. pelo nome ou apelido normalizado, só entre os vivos sem CNPJ (`setDocument`);
 * 3. senão um novo com o CNPJ. Se o nome já é de outro fornecedor (outro CNPJ, ou mesclado),
 *    o nome novo ganha o CNPJ formatado, porque o nome normalizado é único por empresa e nome
 *    é identidade fraca: nunca liga a nota ao homônimo errado.
 * O catálogo ainda não traz situação ativo/inativo para fornecedor.
 */
export function resolveSupplierByDocument(
  catalog: CatalogSnapshot,
  issuer: { readonly cnpj: string; readonly name: string },
): SupplierByDocument {
  const document = comparableCnpj(issuer.cnpj) ?? issuer.cnpj;

  const byDocument = catalog.suppliers.find(
    (supplier) => comparableCnpj(supplier.document) === document,
  );
  if (byDocument) {
    const target = followMerge(catalog, byDocument);
    if (target !== null) {
      return {
        kind: "existing",
        supplierId: target.id,
        setDocument: comparableCnpj(target.document) === null,
      };
    }
  }

  const key = normalizeName(issuer.name);
  const sameName = (supplier: CatalogSupplier) =>
    [supplier.name, ...supplier.aliases].some((name) => normalizeName(name) === key);
  const byName = catalog.suppliers.find(
    (supplier) =>
      (supplier.mergedIntoId ?? null) === null &&
      comparableCnpj(supplier.document) === null &&
      sameName(supplier),
  );
  if (byName) return { kind: "existing", supplierId: byName.id, setDocument: true };

  const name = issuer.name.trim();
  const taken = catalog.suppliers.some(sameName);
  return { kind: "new", name: taken ? `${name} (${formatCnpj(document)})` : name, document };
}
