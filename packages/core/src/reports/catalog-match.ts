import { type CatalogSnapshot, normalizeName } from "../entry/catalog";
import type { EntryKindFilter, QueryDimension } from "./whatsapp-query";

// [PROVISÓRIO – P08] Casamento do item citado nas consultas do WhatsApp (DD-46).

export interface MatchableItem {
  readonly id: string;
  readonly name: string;
  readonly aliases: readonly string[];
}

export type ItemMatch =
  | { kind: "ok"; item: MatchableItem }
  | { kind: "ambiguous"; options: readonly MatchableItem[] }
  | { kind: "not_found" };

/** Palavras sem acento nem caixa: "Filé-Mignon 5kg" vira ["file", "mignon", "5kg"]. */
export function queryWords(text: string): string[] {
  return normalizeName(text)
    .split(/[^a-z0-9]+/)
    .filter((word) => word !== "");
}

/** Nome ou apelido exato primeiro; depois, todas as palavras do texto em qualquer ordem. */
export function matchCatalogItem(items: readonly MatchableItem[], text: string): ItemMatch {
  const key = normalizeName(text);
  const words = queryWords(text);
  if (words.length === 0) return { kind: "not_found" };

  const exact = items.filter(
    (item) =>
      normalizeName(item.name) === key || item.aliases.some((a) => normalizeName(a) === key),
  );
  const found = exact.length > 0 ? exact : items.filter((item) => hasAllWords(item, words));
  if (found.length === 0) return { kind: "not_found" };
  const [first] = found;
  if (found.length === 1 && first) return { kind: "ok", item: first };
  return { kind: "ambiguous", options: found };
}

function hasAllWords(item: MatchableItem, words: readonly string[]): boolean {
  return [item.name, ...item.aliases].some((label) => {
    const own = new Set(queryWords(label));
    return words.every((word) => own.has(word));
  });
}

/** Opções que a pessoa pode citar em cada dimensão. Sensível falha fechado. */
export function queryCatalogItems(
  catalog: CatalogSnapshot,
  dimension: QueryDimension,
  opts: { canSeePayroll: boolean; type: EntryKindFilter },
): MatchableItem[] {
  switch (dimension) {
    case "category": {
      const byId = new Map(catalog.categories.map((c) => [c.id, c]));
      const hidden = (id: string | null | undefined, seen: Set<string>): boolean => {
        if (opts.canSeePayroll || id == null || seen.has(id)) return false;
        const category = byId.get(id);
        if (!category) return false;
        if (category.isSensitive !== false) return true;
        return hidden(category.parentId, new Set(seen).add(id));
      };
      return catalog.categories
        .filter((c) => (opts.type === "revenue" ? c.kind === "revenue" : c.kind !== "revenue"))
        .filter((c) => !hidden(c.id, new Set()))
        .map((c) => ({ id: c.id, name: c.name, aliases: [] }));
    }
    case "supplier":
      return catalog.suppliers
        .filter((s) => (s.mergedIntoId ?? null) === null)
        .map((s) => ({ id: s.id, name: s.name, aliases: s.aliases }));
    case "payment_method":
      return catalog.paymentMethods.map((m) => ({ id: m.id, name: m.name, aliases: m.aliases }));
    case "sales_channel":
      return catalog.salesChannels.map((c) => ({ id: c.id, name: c.name, aliases: c.aliases }));
  }
}
