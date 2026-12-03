import type { Metrics, QueryMetrics } from "./score";

/**
 * Métricas que protegem a qualidade (RNF07.R4): se cair além da tolerância, a mudança de prompt,
 * modelo ou schema é bloqueada. Custo e latência são só informativos.
 */
export const GATED_METRICS = [
  "intentAccuracy",
  "entryExactRate",
  "valueAndTypeAccuracy",
  "askRecall",
  "outOfScopeRefusalRate",
] as const satisfies readonly (keyof Metrics)[];

/** Queda tolerada (em pontos de 0 a 1) por causa da variação natural do modelo. */
export const DEFAULT_TOLERANCE = 0.05;

export interface Regression {
  readonly metric: (typeof GATED_METRICS)[number];
  readonly baseline: number;
  readonly current: number;
}

export function compareToBaseline(
  current: Metrics,
  baseline: Metrics,
  tolerance: number = DEFAULT_TOLERANCE,
): { readonly ok: boolean; readonly regressions: readonly Regression[] } {
  const regressions: Regression[] = [];
  for (const metric of GATED_METRICS) {
    const before = baseline[metric];
    const now = current[metric];
    if (before === null || now === null) continue;
    if (now < before - tolerance - 1e-9)
      regressions.push({ metric, baseline: before, current: now });
  }
  return { ok: regressions.length === 0, regressions };
}

/** Meta do piloto (RNF07.R3): valor e tipo corretos em pelo menos 98%, lançamento exato em 90%. */
export const PILOT_TARGETS = { valueAndTypeAccuracy: 0.98, entryExactRate: 0.9 } as const;

export function pct(value: number | null): string {
  return value === null ? "n/a" : `${(value * 100).toFixed(1)}%`;
}

export function formatMetrics(metrics: Metrics): string {
  const usd = (micros: number) => `US$ ${(micros / 1_000_000).toFixed(5)}`;
  return [
    `casos: ${metrics.cases} | saída inválida: ${pct(metrics.invalidRate)}`,
    `intenção: ${pct(metrics.intentAccuracy)} | lançamento exato: ${pct(metrics.entryExactRate)} (meta do piloto ${pct(PILOT_TARGETS.entryExactRate)})`,
    `valor e tipo: ${pct(metrics.valueAndTypeAccuracy)} (meta ${pct(PILOT_TARGETS.valueAndTypeAccuracy)}) | tipo: ${pct(metrics.typeAccuracy)} | valor: ${pct(metrics.amountAccuracy)}`,
    `data: ${pct(metrics.dateAccuracy)} | quantidade: ${pct(metrics.quantityAccuracy)} | categoria: ${pct(metrics.categoryAccuracy)} | fornecedor: ${pct(metrics.supplierAccuracy)} | pagamento: ${pct(metrics.paymentAccuracy)} | canal: ${pct(metrics.channelAccuracy)}`,
    `pergunta de volta: precisão ${pct(metrics.askPrecision)}, revocação ${pct(metrics.askRecall)} | recusa de fora de escopo: ${pct(metrics.outOfScopeRefusalRate)}`,
    `custo médio por mensagem: ${usd(metrics.avgCostUsdMicros)} | latência p50 ${metrics.latencyP50Ms} ms, p95 ${metrics.latencyP95Ms} ms`,
  ].join("\n");
}

/** Métricas protegidas do interpretador de consultas (E12a): o placar de consulta, período e unidade. */
export const GATED_QUERY_METRICS = [
  "exactRate",
  "queryAccuracy",
  "periodAccuracy",
  "unitAccuracy",
  "itemAccuracy",
] as const satisfies readonly (keyof QueryMetrics)[];

export interface QueryRegression {
  readonly metric: (typeof GATED_QUERY_METRICS)[number];
  readonly baseline: number;
  readonly current: number;
}

export function compareToQueryBaseline(
  current: QueryMetrics,
  baseline: QueryMetrics,
  tolerance: number = DEFAULT_TOLERANCE,
): { readonly ok: boolean; readonly regressions: readonly QueryRegression[] } {
  const regressions: QueryRegression[] = [];
  for (const metric of GATED_QUERY_METRICS) {
    const before = baseline[metric];
    const now = current[metric];
    if (before === null || now === null) continue;
    if (now < before - tolerance - 1e-9)
      regressions.push({ metric, baseline: before, current: now });
  }
  return { ok: regressions.length === 0, regressions };
}

export function formatQueryMetrics(metrics: QueryMetrics): string {
  const usd = (micros: number) => `US$ ${(micros / 1_000_000).toFixed(5)}`;
  return [
    `consultas: ${metrics.cases} casos | saída inválida: ${pct(metrics.invalidRate)}`,
    `exato: ${pct(metrics.exactRate)} | consulta: ${pct(metrics.queryAccuracy)} | período: ${pct(metrics.periodAccuracy)} | unidade: ${pct(metrics.unitAccuracy)} | item e tipo: ${pct(metrics.itemAccuracy)}`,
    `custo médio por mensagem: ${usd(metrics.avgCostUsdMicros)} | latência p50 ${metrics.latencyP50Ms} ms, p95 ${metrics.latencyP95Ms} ms`,
  ].join("\n");
}

/**
 * Situação de uma suíte depois da rodada. Só `complete` pode virar baseline ou ser comparada com
 * ele: rodada parada pela trava de orçamento (ou com menos casos que o dataset sem `--only`) é
 * `truncated`, e nenhum caso medido sem filtro é `empty`; as duas fazem o comando falhar.
 * `skip`: o `--only` não pegou nenhum caso desta suíte, e o último resultado dela fica como está.
 */
export type SuiteVerdict =
  | { readonly kind: "complete" }
  | { readonly kind: "skip" }
  | { readonly kind: "empty" }
  | { readonly kind: "truncated"; readonly measured: number; readonly expected: number };

export function suiteVerdict(input: {
  /** Casos no dataset da suíte. */
  readonly datasetSize: number;
  /** Casos escolhidos para a rodada (todos, ou os do `--only`). */
  readonly selectedSize: number;
  /** Casos que chegaram a ser medidos. */
  readonly measured: number;
  /** Rodada com `--only`. */
  readonly filtered: boolean;
}): SuiteVerdict {
  if (input.filtered && input.selectedSize === 0) return { kind: "skip" };
  if (input.measured === 0) return { kind: "empty" };
  const expected = input.filtered ? input.selectedSize : input.datasetSize;
  if (input.measured < expected) return { kind: "truncated", measured: input.measured, expected };
  return { kind: "complete" };
}
