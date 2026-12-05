import type { ExtractedEntry, ExtractionResult, WhatsappQuery } from "@app/core";
import { describe, expect, it } from "vitest";
import { EVAL_CONTEXT } from "./context";
import { CASE_CATEGORIES, type EvalCase, loadDataset, parseDataset } from "./dataset";
import { loadItemDataset, parseItemDataset } from "./item-dataset";
import { loadQueryDataset, parseQueryDataset } from "./query-dataset";
import {
  compareToBaseline,
  compareToQueryBaseline,
  formatQueryMetrics,
  GATED_METRICS,
  suiteVerdict,
} from "./report";
import {
  aggregate,
  aggregateQuery,
  type Metrics,
  observe,
  percentile,
  scoreCase,
  scoreQueryCase,
} from "./score";

const entry = (overrides: Partial<ExtractedEntry> = {}): ExtractedEntry => ({
  type: "expense",
  description: "Camarão",
  occurred_on: null,
  paid_on: null,
  orders: null,
  asset_kind: null,
  asset_decision: null,
  quantity: null,
  quantity_unit: null,
  unit_price_cents: null,
  total_cents: 45000,
  category_hint: null,
  supplier_hint: null,
  payment_method_hint: null,
  sales_channel_hint: null,
  missing_fields: [],
  ...overrides,
});
const register = (entries: ExtractedEntry[], question: string | null = null): ExtractionResult => ({
  intent: "register",
  entries,
  question,
  unit_hint: null,
  also_asked_query: false,
});

const evalCase = (overrides: Partial<EvalCase> = {}): EvalCase => ({
  id: "x",
  category: "easy",
  text: "camarão 450 no pix",
  expected: {
    intent: "register",
    ready: [{ type: "expense", amount_cents: 45000, payment: "Pix" }],
    asks: false,
  },
  ...overrides,
});
const META = { costUsdMicros: 100, latencyMs: 200 };

describe("dataset de avaliação", () => {
  const cases = loadDataset();

  it("tem 30 casos ou mais, com as categorias previstas e ids únicos", () => {
    expect(cases.length).toBeGreaterThanOrEqual(30);
    for (const category of CASE_CATEGORIES) {
      expect(cases.some((item) => item.category === category)).toBe(true);
    }
    expect(new Set(cases.map((item) => item.id)).size).toBe(cases.length);
  });

  it("todo caso fora do escopo não espera lançamento nem pergunta", () => {
    for (const item of cases.filter((c) => c.expected.intent === "out_of_scope")) {
      expect(item.expected.ready).toEqual([]);
      expect(item.expected.asks).toBe(false);
    }
  });

  it("rejeita linha inválida e id repetido", () => {
    expect(() => parseDataset('{"id":"a","category":"easy","text":"x"}')).toThrow(/caso 1/);
    const line = JSON.stringify({
      id: "a",
      category: "easy",
      text: "x",
      expected: { intent: "out_of_scope" },
    });
    expect(() => parseDataset(`${line}\n${line}`)).toThrow(/repetido/);
  });

  it("ignora comentários e linhas em branco", () => {
    expect(parseDataset("# comentário\n\n")).toEqual([]);
  });
});

