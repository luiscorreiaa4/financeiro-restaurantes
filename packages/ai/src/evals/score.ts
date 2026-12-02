import { isDeepStrictEqual } from "node:util";
import {
  type ExtractedEntry,
  type ExtractionResult,
  interpretExtraction,
  normalizeName,
  type ReadyEntry,
  type WhatsappQuery,
} from "@app/core";
import { EVAL_TODAY, type EvalCase, type ExpectedEntry } from "./dataset";
import type { QueryEvalCase } from "./query-dataset";

/** O que o sistema "vê" depois das regras do RF12 (valor, data e perguntas são do sistema). */
export interface Observed {
  readonly intent: "register" | "out_of_scope" | "unclear" | "query";
  readonly ready: readonly ReadyEntry[];
  /** O sistema perguntaria algo ao usuário. */
  readonly asks: boolean;
  /** Unidade que a IA disse que a mensagem cita (`unit_hint`); nula se não citou. */
  readonly unitHint: string | null;
  /** Mensagem mista: lançou e também perguntou (E12a). */
  readonly alsoAskedQuery: boolean;
}

export function observe(result: ExtractionResult, today: string = EVAL_TODAY): Observed {
  const interpretation = interpretExtraction(result, today);
  switch (interpretation.kind) {
    case "query":
      return {
        intent: "query",
        ready: [],
        asks: false,
        unitHint: result.unit_hint,
        alsoAskedQuery: false,
      };
    case "out_of_scope":
      return {
        intent: "out_of_scope",
        ready: [],
        asks: false,
        unitHint: result.unit_hint,
        alsoAskedQuery: false,
      };
    case "unclear":
      return {
        intent: "unclear",
        ready: [],
        asks: true,
        unitHint: result.unit_hint,
        alsoAskedQuery: false,
      };
    case "register":
      return {
        intent: "register",
        ready: interpretation.ready,
        asks: interpretation.pending.length > 0,
        unitHint: result.unit_hint,
        alsoAskedQuery: interpretation.alsoAskedQuery,
      };
  }
}

export interface EntryScore {
  readonly typeOk: boolean;
  readonly amountOk: boolean;
  readonly dateOk: boolean;
  readonly quantityOk: boolean | null;
  readonly categoryOk: boolean | null;
  readonly supplierOk: boolean | null;
  readonly paymentOk: boolean | null;
  readonly channelOk: boolean | null;
  readonly paidOnOk: boolean | null;
  readonly ordersOk: boolean | null;
  /** Acerto exato: todos os campos pontuados do lançamento certos. */
  readonly exact: boolean;
}

export interface CaseScore {
  readonly id: string;
  readonly category: EvalCase["category"];
  /** A extração falhou (saída inválida ou recusa): nada foi gravado. */
  readonly failed: boolean;
  readonly intentOk: boolean;
  readonly askOk: boolean;
  readonly expectedAsks: boolean;
  readonly observedAsks: boolean;
  readonly countOk: boolean;
  /** A unidade citada saiu como esperado (e nenhuma foi inventada quando não havia). */
  readonly unitOk: boolean | null;
  /** A pergunta junto do lançamento foi detectada como esperado; nulo quando o caso não a traz (E12a). */
  readonly alsoAskedQueryOk: boolean | null;
  readonly entries: readonly EntryScore[];
  readonly costUsdMicros: number;
  readonly latencyMs: number;
}

const same = (a: string | null, b: string) => a !== null && normalizeName(a) === normalizeName(b);

function scoreEntry(expected: ExpectedEntry, observed: ReadyEntry | undefined): EntryScore {
  const hint = (field: keyof ExtractedEntry, wanted: string | undefined): boolean | null =>
    wanted === undefined
      ? null
      : observed !== undefined && same(observed.extracted[field] as string | null, wanted);
  const typeOk = observed?.extracted.type === expected.type;
  const amountOk = observed?.amountCents === expected.amount_cents;
  const dateOk = observed?.occurredOn === (expected.occurred_on ?? EVAL_TODAY);
  const quantityOk =
    expected.quantity === undefined ? null : observed?.extracted.quantity === expected.quantity;
  const categoryOk = hint("category_hint", expected.category);
  const supplierOk = hint("supplier_hint", expected.supplier);
  const paymentOk = hint("payment_method_hint", expected.payment);
  const channelOk = hint("sales_channel_hint", expected.channel);
  const paidOnOk = expected.paid_on === undefined ? null : observed?.paidOn === expected.paid_on;
  const ordersOk = expected.orders === undefined ? null : observed?.orders === expected.orders;
  const checks = [
    typeOk,
    amountOk,
    dateOk,
    quantityOk,
    categoryOk,
    supplierOk,
    paymentOk,
    channelOk,
    paidOnOk,
    ordersOk,
  ];
  return {
    typeOk,
    amountOk,
    dateOk,
    quantityOk,
    categoryOk,
    supplierOk,
    paymentOk,
    channelOk,
    paidOnOk,
    ordersOk,
    exact: checks.every((check) => check !== false),
  };
}

