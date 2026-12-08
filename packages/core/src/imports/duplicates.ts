import { normalizeName } from "../entry/catalog";

interface Comparable {
  readonly occurredOn: string;
  readonly amountCents: number;
  readonly description: string;
}

const keyOf = (item: Comparable) =>
  JSON.stringify([item.occurredOn, item.amountCents, normalizeName(item.description)]);

/**
 * Cada existente absorve uma linha só: as linhas na ordem recebida, os existentes iguais também.
 * Devolve o existente que cada posição consumiu.
 */
function absorb<E extends Comparable>(
  rows: readonly (Comparable & { readonly position: number })[],
  existing: readonly E[],
): Map<number, E> {
  const available = new Map<string, E[]>();
  // Ao contrário, para `pop` entregar na ordem recebida.
  for (const entry of [...existing].reverse()) {
    const key = keyOf(entry);
    const same = available.get(key);
    if (same) same.push(entry);
    else available.set(key, [entry]);
  }
  const consumed = new Map<number, E>();
  for (const row of rows) {
    const found = available.get(keyOf(row))?.pop();
    if (found) consumed.set(row.position, found);
  }
  return consumed;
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
  const ordered = [...rows].sort((a, b) => a.position - b.position);
  return new Set(absorb(ordered, existing).keys());
}

/**
 * Linhas ainda não dadas como duplicatas que coincidem com um lançamento, com o existente que cada
 * uma consumiu. As que já eram duplicatas (forçadas, puladas ou repetidas pelo FITID) ficam com o
 * existente delas primeiro e não aparecem no resultado.
 */
export function matchDuplicates<E extends Comparable>(
  rows: readonly (Comparable & { readonly position: number; readonly status: string })[],
  existing: readonly E[],
): ReadonlyMap<number, E> {
  const wasDuplicate = (row: { status: string }) => Number(row.status === "duplicate");
  const ordered = [...rows].sort(
    (a, b) => wasDuplicate(b) - wasDuplicate(a) || a.position - b.position,
  );
  const consumed = absorb(ordered, existing);
  for (const row of ordered) if (wasDuplicate(row)) consumed.delete(row.position);
  return consumed;
}

/**
 * Na gravação: linhas que a prévia dava como novas e que agora coincidem com um lançamento (outro
 * lote do mesmo arquivo, por exemplo).
 */
export function lateDuplicates(
  rows: readonly (Comparable & { readonly position: number; readonly status: string })[],
  existing: readonly Comparable[],
): ReadonlySet<number> {
  return new Set(matchDuplicates(rows, existing).keys());
}