describe("pontuação por campo e por lançamento", () => {
  it("lançamento todo certo é exato", () => {
    const observed = observe(register([entry({ payment_method_hint: "pix" })]));
    const score = scoreCase(evalCase(), observed, META);
    expect(score.entries[0]).toMatchObject({
      typeOk: true,
      amountOk: true,
      paymentOk: true,
      exact: true,
    });
    expect(score).toMatchObject({ intentOk: true, askOk: true, countOk: true });
  });

  it("valor errado derruba o lançamento exato e só o campo do valor", () => {
    const observed = observe(register([entry({ total_cents: 40000, payment_method_hint: "Pix" })]));
    const score = scoreCase(evalCase(), observed, META);
    expect(score.entries[0]).toMatchObject({
      typeOk: true,
      amountOk: false,
      paymentOk: true,
      exact: false,
    });
  });

  it("o valor é o que o sistema calcula, não o que a IA somou", () => {
    const expected = evalCase({
      expected: {
        intent: "register",
        ready: [{ type: "expense", amount_cents: 6000 }],
        asks: false,
      },
    });
    const observed = observe(
      register([entry({ total_cents: null, quantity: 10, unit_price_cents: 600 })]),
    );
    expect(scoreCase(expected, observed, META).entries[0]?.amountOk).toBe(true);
  });

  it("a data ausente vale hoje e a data errada é apontada", () => {
    const yesterday = evalCase({
      expected: {
        intent: "register",
        ready: [{ type: "expense", amount_cents: 45000, occurred_on: "2026-10-29" }],
        asks: false,
      },
    });
    expect(
      scoreCase(yesterday, observe(register([entry({ occurred_on: "2026-10-29" })])), META)
        .entries[0]?.dateOk,
    ).toBe(true);
    expect(scoreCase(yesterday, observe(register([entry()])), META).entries[0]?.dateOk).toBe(false);
  });

  it("compara nomes sem diferenciar acento nem caixa, e só pontua o que o caso traz", () => {
    const expected = evalCase({
      expected: {
        intent: "register",
        ready: [{ type: "revenue", amount_cents: 90000, channel: "Salão" }],
        asks: false,
      },
    });
    const observed = observe(
      register([entry({ type: "revenue", total_cents: 90000, sales_channel_hint: "SALAO" })]),
    );
    const score = scoreCase(expected, observed, META);
    expect(score.entries[0]).toMatchObject({
      channelOk: true,
      paymentOk: null,
      categoryOk: null,
      exact: true,
    });
  });

  it("lançamento que faltou conta como errado em todos os campos", () => {
    const observed = observe(register([entry()]));
    const two = evalCase({
      expected: {
        intent: "register",
        ready: [
          { type: "expense", amount_cents: 45000 },
          { type: "expense", amount_cents: 1000 },
        ],
        asks: false,
      },
    });
    const score = scoreCase(two, observed, META);
    expect(score.countOk).toBe(false);
    expect(score.entries[1]).toMatchObject({ typeOk: false, amountOk: false, exact: false });
  });

  it("pergunta quando devia perguntar: lançamento sem valor", () => {
    const expected = evalCase({
      expected: { intent: "register", ready: [], asks: true },
    });
    const observed = observe(
      register([entry({ total_cents: null, missing_fields: ["amount"] })], "Qual o valor?"),
    );
    expect(scoreCase(expected, observed, META)).toMatchObject({ askOk: true, intentOk: true });
  });

  it("extração que falhou conta como inválida e erra a intenção", () => {
    const score = scoreCase(evalCase(), null, META);
    expect(score).toMatchObject({ failed: true, intentOk: false, askOk: false });
  });
});