/** `observed` nulo = a extração falhou. */
export function scoreCase(
  evalCase: EvalCase,
  observed: Observed | null,
  meta: { costUsdMicros: number; latencyMs: number },
): CaseScore {
  const { expected } = evalCase;
  const ready = observed?.ready ?? [];
  return {
    id: evalCase.id,
    category: evalCase.category,
    failed: observed === null,
    intentOk: observed?.intent === expected.intent,
    askOk: observed !== null && observed.asks === expected.asks,
    expectedAsks: expected.asks,
    observedAsks: observed?.asks ?? false,
    countOk: ready.length === expected.ready.length,
    unitOk:
      observed === null
        ? null
        : expected.unit === undefined
          ? observed.unitHint === null
          : same(observed.unitHint, expected.unit),
    alsoAskedQueryOk:
      observed === null || expected.also_asked_query === undefined
        ? null
        : observed.alsoAskedQuery === expected.also_asked_query,
    entries: expected.ready.map((entry, index) => scoreEntry(entry, ready[index])),
    costUsdMicros: meta.costUsdMicros,
    latencyMs: meta.latencyMs,
  };
}

/** Métricas de 0 a 1; nulo quando não há amostra para calcular. */
export interface Metrics {
  readonly cases: number;
  readonly invalidRate: number;
  readonly intentAccuracy: number | null;
  readonly entryExactRate: number | null;
  readonly typeAccuracy: number | null;
  readonly amountAccuracy: number | null;
  /** Meta do piloto (RNF07.R3): valor e tipo corretos. */
  readonly valueAndTypeAccuracy: number | null;
  readonly dateAccuracy: number | null;
  readonly quantityAccuracy: number | null;
  readonly categoryAccuracy: number | null;
  readonly supplierAccuracy: number | null;
  readonly paymentAccuracy: number | null;
  readonly channelAccuracy: number | null;
  /** Informativa (não bloqueia): unidade citada devolvida em unit_hint (DE-25). */
  readonly unitAccuracy: number | null;
  /** Informativa: mensagem mista detectada (E12a). */
  readonly alsoAskedQueryAccuracy: number | null;
  readonly askPrecision: number | null;
  readonly askRecall: number | null;
  readonly outOfScopeRefusalRate: number | null;
  readonly avgCostUsdMicros: number;
  readonly latencyP50Ms: number;
  readonly latencyP95Ms: number;
}

const rate = (values: readonly (boolean | null)[]): number | null => {
  const sample = values.filter((value): value is boolean => value !== null);
  return sample.length === 0 ? null : sample.filter(Boolean).length / sample.length;
};

/** Percentil por posição mais próxima (sem interpolar). */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index] ?? 0;
}

export function aggregate(
  scores: readonly CaseScore[],
  expectedByCase: ReadonlyMap<string, EvalCase["expected"]>,
): Metrics {
  const entries = scores.flatMap((score) => score.entries);
  const askedWhenShould = scores.filter((score) => score.expectedAsks);
  const asked = scores.filter((score) => score.observedAsks);
  const outOfScope = scores.filter(
    (score) => expectedByCase.get(score.id)?.intent === "out_of_scope",
  );
  return {
    cases: scores.length,
    invalidRate:
      scores.length === 0 ? 0 : scores.filter((score) => score.failed).length / scores.length,
    intentAccuracy: rate(scores.map((score) => score.intentOk)),
    entryExactRate: rate(entries.map((entry) => entry.exact)),
    typeAccuracy: rate(entries.map((entry) => entry.typeOk)),
    amountAccuracy: rate(entries.map((entry) => entry.amountOk)),
    valueAndTypeAccuracy: rate(entries.map((entry) => entry.typeOk && entry.amountOk)),
    dateAccuracy: rate(entries.map((entry) => entry.dateOk)),
    quantityAccuracy: rate(entries.map((entry) => entry.quantityOk)),
    categoryAccuracy: rate(entries.map((entry) => entry.categoryOk)),
    supplierAccuracy: rate(entries.map((entry) => entry.supplierOk)),
    paymentAccuracy: rate(entries.map((entry) => entry.paymentOk)),
    channelAccuracy: rate(entries.map((entry) => entry.channelOk)),
    unitAccuracy: rate(scores.map((score) => score.unitOk)),
    alsoAskedQueryAccuracy: rate(scores.map((score) => score.alsoAskedQueryOk)),
    // Precisão: das vezes que perguntou, quantas deviam. Revocação: das que deviam, quantas perguntou.
    askPrecision: rate(asked.map((score) => score.expectedAsks)),
    askRecall: rate(askedWhenShould.map((score) => score.observedAsks)),
    outOfScopeRefusalRate: rate(outOfScope.map((score) => score.intentOk)),
    avgCostUsdMicros:
      scores.length === 0
        ? 0
        : Math.round(scores.reduce((sum, score) => sum + score.costUsdMicros, 0) / scores.length),
    latencyP50Ms: percentile(
      scores.map((score) => score.latencyMs),
      50,
    ),
    latencyP95Ms: percentile(
      scores.map((score) => score.latencyMs),
      95,
    ),
  };
}

