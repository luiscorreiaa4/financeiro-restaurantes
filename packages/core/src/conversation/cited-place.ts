import { normalizeName } from "../entry/catalog";
import type { CatalogStatus } from "../registry/catalog-types";

/** O que o casamento precisa saber de um vínculo (subconjunto de `SenderMembership`). */
export interface CitedPlaceCandidate {
  readonly tenantId: string;
  readonly tenantName: string;
  readonly allUnits: boolean;
  readonly unitIds: readonly string[];
  readonly tenantUnits: readonly {
    readonly id: string;
    readonly name: string;
    readonly aliases: readonly string[];
    readonly status: CatalogStatus;
  }[];
}

export interface CitedPlace<T extends CitedPlaceCandidate> {
  readonly membership: T;
  /** Unidade citada, quando o texto aponta para uma só unidade da empresa. */
  readonly unitId: string | null;
}

/** Palavras separadas por um espaço, sem acento, caixa nem pontuação. */
const words = (value: string): string =>
  normalizeName(value)
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

interface Hit<T> {
  readonly membership: T;
  readonly unitIds: string[];
  /** Termos (já normalizados) que apareceram no texto. */
  readonly terms: string[];
}

/**
 * Palavras genéricas do ramo (e ligações como "do" e "de"). Um nome de empresa formado só por elas
 * ("Bar", "Sabor") aparece em qualquer lançamento ("cerveja pro bar") e não troca a empresa
 * sozinho (DE-26). Já normalizadas (sem acento, minúsculas). Vale só para o nome da empresa:
 * nome e apelido de unidade são escolha do dono.
 */
export const COMMON_COMPANY_WORDS: ReadonlySet<string> = new Set([
  "bar",
  "sabor",
  "sabores",
  "restaurante",
  "lanchonete",
  "cozinha",
  "bistro",
  "cantina",
  "pizzaria",
  "padaria",
  "boteco",
  "churrascaria",
  "cafe",
  "casa",
  "espaco",
  "delicia",
  "delicias",
  "do",
  "da",
  "de",
  "dos",
  "das",
  "e",
]);

const isOnlyCommonWords = (normalizedName: string): boolean =>
  normalizedName.split(" ").every((word) => COMMON_COMPANY_WORDS.has(word));

/** O termo `inner` aparece inteiro dentro de `outer` (ex.: "restaurante demo" em "restaurante demo 2"). */
const isInside = (inner: string, outer: string): boolean =>
  inner !== outer && ` ${outer} `.includes(` ${inner} `);

/**
 * Empresa ou unidade citada no texto (RF11.R5, DE-25), sem IA. Procura o nome da empresa e o
 * nome ou apelido das unidades **ativas e de acesso** de cada empresa, como palavra inteira.
 * Só devolve algo quando o texto aponta para exatamente uma empresa; se aponta para mais de
 * uma, ou para nenhuma, devolve `null` e vale a empresa padrão. Um nome que só aparece por
 * estar dentro do nome mais longo de outra empresa ("Demo" em "Demo 2") não conta.
 * `current` é o candidato que já valeria sem a citação, usado só para escolher o vínculo de
 * cada empresa.
 */
export function matchCitedPlace<T extends CitedPlaceCandidate>(
  text: string,
  candidates: readonly T[],
  current: T,
): CitedPlace<T> | null {
  const standing = standingHits(text, candidates, current);
  const [hit] = standing;
  if (standing.length !== 1 || hit === undefined) return null;
  return {
    membership: hit.membership,
    unitId: hit.unitIds.length === 1 ? (hit.unitIds[0] ?? null) : null,
  };
}

export type PlaceCitation<T extends CitedPlaceCandidate> =
  | { readonly kind: "none" }
  | { readonly kind: "ambiguous" }
  | ({ readonly kind: "cited" } & CitedPlace<T>);

/**
 * Citação sobre tudo o que a pessoa acessava, ativo ou não (RF11.R5, RF04.CA03). Separa a ausência
 * da ambiguidade: no caso ambíguo, quem chama não pode escolher uma empresa por outro critério. O
 * nome de uma só das empresas no texto desfaz o empate. A unidade devolvida pode estar inativa.
 */
export function resolveCitedPlace<T extends CitedPlaceCandidate>(
  text: string,
  candidates: readonly T[],
  current: T,
): PlaceCitation<T> {
  const originals = new Map<CitedPlaceCandidate, T>();
  const open = (membership: T): CitedPlaceCandidate => {
    const copy = opened(membership);
    originals.set(copy, membership);
    return copy;
  };
  const standing = standingHits(text, candidates.map(open), open(current));
  if (standing.length === 0) return { kind: "none" };
  const hit = standing.length === 1 ? standing[0] : namedCompany(text, standing);
  const membership = hit && originals.get(hit.membership);
  if (!membership) return { kind: "ambiguous" };
  const unitId =
    matchCitedInactiveUnit(text, [membership], membership)?.unitId ??
    matchCitedPlace(text, [membership], membership)?.unitId ??
    null;
  return { kind: "cited", membership, unitId };
}