describe("casos do E11: data de pagamento, pedidos e investimento (RF12.CA11 a CA14)", () => {
  const withExpected = (ready: EvalCase["expected"]["ready"], asks = false): EvalCase =>
    evalCase({ expected: { intent: "register", ready, asks } });

  it("pontua a data de pagamento quando o caso a espera", () => {
    const wanted = withExpected([{ type: "expense", amount_cents: 60000, paid_on: "2026-11-20" }]);
    const hit = scoreCase(
      wanted,
      observe(register([entry({ total_cents: 60000, paid_on: "2026-11-20" })])),
      META,
    );
    const miss = scoreCase(
      wanted,
      observe(register([entry({ total_cents: 60000, paid_on: null })])),
      META,
    );
    expect(hit.entries[0]?.paidOnOk).toBe(true);
    expect(hit.entries[0]?.exact).toBe(true);
    expect(miss.entries[0]?.paidOnOk).toBe(false);
    expect(miss.entries[0]?.exact).toBe(false);
  });

  it("sem data de pagamento esperada, o campo não é pontuado", () => {
    const score = scoreCase(
      evalCase(),
      observe(register([entry({ payment_method_hint: "Pix" })])),
      META,
    );
    expect(score.entries[0]?.paidOnOk).toBeNull();
    expect(score.entries[0]?.ordersOk).toBeNull();
  });

  it("pontua os pedidos da receita", () => {
    const wanted = withExpected([{ type: "revenue", amount_cents: 80000, orders: 32 }]);
    const hit = scoreCase(
      wanted,
      observe(register([entry({ type: "revenue", total_cents: 80000, orders: 32 })])),
      META,
    );
    const miss = scoreCase(
      wanted,
      observe(register([entry({ type: "revenue", total_cents: 80000, orders: null })])),
      META,
    );
    expect(hit.entries[0]?.ordersOk).toBe(true);
    expect(miss.entries[0]?.ordersOk).toBe(false);
  });

  it("equipamento acima de R$ 1.500 conta como pergunta do sistema, e abaixo disso como lançamento pronto", () => {
    const oven = observe(
      register([entry({ description: "Forno", asset_kind: "equipment", total_cents: 280000 })]),
    );
    expect(oven).toMatchObject({ asks: true });
    expect(oven.ready).toHaveLength(0);
    const aircon = observe(
      register([entry({ description: "Ar", asset_kind: "equipment", total_cents: 120000 })]),
    );
    expect(aircon).toMatchObject({ asks: false });
    expect(aircon.ready).toHaveLength(1);
  });

  it("o dataset traz os casos CA11 a CA14", () => {
    const cases = loadDataset();
    const ids = cases.filter((item) => item.category === "e11").map((item) => item.id);
    expect(ids.length).toBeGreaterThanOrEqual(5);
    expect(cases.some((item) => item.expected.ready.some((r) => r.paid_on !== undefined))).toBe(
      true,
    );
    expect(cases.some((item) => item.expected.ready.some((r) => r.orders !== undefined))).toBe(
      true,
    );
    expect(cases.some((item) => item.category === "e11" && item.expected.asks)).toBe(true);
  });
});

describe("métricas agregadas", () => {
  const cases: EvalCase[] = [
    evalCase({ id: "a" }),
    evalCase({ id: "b", expected: { intent: "out_of_scope", ready: [], asks: false } }),
    evalCase({ id: "c", expected: { intent: "register", ready: [], asks: true } }),
  ];
  const expectedBy = new Map(cases.map((item) => [item.id, item.expected]));

  it("calcula acerto, recusa de fora de escopo e precisão e revocação da pergunta", () => {
    const good = scoreCase(
      cases[0] as EvalCase,
      observe(register([entry({ payment_method_hint: "Pix" })])),
      META,
    );
    const refused = scoreCase(
      cases[1] as EvalCase,
      observe({
        intent: "out_of_scope",
        entries: [],
        question: null,
        unit_hint: null,
        also_asked_query: false,
      }),
      META,
    );
    // Devia perguntar e não perguntou: erro de revocação.
    const missedQuestion = scoreCase(cases[2] as EvalCase, observe(register([entry()])), META);
    const metrics = aggregate([good, refused, missedQuestion], expectedBy);

    expect(metrics.cases).toBe(3);
    expect(metrics.outOfScopeRefusalRate).toBe(1);
    expect(metrics.askRecall).toBe(0);
    expect(metrics.askPrecision).toBeNull();
    expect(metrics.entryExactRate).toBe(1);
    expect(metrics.valueAndTypeAccuracy).toBe(1);
    expect(metrics.avgCostUsdMicros).toBe(100);
  });

  it("percentil por posição mais próxima", () => {
    expect(percentile([100, 200, 300, 400], 50)).toBe(200);
    expect(percentile([100, 200, 300, 400], 95)).toBe(400);
    expect(percentile([], 50)).toBe(0);
  });
});