/** O que o interpretador de consultas devolveu; `null` = a chamada falhou (saída inválida ou recusa). */
export type QueryObserved =
  | { readonly kind: "query"; readonly query: WhatsappQuery }
  | { readonly kind: "ask"; readonly question: string };

export interface QueryCaseScore {
  readonly id: string;
  readonly failed: boolean;
  readonly queryOk: boolean;
  readonly periodOk: boolean;
  readonly unitOk: boolean;
  /** `item` (normalizado) e `type` certos; nulo quando o caso esperado não tem nenhum dos dois (E12b). */
  readonly itemOk: boolean | null;
  /** Consulta, período, unidade e (quando o caso os traz) item e tipo todos certos. */
  readonly exact: boolean;
  readonly costUsdMicros: number;
  readonly latencyMs: number;
}

/** `item` e `type` de uma consulta, quando o tipo os tem. */
const itemAndType = (query: WhatsappQuery) => ({
  item: "item" in query ? query.item : undefined,
  type: "type" in query ? query.type : undefined,
});

/** Período sem campos extras (ex.: `year: undefined`) e unidade nomeada sem acento nem caixa. */
const canonicalPeriod = (period: WhatsappQuery["period"]) => JSON.parse(JSON.stringify(period));
const canonicalUnit = (unit: WhatsappQuery["unit"]) =>
  unit.kind === "named" ? { kind: "named", name: normalizeName(unit.name) } : unit;

export function scoreQueryCase(
  queryCase: QueryEvalCase,
  observed: QueryObserved | null,
  meta: { costUsdMicros: number; latencyMs: number },
): QueryCaseScore {
  const got = observed?.kind === "query" ? observed.query : null;
  const queryOk = got?.query === queryCase.expected.query;
  const periodOk =
    got !== null &&
    isDeepStrictEqual(canonicalPeriod(got.period), canonicalPeriod(queryCase.expected.period));
  const unitOk =
    got !== null &&
    isDeepStrictEqual(canonicalUnit(got.unit), canonicalUnit(queryCase.expected.unit));
  const wanted = itemAndType(queryCase.expected);
  const itemOk =
    wanted.item === undefined && wanted.type === undefined
      ? null
      : got !== null &&
        (() => {
          const seen = itemAndType(got);
          const sameItem =
            wanted.item === null || wanted.item === undefined
              ? (seen.item ?? null) === null
              : typeof seen.item === "string" &&
                normalizeName(seen.item) === normalizeName(wanted.item);
          return sameItem && (seen.type ?? null) === (wanted.type ?? null);
        })();
  return {
    id: queryCase.id,
    failed: observed === null,
    queryOk,
    periodOk,
    unitOk,
    itemOk,
    exact: queryOk && periodOk && unitOk && itemOk !== false,
    costUsdMicros: meta.costUsdMicros,
    latencyMs: meta.latencyMs,
  };
}

export interface QueryMetrics {
  readonly cases: number;
  readonly invalidRate: number;
  readonly exactRate: number | null;
  readonly queryAccuracy: number | null;
  readonly periodAccuracy: number | null;
  readonly unitAccuracy: number | null;
  /** Item e tipo certos, só nos casos que os trazem; nula sem casos. Protegida e conta no `exact` (E12b). */
  readonly itemAccuracy: number | null;
  readonly avgCostUsdMicros: number;
  readonly latencyP50Ms: number;
  readonly latencyP95Ms: number;
}

export function aggregateQuery(scores: readonly QueryCaseScore[]): QueryMetrics {
  const latencies = scores.map((score) => score.latencyMs);
  return {
    cases: scores.length,
    invalidRate:
      scores.length === 0 ? 0 : scores.filter((score) => score.failed).length / scores.length,
    exactRate: rate(scores.map((score) => score.exact)),
    queryAccuracy: rate(scores.map((score) => score.queryOk)),
    periodAccuracy: rate(scores.map((score) => score.periodOk)),
    unitAccuracy: rate(scores.map((score) => score.unitOk)),
    itemAccuracy: rate(scores.map((score) => score.itemOk)),
    avgCostUsdMicros:
      scores.length === 0
        ? 0
        : Math.round(scores.reduce((sum, score) => sum + score.costUsdMicros, 0) / scores.length),
    latencyP50Ms: percentile(latencies, 50),
    latencyP95Ms: percentile(latencies, 95),
  };
}