/**
 * A única empresa cujo nome, e não só o apelido de uma unidade, está escrito no texto. Nome só com
 * palavras comuns não desfaz o empate, pela mesma regra que o impede de escolher a empresa (DE-26).
 */
function namedCompany<T extends CitedPlaceCandidate>(
  text: string,
  standing: readonly Hit<T>[],
): Hit<T> | undefined {
  const padded = ` ${words(text)} `;
  const name = (hit: Hit<T>) => words(hit.membership.tenantName);
  const written = standing.filter(
    (hit) => !isOnlyCommonWords(name(hit)) && padded.includes(` ${name(hit)} `),
  );
  const named = written.filter(
    (hit) =>
      !written.some((other) => isInside(name(hit), name(other))) &&
      // Se o mesmo termo também é apelido de unidade de outra empresa, continua ambíguo.
      !standing.some(
        (other) =>
          other !== hit &&
          other.membership.tenantUnits.some(
            (unit) =>
              other.unitIds.includes(unit.id) &&
              [unit.name, ...unit.aliases].some((term) => words(term) === name(hit)),
          ),
      ),
  );
  return named.length === 1 ? named[0] : undefined;
}

const opened = <T extends CitedPlaceCandidate>(membership: T): T => ({
  ...membership,
  tenantUnits: membership.tenantUnits.map((unit) => ({ ...unit, status: "active" as const })),
});

/** Empresas para as quais o texto aponta, já sem as que só aparecem dentro do nome de outra. */
function standingHits<T extends CitedPlaceCandidate>(
  text: string,
  candidates: readonly T[],
  current: T,
): Hit<T>[] {
  const padded = ` ${words(text)} `;
  const found = (term: string): string | null => {
    const normalized = words(term);
    return normalized !== "" && padded.includes(` ${normalized} `) ? normalized : null;
  };

  const byTenant = new Map<string, T>();
  for (const candidate of [current, ...candidates]) {
    if (!byTenant.has(candidate.tenantId)) byTenant.set(candidate.tenantId, candidate);
  }

  const hits: Hit<T>[] = [];
  for (const membership of byTenant.values()) {
    const terms: string[] = [];
    const unitIds: string[] = [];
    for (const unit of membership.tenantUnits) {
      if (unit.status !== "active") continue;
      if (!membership.allUnits && !membership.unitIds.includes(unit.id)) continue;
      const matched = [unit.name, ...unit.aliases].map(found).filter((t) => t !== null);
      if (matched.length === 0) continue;
      unitIds.push(unit.id);
      terms.push(...matched);
    }
    const tenantTerm = isOnlyCommonWords(words(membership.tenantName))
      ? null
      : found(membership.tenantName);
    if (tenantTerm !== null) terms.push(tenantTerm);
    if (terms.length > 0) hits.push({ membership, unitIds, terms });
  }

  return hits.filter(
    (hit) =>
      !hits.some(
        (other) =>
          other !== hit &&
          hit.terms.every((term) => other.terms.some((longer) => isInside(term, longer))),
      ),
  );
}

/**
 * Citação de uma unidade que estava inativa na chegada (RF04.CA03). Os candidatos trazem todas as
 * unidades daquele momento, com o status de então. A empresa segue a mesma regra de
 * `matchCitedPlace`; dentro dela, um termo contido no de outra unidade não conta ("Matriz" em
 * "Matriz Antiga") e só vale a citação de uma única unidade, que precisa ser inativa.
 */
export function matchCitedInactiveUnit<T extends CitedPlaceCandidate>(
  text: string,
  candidates: readonly T[],
  current: T,
): { readonly membership: T; readonly unitId: string } | null {
  const originals = new Map<CitedPlaceCandidate, T>();
  const open = (membership: T): CitedPlaceCandidate => {
    const copy = opened(membership);
    originals.set(copy, membership);
    return copy;
  };
  const cited = matchCitedPlace(text, candidates.map(open), open(current));
  const membership = cited ? originals.get(cited.membership) : undefined;
  if (!membership) return null;

  const padded = ` ${words(text)} `;
  const hits = membership.tenantUnits
    .filter((unit) => membership.allUnits || membership.unitIds.includes(unit.id))
    .map((unit) => ({
      unit,
      terms: [unit.name, ...unit.aliases]
        .map(words)
        .filter((term) => term !== "" && padded.includes(` ${term} `)),
    }))
    .filter((hit) => hit.terms.length > 0);
  const standing = hits.filter(
    (hit) =>
      !hits.some(
        (other) =>
          other !== hit &&
          hit.terms.every((term) => other.terms.some((longer) => isInside(term, longer))),
      ),
  );
  const [hit] = standing;
  if (standing.length !== 1 || hit === undefined || hit.unit.status === "active") return null;
  return { membership, unitId: hit.unit.id };
}