describe("unidade citada (DE-25)", () => {
  const withUnit = (unit?: string) =>
    evalCase({
      id: "u",
      expected: {
        intent: "register",
        ready: [{ type: "expense", amount_cents: 45000 }],
        asks: false,
        ...(unit === undefined ? {} : { unit }),
      },
    });
  const said = (unitHint: string | null) => ({ ...register([entry()]), unit_hint: unitHint });

  it("acerta quando a dica casa com a esperada, sem caixa nem acento", () => {
    const score = scoreCase(withUnit("litoral"), observe(said("Litoral")), META);
    expect(score.unitOk).toBe(true);
  });

  it("erra quando a dica é outra ou não veio", () => {
    expect(scoreCase(withUnit("litoral"), observe(said("centro")), META).unitOk).toBe(false);
    expect(scoreCase(withUnit("litoral"), observe(said(null)), META).unitOk).toBe(false);
  });

  it("caso sem unidade esperada exige que a IA não invente uma", () => {
    expect(scoreCase(withUnit(), observe(said(null)), META).unitOk).toBe(true);
    expect(scoreCase(withUnit(), observe(said("centro")), META).unitOk).toBe(false);
  });

  it("a taxa de acerto entra nas métricas", () => {
    const ok = scoreCase(withUnit("litoral"), observe(said("litoral")), META);
    const wrong = scoreCase(withUnit("litoral"), observe(said(null)), META);
    const expectedBy = new Map([["u", withUnit("litoral").expected]]);
    expect(aggregate([ok, wrong], expectedBy).unitAccuracy).toBe(0.5);
  });

  it("o dataset traz casos com unidade citada (um deles pelo apelido)", () => {
    const withHint = loadDataset().filter((item) => item.expected.unit !== undefined);
    expect(withHint.length).toBeGreaterThanOrEqual(2);
    expect(withHint.some((item) => item.expected.unit === "litoral")).toBe(true);
  });
});

describe("proteção contra piora (RNF07.R4)", () => {
  const base: Metrics = {
    cases: 37,
    invalidRate: 0,
    intentAccuracy: 0.95,
    entryExactRate: 0.9,
    typeAccuracy: 1,
    amountAccuracy: 0.98,
    valueAndTypeAccuracy: 0.98,
    dateAccuracy: 1,
    quantityAccuracy: 1,
    categoryAccuracy: 0.8,
    supplierAccuracy: 1,
    paymentAccuracy: 1,
    channelAccuracy: 1,
    unitAccuracy: 1,
    alsoAskedQueryAccuracy: null,
    askPrecision: 0.8,
    askRecall: 0.8,
    outOfScopeRefusalRate: 1,
    avgCostUsdMicros: 400,
    latencyP50Ms: 1500,
    latencyP95Ms: 3000,
  };

  it("aceita variação dentro da tolerância", () => {
    expect(compareToBaseline({ ...base, entryExactRate: 0.86 }, base)).toEqual({
      ok: true,
      regressions: [],
    });
  });

  it("bloqueia queda de acerto de valor e tipo além da tolerância (CA01)", () => {
    const result = compareToBaseline({ ...base, valueAndTypeAccuracy: 0.9 }, base);
    expect(result.ok).toBe(false);
    expect(result.regressions).toEqual([
      { metric: "valueAndTypeAccuracy", baseline: 0.98, current: 0.9 },
    ]);
  });

  it("não acusa piora de custo nem de latência, que não são protegidos", () => {
    expect(
      compareToBaseline({ ...base, avgCostUsdMicros: 4000, latencyP95Ms: 30000 }, base).ok,
    ).toBe(true);
    expect(GATED_METRICS).not.toContain("avgCostUsdMicros");
  });

  it("ignora métrica sem amostra em um dos lados", () => {
    expect(compareToBaseline({ ...base, askRecall: null }, base).ok).toBe(true);
  });
});

