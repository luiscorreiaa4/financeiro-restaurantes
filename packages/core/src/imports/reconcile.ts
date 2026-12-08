import { type BusinessDate, isBusinessDate } from "../entry/business-date";
import { daysBefore } from "../entry/interpret";

/** Quantos dias antes da linha do extrato o lançamento ainda pode casar. [PROVISÓRIO – P19] */
export const RECONCILE_WINDOW_DAYS = 3;
/** Maior diferença de valor que ainda é "próximo". [PROVISÓRIO – P19] */
export const RECONCILE_NEAR_MAX_CENTS = 500;
/** Teto de lançamentos considerados por linha: os melhores por diferença, dias e id. */
export const RECONCILE_MAX_CANDIDATES = 20;

export interface ReconcileLine {
  position: number;
  occurredOn: BusinessDate;
  amountCents: number;
  direction: "revenue" | "expense";
}

export interface ReconcileCandidate {
  entryId: string;
  settledOn: BusinessDate;
  comparableCents: number;
  direction: "revenue" | "expense";
}

export type ReconcileResult = { position: number } & (
  | { kind: "exact"; entryId: string }
  | { kind: "near"; entryId: string; differenceCents: number }
  | { kind: "ambiguous"; candidateIds: readonly string[] }
  | { kind: "none" }
);

interface Pair {
  line: ReconcileLine;
  entryId: string;
  differenceCents: number;
  days: number;
}

interface Indexed {
  entryId: string;
  cents: number;
}

/** Lançamentos por direção e dia, cada grupo em ordem de (valor, id). */
type CandidateIndex = ReadonlyMap<string, readonly Indexed[]>;

const bucketKey = (direction: string, day: number) => `${direction}|${day}`;
const cellKey = (direction: string, day: number, cents: number) => `${direction}|${day}|${cents}`;
const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Número do dia, ou `NaN` para data inválida (que não casa com nada). */
function dayNumber(date: BusinessDate): number {
  return isBusinessDate(date) ? daysBefore("1970-01-01", date) : Number.NaN;
}

function indexCandidates(candidates: readonly ReconcileCandidate[]): CandidateIndex {
  const sorted = [...candidates].sort(
    (a, b) =>
      a.comparableCents - b.comparableCents ||
      compareText(a.entryId, b.entryId) ||
      compareText(a.settledOn, b.settledOn),
  );
  const index = new Map<string, Indexed[]>();
  const days = new Map<BusinessDate, number>();
  const seen = new Set<string>();
  for (const { entryId, settledOn, comparableCents, direction } of sorted) {
    if (seen.has(entryId)) continue;
    const day = days.get(settledOn) ?? dayNumber(settledOn);
    days.set(settledOn, day);
    if (Number.isNaN(day)) continue;
    seen.add(entryId);
    const key = bucketKey(direction, day);
    const bucket = index.get(key);
    if (bucket) bucket.push({ entryId, cents: comparableCents });
    else index.set(key, [{ entryId, cents: comparableCents }]);
  }
  return index;
}

/** Posição do primeiro lançamento do grupo com valor maior ou igual a `cents`. */
function lowerBound(bucket: readonly Indexed[], cents: number): number {
  let low = 0;
  let high = bucket.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if ((bucket[middle] as Indexed).cents < cents) low = middle + 1;
    else high = middle;
  }
  return low;
}

interface Search {
  line: ReconcileLine;
  lineDay: number;
  minDifference: number;
  maxDifference: number;
  takenIds: ReadonlySet<string>;
  /** Direção, dia e valor reservados por uma ambígua exata. */
  reservedCells: ReadonlySet<string>;
}

/**
 * Os melhores lançamentos livres de uma linha. Em cada dia da janela anda do valor da linha para
 * cima e para baixo e para no teto, sem materializar a faixa inteira.
 */
