import { normalizeName } from "../entry/catalog";

interface Comparable {
  readonly occurredOn: string;
  readonly amountCents: number;
  readonly description: string;
}

const keyOf = (item: Comparable) =>
  JSON.stringify([item.occurredOn, item.amountCents, normalizeName(item.description)]);

/** Cada existente absorve uma linha só, na ordem recebida. */
function absorb(
  rows: readonly (Comparable & { readonly position: number })[],
  existing: readonly Comparable[],
): ReadonlySet<number> {
  const available = new Map<string, number>();
  for (const entry of existing) {
    const key = keyOf(entry);
    available.set(key, (available.get(key) ?? 0) + 1);
  }
  const duplicates = new Set<number>();
  for (const row of rows) {
    const key = keyOf(row);
    const left = available.get(key) ?? 0;
    if (left === 0) continue;
    available.set(key, left - 1);
    duplicates.add(row.position);
  }
  return duplicates;
}

/**
 * Posições das linhas iguais (data, valor, descrição) a lançamentos já existentes (RF35.Obs2).
 * Multiconjunto: cada existente absorve uma linha só, na ordem do arquivo. Quem chama passa em
 * `existing` apenas o que o ator pode ver (sensível fica de fora para quem não o vê).
 */
export function markDuplicates(
  rows: readonly (Comparable & { readonly position: number })[],
  existing: readonly Comparable[],
): ReadonlySet<number> {
  return absorb(
    [...rows].sort((a, b) => a.position - b.position),
    existing,
  );
}

/**
 * Na gravação: linhas que a prévia dava como novas e que agora coincidem com um lançamento (outro
 * lote do mesmo arquivo, por exemplo). As que já eram duplicatas, forçadas ou puladas, ficam com o
 * existente delas primeiro.
 */
export function lateDuplicates(
  rows: readonly (Comparable & { readonly position: number; readonly status: string })[],
  existing: readonly Comparable[],
): ReadonlySet<number> {
  const wasDuplicate = (row: { status: string }) => Number(row.status === "duplicate");
  const ordered = [...rows].sort(
    (a, b) => wasDuplicate(b) - wasDuplicate(a) || a.position - b.position,
  );
  const matched = absorb(ordered, existing);
  return new Set(
    ordered
      .filter((row) => !wasDuplicate(row) && matched.has(row.position))
      .map((row) => row.position),
  );
}