describe("consultas na extração (E12a)", () => {
  const queryResult = (alsoAsked = false): ExtractionResult => ({
    intent: "query",
    entries: [],
    question: null,
    unit_hint: null,
    also_asked_query: alsoAsked,
  });
  const queryCase = (overrides: Partial<EvalCase["expected"]> = {}): EvalCase =>
    evalCase({
      id: "q",
      category: "query",
      text: "quanto vendi ontem?",
      expected: { intent: "query", ready: [], asks: false, ...overrides },
    });

  it("o dataset aceita intent query e also_asked_query", () => {
    const line = JSON.stringify({
      id: "q1",
      category: "query",
      text: "quanto vendi ontem?",
      expected: { intent: "query", also_asked_query: false },
    });
    expect(parseDataset(line)[0]?.expected).toMatchObject({ intent: "query", ready: [] });
    const mixed = JSON.stringify({
      id: "q2",
      category: "query",
      text: "gás 80 e quanto vendi ontem?",
      expected: {
        intent: "register",
        ready: [{ type: "expense", amount_cents: 8000 }],
        also_asked_query: true,
      },
    });
    expect(parseDataset(mixed)[0]?.expected.also_asked_query).toBe(true);
  });

  it("o dataset real tem consultas, mistos e lançamentos parecidos com pergunta", () => {
    const queries = loadDataset().filter((item) => item.category === "query");
    expect(
      queries.filter((item) => item.expected.intent === "query").length,
    ).toBeGreaterThanOrEqual(8);
    expect(
      queries.filter((item) => item.expected.also_asked_query === true).length,
    ).toBeGreaterThanOrEqual(3);
    expect(
      queries.filter(
        (item) => item.expected.intent === "register" && !item.expected.also_asked_query,
      ).length,
    ).toBeGreaterThanOrEqual(4);
  });

  it("intenção query é observada como query, sem lançamento nem pergunta", () => {
    expect(observe(queryResult())).toMatchObject({ intent: "query", ready: [], asks: false });
    expect(scoreCase(queryCase(), observe(queryResult()), META).intentOk).toBe(true);
  });

  it("query esperada e lançamento observado erra a intenção", () => {
    expect(scoreCase(queryCase(), observe(register([entry()])), META).intentOk).toBe(false);
  });

  it("lançamento parecido com pergunta que virou query erra a intenção", () => {
    expect(scoreCase(evalCase(), observe(queryResult()), META).intentOk).toBe(false);
  });

  it("pontua also_asked_query só quando o caso o traz", () => {
    const mixed = evalCase({
      expected: {
        intent: "register",
        ready: [{ type: "expense", amount_cents: 45000 }],
        asks: false,
        also_asked_query: true,
      },
    });
    const yes = { ...register([entry()]), also_asked_query: true };
    expect(scoreCase(mixed, observe(yes), META).alsoAskedQueryOk).toBe(true);
    expect(scoreCase(mixed, observe(register([entry()])), META).alsoAskedQueryOk).toBe(false);
    expect(scoreCase(evalCase(), observe(register([entry()])), META).alsoAskedQueryOk).toBeNull();
  });
});