function bestPairs(index: CandidateIndex, search: Search): Pair[] {
  const { line, lineDay, minDifference, maxDifference, takenIds, reservedCells } = search;
  const found: Pair[] = [];

  for (let days = 0; days <= RECONCILE_WINDOW_DAYS; days++) {
    const day = lineDay - days;
    const bucket = index.get(bucketKey(line.direction, day));
    if (!bucket) continue;

    /** Junta os livres de um trecho de mesmo valor; devolve quantos ainda cabem. */
    const take = (start: number, end: number, room: number): number => {
      const { cents } = bucket[start] as Indexed;
      if (reservedCells.has(cellKey(line.direction, day, cents))) return room;
      const differenceCents = Math.abs(line.amountCents - cents);
      for (let i = start; i < end && room > 0; i++) {
        const { entryId } = bucket[i] as Indexed;
        if (takenIds.has(entryId)) continue;
        found.push({ line, entryId, differenceCents, days });
        room--;
      }
      return room;
    };

    // Do valor da linha para cima.
    let room = RECONCILE_MAX_CANDIDATES;
    let start = lowerBound(bucket, line.amountCents + minDifference);
    while (room > 0 && start < bucket.length) {
      const { cents } = bucket[start] as Indexed;
      if (cents > line.amountCents + maxDifference) break;
      const end = lowerBound(bucket, cents + 1);
      room = take(start, end, room);
      start = end;
    }

    // Abaixo do valor da linha: um valor por vez, cada um em ordem de id.
    room = RECONCILE_MAX_CANDIDATES;
    let end = lowerBound(bucket, line.amountCents - Math.max(minDifference, 1) + 1);
    while (room > 0 && end > 0) {
      const { cents } = bucket[end - 1] as Indexed;
      if (cents < line.amountCents - maxDifference) break;
      const from = lowerBound(bucket, cents);
      room = take(from, end, room);
      end = from;
    }
  }

  return found
    .sort(
      (a, b) =>
        a.differenceCents - b.differenceCents ||
        a.days - b.days ||
        compareText(a.entryId, b.entryId),
    )
    .slice(0, RECONCILE_MAX_CANDIDATES);
}

/**
 * Uma fase, decidida sobre o que cada linha tem no início dela: quem tem um só disputa esse numa
 * passada (menor diferença, dias, posição); quem tem dois ou mais é ambíguo e fica com os que
 * sobrarem livres.
 */
function matchPhase(options: ReadonlyMap<ReconcileLine, readonly Pair[]>): {
  matched: Pair[];
  ambiguous: Map<ReconcileLine, string[]>;
} {
  const singles: Pair[] = [];
  const several: [ReconcileLine, readonly Pair[]][] = [];
  for (const [line, pairs] of options) {
    const [first, second] = pairs;
    if (second) several.push([line, pairs]);
    else if (first) singles.push(first);
  }
  singles.sort(
    (a, b) =>
      a.differenceCents - b.differenceCents || a.days - b.days || a.line.position - b.line.position,
  );

  const taken = new Set<string>();
  const matched: Pair[] = [];
  for (const pair of singles) {
    if (taken.has(pair.entryId)) continue;
    taken.add(pair.entryId);
    matched.push(pair);
  }

  const ambiguous = new Map<ReconcileLine, string[]>();
  for (const [line, pairs] of several) {
    const free = pairs.filter((pair) => !taken.has(pair.entryId));
    if (free.length > 0) ambiguous.set(line, free.map((pair) => pair.entryId).sort());
  }
  return { matched, ambiguous };
}

/**
 * Conciliação das linhas do extrato com os lançamentos (RF35.Obs5, DD-50): o exato antes do
 * próximo, e nunca escolhe sozinho entre dois. Um resultado por linha, na ordem recebida.
 */
export function reconcile(
  lines: readonly ReconcileLine[],
  candidates: readonly ReconcileCandidate[],
): readonly ReconcileResult[] {
  const index = indexCandidates(candidates);
  const lineDays = new Map(lines.map((line) => [line, dayNumber(line.occurredOn)]));
  const results = new Map<ReconcileLine, ReconcileResult>();
  const takenIds = new Set<string>();
  const reservedCells = new Set<string>();

  const search = (minDifference: number, maxDifference: number) =>
    new Map(
      [...lineDays]
        .filter(([line]) => !results.has(line))
        .map(([line, lineDay]) => [
          line,
          bestPairs(index, {
            line,
            lineDay,
            minDifference,
            maxDifference,
            takenIds,
            reservedCells,
          }),
        ]),
    );

  const exact = matchPhase(search(0, 0));
  for (const { line, entryId } of exact.matched) {
    results.set(line, { position: line.position, kind: "exact", entryId });
    takenIds.add(entryId);
  }
  for (const [line, candidateIds] of exact.ambiguous) {
    results.set(line, { position: line.position, kind: "ambiguous", candidateIds });
    // Reserva todos os exatos da linha, inclusive os que passaram do teto.
    const lineDay = lineDays.get(line) as number;
    for (let days = 0; days <= RECONCILE_WINDOW_DAYS; days++) {
      reservedCells.add(cellKey(line.direction, lineDay - days, line.amountCents));
    }
  }

  const near = matchPhase(search(1, RECONCILE_NEAR_MAX_CENTS));
  for (const { line, entryId, differenceCents } of near.matched) {
    results.set(line, { position: line.position, kind: "near", entryId, differenceCents });
  }
  for (const [line, candidateIds] of near.ambiguous) {
    results.set(line, { position: line.position, kind: "ambiguous", candidateIds });
  }

  return lines.map((line) => results.get(line) ?? { position: line.position, kind: "none" });
}
