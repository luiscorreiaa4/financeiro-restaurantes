import { type CatalogCategory, type CatalogSnapshot, normalizeName } from "../entry/catalog";
import type { EntryKindFilter, QueryDimension } from "./whatsapp-query";

// [PROVISÓRIO – P08] Casamento do item citado nas consultas do WhatsApp (DD-46).

export interface MatchableItem {
  readonly id: string;
  readonly name: string;
  readonly aliases: readonly string[];
  /**
   * Nome mostrado nas listas: único entre as opções da dimensão. Igual ao nome quando não há
   * homônimo; com homônimo, leva a mãe, o tipo, um apelido próprio ou um número.
   */
  readonly label: string;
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

/**
 * Rótulo listado exato primeiro (a resposta à pergunta de volta); depois nome ou apelido exato;
 * por fim, todas as palavras do texto em qualquer ordem.
 */
export function matchCatalogItem(items: readonly MatchableItem[], text: string): ItemMatch {
  const key = normalizeName(text);
  const words = queryWords(text);
  if (words.length === 0) return { kind: "not_found" };

  const byLabel = items.filter((item) => normalizeName(item.label) === key);
  const exact =
    byLabel.length > 0
      ? byLabel
      : items.filter(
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
  return [item.name, item.label, ...item.aliases].some((label) => {
    const own = new Set(queryWords(label));
    return words.every((word) => own.has(word));
  });
}

/** Tipo da categoria no rótulo de homônimos. `[PROVISÓRIO – P08]` */
const KIND_WORDS: Record<CatalogCategory["kind"], string> = {
  revenue: "receita",
  expense: "despesa",
  investment: "investimento",
  deduction: "dedução",
};

interface Labelable {
  readonly id: string;
  readonly name: string;
}

/**
 * Rótulos únicos: quem não tem homônimo fica com o nome; cada homônimo ganha o complemento que
 * `qualify` der (contando com o grupo) ou, sem ele, um número. Se ainda sobrar rótulo repetido,
 * ele também ganha um número.
 */
function distinctLabels<T extends Labelable>(
  items: readonly T[],
  qualify: (item: T, group: readonly T[]) => string | null,
): Map<string, string> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = normalizeName(item.name);
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  const labels = new Map<string, string>();
  for (const group of groups.values()) {
    if (group.length === 1) {
      const [only] = group;
      if (only) labels.set(only.id, only.name);
      continue;
    }
    let ordinal = 0;
    for (const item of group) {
      let extra = qualify(item, group);
      if (extra === null) {
        ordinal += 1;
        extra = String(ordinal);
      }
      labels.set(item.id, `${item.name} (${extra})`);
    }
  }
  const byLabel = new Map<string, string[]>();
  for (const [id, label] of labels) {
    const key = normalizeName(label);
    byLabel.set(key, [...(byLabel.get(key) ?? []), id]);
  }
  for (const ids of byLabel.values()) {
    if (ids.length < 2) continue;
    for (const [index, id] of ids.entries()) labels.set(id, `${labels.get(id)} (${index + 1})`);
  }
  return labels;
}

/** Apelido que só este homônimo tem (e que não é o próprio nome). */
function ownAlias(
  item: { name: string; aliases: readonly string[]; id: string },
  group: readonly { id: string; aliases: readonly string[] }[],
): string | null {
  const others = new Set(
    group.filter((o) => o.id !== item.id).flatMap((o) => o.aliases.map(normalizeName)),
  );
  return (
    item.aliases.find(
      (alias) =>
        normalizeName(alias) !== normalizeName(item.name) && !others.has(normalizeName(alias)),
    ) ?? null
  );
}

function withAliasLabels<T extends { id: string; name: string; aliases: readonly string[] }>(
  items: readonly T[],
): MatchableItem[] {
  const labels = distinctLabels(items, ownAlias);
  return items.map((i) => ({
    id: i.id,
    name: i.name,
    aliases: i.aliases,
    label: labels.get(i.id) ?? i.name,
  }));
}

/**
 * Opções que a pessoa pode citar em cada dimensão, com rótulos únicos. Sensível falha fechado.
 * `type` filtra as categorias (nulo = todas as que a pessoa vê); nas outras dimensões não conta.
 */
export function queryCatalogItems(
  catalog: CatalogSnapshot,
  dimension: QueryDimension,
  opts: { canSeePayroll: boolean; type: EntryKindFilter | null },
): MatchableItem[] {
  switch (dimension) {
    case "category": {
      const byId = new Map(catalog.categories.map((c) => [c.id, c]));
      const hidden = (id: string | null | undefined, seen: Set<string>): boolean => {
        if (opts.canSeePayroll || id == null || seen.has(id)) return false;
        const category = byId.get(id);
        // Mãe fora do retrato: na dúvida, escondida.
        if (!category) return true;
        if (category.isSensitive !== false) return true;
        return hidden(category.parentId, new Set(seen).add(id));
      };
      // Os rótulos contam só com o que a pessoa vê, de todos os tipos: não mudam com o filtro e
      // não revelam uma categoria escondida.
      const visible = catalog.categories.filter((c) => !hidden(c.id, new Set()));
      const labels = distinctLabels(visible, (category, group) => {
        const parent = category.parentId ? byId.get(category.parentId) : undefined;
        const kindsDiffer = new Set(group.map((c) => c.kind)).size > 1;
        const parts = [
          ...(parent ? [parent.name] : []),
          ...(kindsDiffer || !parent ? [KIND_WORDS[category.kind]] : []),
        ];
        return parts.join(", ");
      });
      return visible
        .filter((c) =>
          opts.type === null
            ? true
            : opts.type === "revenue"
              ? c.kind === "revenue"
              : c.kind !== "revenue",
        )
        .map((c) => ({ id: c.id, name: c.name, aliases: [], label: labels.get(c.id) ?? c.name }));
    }
    case "supplier":
      return withAliasLabels(catalog.suppliers.filter((s) => (s.mergedIntoId ?? null) === null));
    case "payment_method":
      return withAliasLabels(catalog.paymentMethods);
    case "sales_channel":
      return withAliasLabels(catalog.salesChannels);
  }
}