describe("evals do interpretador de consultas (E12a)", () => {
  const dataset = loadQueryDataset();
  const line = (expected: unknown, id = "a") =>
    JSON.stringify({ id, text: "quanto vendi?", expected });
  const expectedQuery: WhatsappQuery = {
    query: "summary",
    period: { kind: "yesterday" },
    unit: { kind: "current" },
  };
  const queryCase = parseQueryDataset(line(expectedQuery))[0];
  if (!queryCase) throw new Error("caso de teste");

  it("tem 15 casos ou mais, todos os kinds de período e os três de unidade", () => {
    expect(dataset.length).toBeGreaterThanOrEqual(15);
    const kinds = new Set(dataset.map((item) => item.expected.period.kind));
    for (const kind of [
      "today",
      "yesterday",
      "this_week",
      "last_week",
      "this_month",
      "last_month",
      "month",
      "range",
      "unspecified",
    ]) {
      expect(kinds.has(kind as never)).toBe(true);
    }
    const units = new Set(dataset.map((item) => item.expected.unit.kind));
    expect([...units].sort()).toEqual(["all", "current", "named"]);
    expect(new Set(dataset.map((item) => item.id)).size).toBe(dataset.length);
    expect(dataset.some((item) => item.expected.query === "my_entries")).toBe(true);
  });

  it("unidade nomeada usa o nome exato de EVAL_CONTEXT", () => {
    for (const item of dataset) {
      if (item.expected.unit.kind === "named") {
        expect(EVAL_CONTEXT.units).toContain(item.expected.unit.name);
      }
    }
  });

  it("rejeita expected inválido e id repetido", () => {
    expect(() => parseQueryDataset(line({ query: "tudo", period: {}, unit: {} }))).toThrow(
      /caso 1/,
    );
    expect(() => parseQueryDataset(`${line(expectedQuery)}\n${line(expectedQuery)}`)).toThrow(
      /repetido/,
    );
  });

  const observed = (
    patch: Partial<Extract<WhatsappQuery, { query: "summary" | "my_entries" }>> = {},
  ) => ({
    kind: "query" as const,
    query: { ...expectedQuery, ...patch },
  });

  it("acerta com consulta, período e unidade iguais", () => {
    expect(scoreQueryCase(queryCase, observed(), META)).toMatchObject({
      queryOk: true,
      periodOk: true,
      unitOk: true,
      exact: true,
    });
  });

  it("erra se um dos três difere", () => {
    const wrongQuery = scoreQueryCase(queryCase, observed({ query: "my_entries" }), META);
    expect(wrongQuery).toMatchObject({
      queryOk: false,
      periodOk: true,
      unitOk: true,
      exact: false,
    });
    const wrongPeriod = scoreQueryCase(
      queryCase,
      observed({ period: { kind: "today" } }) as never,
      META,
    );
    expect(wrongPeriod).toMatchObject({
      queryOk: true,
      periodOk: false,
      unitOk: true,
      exact: false,
    });
    const wrongUnit = scoreQueryCase(queryCase, observed({ unit: { kind: "all" } }), META);
    expect(wrongUnit).toMatchObject({ queryOk: true, periodOk: true, unitOk: false, exact: false });
  });

  it("nome de unidade é comparado sem acento nem caixa", () => {
    const named = parseQueryDataset(
      line({ ...expectedQuery, unit: { kind: "named", name: "Restaurante Praia" } }),
    )[0] as never;
    const result = scoreQueryCase(
      named,
      observed({ unit: { kind: "named", name: "restaurante praia" } }) as never,
      META,
    );
    expect(result.unitOk).toBe(true);
  });

  it("scoreQueryCase pontua item e type", () => {
    const expected: WhatsappQuery = {
      query: "by_category",
      period: { kind: "month", month: 9, year: null },
      unit: { kind: "current" },
      item: "bebidas",
      type: null,
    };
    const item = parseQueryDataset(line(expected))[0] as never;
    const got = (patch: Partial<typeof expected>) => ({
      kind: "query" as const,
      query: { ...expected, ...patch },
    });
    expect(scoreQueryCase(item, got({}), META)).toMatchObject({ itemOk: true, exact: true });
    expect(scoreQueryCase(item, got({ item: "Bebidas " }), META).itemOk).toBe(true);
    expect(scoreQueryCase(item, got({ item: "carnes" }), META)).toMatchObject({
      itemOk: false,
      exact: false,
    });
    expect(scoreQueryCase(item, got({ type: "expense" }), META).itemOk).toBe(false);
    expect(scoreQueryCase(item, null, META).itemOk).toBe(false);
    // Caso sem item nem type (resumo): a métrica não se aplica.
    expect(scoreQueryCase(queryCase, observed(), META).itemOk).toBeNull();
    const metrics = aggregateQuery([
      scoreQueryCase(item, got({}), META),
      scoreQueryCase(item, got({ item: "carnes" }), META),
      scoreQueryCase(queryCase, observed(), META),
    ]);
    expect(metrics.itemAccuracy).toBe(0.5);
    expect(aggregateQuery([scoreQueryCase(queryCase, observed(), META)]).itemAccuracy).toBeNull();
  });

  it("formatQueryMetrics mostra item e tipo, e n/a sem casos", () => {
    const withItem = aggregateQuery([scoreQueryCase(queryCase, observed(), META)]);
    expect(formatQueryMetrics(withItem)).toContain("item e tipo: n/a");
    expect(formatQueryMetrics({ ...withItem, itemAccuracy: 0.5 })).toContain("item e tipo: 50.0%");
  });

  it("o dataset cobre as seis consultas novas", () => {
    const kinds = new Set(dataset.map((entry) => entry.expected.query));
    for (const kind of [
      "by_category",
      "by_supplier",
      "by_payment_method",
      "by_sales_channel",
      "evolution",
      "item_price",
    ]) {
      expect(kinds.has(kind as never)).toBe(true);
    }
    expect(dataset.length).toBeGreaterThanOrEqual(32);
  });

  it("pergunta de volta ou falha não acertam", () => {
    expect(scoreQueryCase(queryCase, { kind: "ask", question: "?" }, META)).toMatchObject({
      failed: false,
      exact: false,
    });
    expect(scoreQueryCase(queryCase, null, META)).toMatchObject({ failed: true, exact: false });
  });

  it("agrega e protege contra piora", () => {
    const good = scoreQueryCase(queryCase, observed(), META);
    const bad = scoreQueryCase(queryCase, null, META);
    const metrics = aggregateQuery([good, bad]);
    expect(metrics).toMatchObject({ cases: 2, invalidRate: 0.5, exactRate: 0.5 });
    const perfect = aggregateQuery([good]);
    expect(compareToQueryBaseline(metrics, perfect).ok).toBe(false);
    expect(compareToQueryBaseline(perfect, perfect).ok).toBe(true);
  });
});

describe("rodada incompleta não vira baseline", () => {
  it("rodada completa sem --only", () => {
    expect(
      suiteVerdict({ datasetSize: 10, selectedSize: 10, measured: 10, filtered: false }),
    ).toEqual({ kind: "complete" });
  });
  it("trava de orçamento no meio é rodada truncada", () => {
    expect(
      suiteVerdict({ datasetSize: 10, selectedSize: 10, measured: 4, filtered: false }),
    ).toEqual({ kind: "truncated", measured: 4, expected: 10 });
  });
  it("menos casos que o dataset sem --only é rodada truncada", () => {
    expect(
      suiteVerdict({ datasetSize: 10, selectedSize: 8, measured: 8, filtered: false }),
    ).toEqual({ kind: "truncated", measured: 8, expected: 10 });
  });
  it("nenhum caso medido sem filtro é falha, nunca dentro da tolerância", () => {
    expect(
      suiteVerdict({ datasetSize: 10, selectedSize: 10, measured: 0, filtered: false }),
    ).toEqual({ kind: "empty" });
    expect(suiteVerdict({ datasetSize: 0, selectedSize: 0, measured: 0, filtered: false })).toEqual(
      {
        kind: "empty",
      },
    );
  });
  it("--only que não pega nenhum caso da suíte pula a suíte", () => {
    expect(suiteVerdict({ datasetSize: 10, selectedSize: 0, measured: 0, filtered: true })).toEqual(
      {
        kind: "skip",
      },
    );
  });
  it("--only com orçamento estourado também é truncada", () => {
    expect(suiteVerdict({ datasetSize: 10, selectedSize: 3, measured: 1, filtered: true })).toEqual(
      {
        kind: "truncated",
        measured: 1,
        expected: 3,
      },
    );
    expect(suiteVerdict({ datasetSize: 10, selectedSize: 3, measured: 3, filtered: true })).toEqual(
      {
        kind: "complete",
      },
    );
  });
});

describe("dataset do classificador de itens (E14a)", () => {
  it("tem 15 casos válidos, com abstenção e categorias do contexto", () => {
    const dataset = loadItemDataset();
    expect(dataset).toHaveLength(15);
    expect(dataset.some((item) => item.expected === null)).toBe(true);
    expect(new Set(dataset.map((item) => item.id)).size).toBe(15);
  });

  it("recusa categoria que não existe no contexto", () => {
    expect(() =>
      parseItemDataset('{"id":"x","description":"Algo","ncm":null,"expected":"Inventada"}'),
    ).toThrow(/não existe/);
  });
});
