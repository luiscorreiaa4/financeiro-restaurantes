/**
 * Runner dos evals (E8): manda cada caso do dataset ao modelo REAL e mede por campo e por
 * lançamento. Gasta crédito: tem trava de orçamento.
 *
 *   pnpm --filter @app/ai eval                     # roda as duas suítes, imprime métricas e compara com os baselines
 *   pnpm --filter @app/ai eval -- --suite=query     # só o interpretador de consultas (E12a); padrão: all (extraction | query | all)
 *   pnpm --filter @app/ai eval -- --suite=mapping   # só o mapeamento de colunas (E14b); `items` roda só o classificador
 *   pnpm --filter @app/ai eval -- --update-baseline # grava as métricas atuais como baseline (baseline.json e query-baseline.json)
 *   pnpm --filter @app/ai eval -- --only=f01,c02    # só alguns casos (barato, para depurar); vale para os ids das duas suítes
 *   pnpm --filter @app/ai eval -- --max-usd=0.5     # trava de orçamento (padrão US$ 1,00)
 *   pnpm --filter @app/ai eval -- --verbose         # mostra a saída bruta dos casos que erram
 *
 * A trava de orçamento (--max-usd) é única e vale para as duas suítes somadas.
 * Sai com código 1 se alguma métrica protegida cair além da tolerância do baseline (RNF07.R4).
 * Rodada parada pela trava de orçamento, ou sem nenhum caso medido, também sai com código 1 e
 * nunca grava nem compara o baseline daquela suíte (`suiteVerdict`). Com --only, a suíte sem
 * nenhum caso escolhido é pulada e o último resultado dela fica como está.
 * Se query-baseline.json ainda não existe, a suíte de consultas só imprime; grave-o com
 * --update-baseline depois da primeira rodada real completa.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { AiUsageRecord } from "@app/core";
import { createClaudeColumnMapper } from "../claude/claude-column-mapper";
import { createClaudeEntryExtractor } from "../claude/claude-entry-extractor";
import { createClaudeItemCategorizer } from "../claude/claude-item-categorizer";
import { createClaudeQueryInterpreter } from "../claude/claude-query-interpreter";
import { createAnthropicLlmClient } from "../claude/llm-client";
import { EVAL_CONTEXT } from "./context";
import { EVAL_TODAY, loadDataset } from "./dataset";
import { loadItemDataset } from "./item-dataset";
import { loadMappingDataset, scoreMapping } from "./mapping-dataset";
import { loadQueryDataset } from "./query-dataset";
import {
  compareToBaseline,
  compareToQueryBaseline,
  formatMetrics,
  formatQueryMetrics,
  suiteVerdict,
} from "./report";
import {
  aggregate,
  aggregateQuery,
  type CaseScore,
  type Metrics,
  observe,
  type QueryCaseScore,
  type QueryMetrics,
  type QueryObserved,
  scoreCase,
  scoreQueryCase,
} from "./score";

const BASELINE_PATH = fileURLToPath(new URL("./baseline.json", import.meta.url));
const QUERY_BASELINE_PATH = fileURLToPath(new URL("./query-baseline.json", import.meta.url));
const QUERY_LAST_RUN_PATH = fileURLToPath(new URL("./query-last-run.json", import.meta.url));
const ITEM_BASELINE_PATH = fileURLToPath(new URL("./item-baseline.json", import.meta.url));
const ITEM_LAST_RUN_PATH = fileURLToPath(new URL("./item-last-run.json", import.meta.url));
const MAPPING_BASELINE_PATH = fileURLToPath(new URL("./mapping-baseline.json", import.meta.url));
const MAPPING_LAST_RUN_PATH = fileURLToPath(new URL("./mapping-last-run.json", import.meta.url));
const LAST_RUN_PATH = fileURLToPath(new URL("./last-run.json", import.meta.url));

function flag(name: string): string | undefined {
  const prefix = `--${name}=`;
  return process.argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
}
const has = (name: string) => process.argv.includes(`--${name}`);

const apiKey = process.env.ANTHROPIC_API_KEY;
if (!apiKey) {
  console.error("Defina ANTHROPIC_API_KEY (no .env da raiz).");
  process.exit(1);
}
const maxUsd = Number(flag("max-usd") ?? "1");
const only = flag("only")?.split(",");

const suite = flag("suite") ?? "all";
if (!["extraction", "query", "items", "mapping", "all"].includes(suite)) {
  console.error("--suite deve ser extraction, query, items, mapping ou all.");
  process.exit(1);
}
if (has("update-baseline") && only) {
  console.error("--update-baseline exige a rodada completa (sem --only).");
  process.exit(1);
}
const runExtraction = suite === "extraction" || suite === "all";
const runQuery = suite === "query" || suite === "all";
const runItems = suite === "items" || suite === "all";
const runMapping = suite === "mapping" || suite === "all";
const models = {
  default: process.env.AI_MODEL_DEFAULT ?? "claude-haiku-5-5",
  advanced: process.env.AI_MODEL_ADVANCED ?? "claude-sonnet-5-5",
};
const llm = createAnthropicLlmClient(apiKey);
/** Gasto das suítes somadas, para a trava de orçamento única. */
let spentMicros = 0;
let failed = false;

/**
 * Decide o que fazer com o resultado de uma suíte (ver `suiteVerdict`). Devolve `true` quando a
 * rodada está completa e pode ser gravada como baseline ou comparada com ele.
 */
function settleSuite(
  name: string,
  input: { datasetSize: number; selectedSize: number; measured: number },
): boolean {
  const verdict = suiteVerdict({ ...input, filtered: only !== undefined });
  switch (verdict.kind) {
    case "complete":
      return true;
    case "skip":
      return false;
    case "empty":
      console.error(`${name}: nenhum caso medido. A rodada falhou e o baseline não foi tocado.`);
      failed = true;
      return false;
    case "truncated":
      console.error(
        `${name}: rodada incompleta (${verdict.measured} de ${verdict.expected} casos). O baseline não foi gravado nem comparado.`,
      );
      failed = true;
      return false;
  }
}

async function runExtractionSuite() {
  const full = loadDataset();
  const dataset = full.filter((evalCase) => !only || only.includes(evalCase.id));
  // `--only` sem caso desta suíte: não roda nem sobrescreve o último resultado dela.
  if (only && dataset.length === 0) return;
  const extractor = createClaudeEntryExtractor({ llm, models });

  const scores: CaseScore[] = [];
  for (const evalCase of dataset) {
    if (spentMicros / 1_000_000 > maxUsd) {
      console.error(
        `\nTrava de orçamento: passou de US$ ${maxUsd}. Parando em ${scores.length} casos.`,
      );
      break;
    }
    const usage: AiUsageRecord[] = [];
    const startedAt = performance.now();
    const outcome = await extractor.extract({
      text: evalCase.text,
      context: EVAL_CONTEXT,
      today: EVAL_TODAY,
      onUsage: (record) => usage.push(record),
    });
    const latencyMs = Math.round(performance.now() - startedAt);
    const costUsdMicros = usage.reduce((sum, item) => sum + item.costUsdMicros, 0);
    spentMicros += costUsdMicros;

    const score = scoreCase(evalCase, outcome.ok ? observe(outcome.value.result) : null, {
      costUsdMicros,
      latencyMs,
    });
    scores.push(score);
    const wrong =
      !score.intentOk ||
      !score.askOk ||
      !score.countOk ||
      score.entries.some((entry) => !entry.exact);
    if (wrong) {
      const fields = score.entries.flatMap((entry, index) =>
        Object.entries(entry)
          .filter(([key, value]) => key !== "exact" && value === false)
          .map(([key]) => `${index + 1}:${key.replace(/Ok$/, "")}`),
      );
      const notes = [
        score.failed ? "extração falhou" : null,
        score.intentOk ? null : "intenção",
        score.askOk ? null : score.expectedAsks ? "devia perguntar" : "perguntou sem precisar",
        score.countOk ? null : "nº de lançamentos",
        ...fields,
      ].filter((note) => note !== null);
      console.log(
        `✗ ${evalCase.id} [${evalCase.category}] ${JSON.stringify(evalCase.text)} → ${notes.join(", ")}`,
      );
      if (has("verbose") && outcome.ok)
        console.log(`   saída: ${JSON.stringify(outcome.value.result)}`);
    }
  }

  const metrics: Metrics = aggregate(
    scores,
    new Map(dataset.map((evalCase) => [evalCase.id, evalCase.expected])),
  );
  console.log(`\n${formatMetrics(metrics)}`);
  writeFileSync(LAST_RUN_PATH, `${JSON.stringify({ metrics, scores }, null, 2)}\n`);
  const complete = settleSuite("Extração", {
    datasetSize: full.length,
    selectedSize: dataset.length,
    measured: scores.length,
  });
  if (!complete) return;

  if (has("update-baseline")) {
    writeFileSync(BASELINE_PATH, `${JSON.stringify(metrics, null, 2)}\n`);
    console.log("Baseline atualizado.");
  } else if (existsSync(BASELINE_PATH) && !only) {
    const baseline = JSON.parse(readFileSync(BASELINE_PATH, "utf8")) as Metrics;
    const comparison = compareToBaseline(metrics, baseline);
    if (!comparison.ok) {
      for (const item of comparison.regressions) {
        console.error(`PIOROU ${item.metric}: ${item.baseline} → ${item.current}`);
      }
      failed = true;
    } else console.log("Dentro da tolerância do baseline.");
  }
}

async function runQuerySuite() {
  const full = loadQueryDataset();
  const dataset = full.filter((queryCase) => !only || only.includes(queryCase.id));
  // `--only` sem caso desta suíte: não roda nem sobrescreve o último resultado dela.
  if (only && dataset.length === 0) return;
  const interpreter = createClaudeQueryInterpreter({ llm, model: models.default });
  const scores: QueryCaseScore[] = [];
  for (const queryCase of dataset) {
    if (spentMicros / 1_000_000 > maxUsd) {
      console.error(
        `\nTrava de orçamento: passou de US$ ${maxUsd}. Parando em ${scores.length} casos de consulta.`,
      );
      break;
    }
    const usage: AiUsageRecord[] = [];
    const startedAt = performance.now();
    const outcome = await interpreter.interpret({
      text: queryCase.text,
      units: EVAL_CONTEXT.units,
      today: EVAL_TODAY,
      onUsage: (record) => usage.push(record),
    });
    const latencyMs = Math.round(performance.now() - startedAt);
    const costUsdMicros = usage.reduce((sum, item) => sum + item.costUsdMicros, 0);
    spentMicros += costUsdMicros;

    const observed: QueryObserved | null = outcome.ok ? outcome.value : null;
    const score = scoreQueryCase(queryCase, observed, { costUsdMicros, latencyMs });
    scores.push(score);
    if (!score.exact) {
      const notes = [
        score.failed ? "falhou" : null,
        score.queryOk ? null : "consulta",
        score.periodOk ? null : "período",
        score.unitOk ? null : "unidade",
      ].filter((note) => note !== null);
      console.log(
        `✗ ${queryCase.id} [consulta] ${JSON.stringify(queryCase.text)} → ${notes.join(", ")}`,
      );
      if (has("verbose")) {
        console.log(`   esperado: ${JSON.stringify(queryCase.expected)}`);
        console.log(`   saída: ${JSON.stringify(observed)}`);
      }
    }
  }

  const metrics: QueryMetrics = aggregateQuery(scores);
  console.log(`\n${formatQueryMetrics(metrics)}`);
  writeFileSync(QUERY_LAST_RUN_PATH, `${JSON.stringify({ metrics, scores }, null, 2)}\n`);
  const complete = settleSuite("Consultas", {
    datasetSize: full.length,
    selectedSize: dataset.length,
    measured: scores.length,
  });
  if (!complete) return;

  if (has("update-baseline")) {
    writeFileSync(QUERY_BASELINE_PATH, `${JSON.stringify(metrics, null, 2)}\n`);
    console.log("Baseline de consultas atualizado.");
  } else if (existsSync(QUERY_BASELINE_PATH) && !only) {
    const baseline = JSON.parse(readFileSync(QUERY_BASELINE_PATH, "utf8")) as QueryMetrics;
    const comparison = compareToQueryBaseline(metrics, baseline);
    if (!comparison.ok) {
      for (const item of comparison.regressions) {
        console.error(`PIOROU consultas ${item.metric}: ${item.baseline} → ${item.current}`);
      }
      failed = true;
    } else console.log("Consultas dentro da tolerância do baseline.");
  } else if (!only) {
    console.log("Sem query-baseline.json: rode com --update-baseline para gravar o primeiro.");
  }
}

/** Classificador de itens (E14a): acerto exato da categoria; `null` esperado conta como acerto se a IA se abstém. */
async function runItemSuite() {
  const full = loadItemDataset();
  const dataset = full.filter((itemCase) => !only || only.includes(itemCase.id));
  if (only && dataset.length === 0) return;
  const categorizer = createClaudeItemCategorizer({ llm, model: models.default });
  const categories = EVAL_CONTEXT.categories.filter(
    (name) => name !== "Vendas" && name !== "Outras receitas",
  );
  const usage: AiUsageRecord[] = [];
  const outcome = await categorizer.categorize({
    kind: "expense",
    items: dataset.map((itemCase) => ({ description: itemCase.description, ncm: itemCase.ncm })),
    categories,
    onUsage: (record) => usage.push(record),
  });
  spentMicros += usage.reduce((sum, item) => sum + item.costUsdMicros, 0);
  if (!outcome.ok) {
    console.error("Itens: a categorização falhou; baseline intocado.");
    failed = true;
    return;
  }
  let hits = 0;
  dataset.forEach((itemCase, index) => {
    const got = outcome.value[index] ?? null;
    if (got === itemCase.expected) hits += 1;
    else console.log(`✗ ${itemCase.id} [item] esperado ${itemCase.expected} → ${got}`);
  });
  const metrics = { cases: dataset.length, accuracy: hits / dataset.length };
  console.log(`
itens: ${metrics.cases} casos | acerto: ${(metrics.accuracy * 100).toFixed(1)}%`);
  writeFileSync(
    ITEM_LAST_RUN_PATH,
    `${JSON.stringify(metrics, null, 2)}
`,
  );
  if (
    !settleSuite("Itens", {
      datasetSize: full.length,
      selectedSize: dataset.length,
      measured: dataset.length,
    })
  )
    return;
  if (has("update-baseline")) {
    writeFileSync(
      ITEM_BASELINE_PATH,
      `${JSON.stringify(metrics, null, 2)}
`,
    );
    console.log("Baseline de itens atualizado.");
  } else if (existsSync(ITEM_BASELINE_PATH) && !only) {
    const baseline = JSON.parse(readFileSync(ITEM_BASELINE_PATH, "utf8")) as typeof metrics;
    if (metrics.accuracy < baseline.accuracy - 0.05 - 1e-9) {
      console.error(`PIOROU itens acerto: ${baseline.accuracy} → ${metrics.accuracy}`);
      failed = true;
    } else console.log("Itens dentro da tolerância do baseline.");
  } else if (!only) {
    console.log("Sem item-baseline.json: rode com --update-baseline para gravar o primeiro.");
  }
}

/** Mapeamento de colunas (E14b): acerto por campo (colunas, direção, data e separador). */
async function runMappingSuite() {
  const full = loadMappingDataset();
  const dataset = full.filter((mappingCase) => !only || only.includes(mappingCase.id));
  if (only && dataset.length === 0) return;
  const mapper = createClaudeColumnMapper({ llm, model: models.default });
  let hits = 0;
  let total = 0;
  let measured = 0;
  for (const mappingCase of dataset) {
    if (spentMicros / 1_000_000 > maxUsd) {
      console.error(`\nTrava de orçamento: passou de US$ ${maxUsd}. Parando no mapeamento.`);
      break;
    }
    const usage: AiUsageRecord[] = [];
    const outcome = await mapper.suggest({
      kind: mappingCase.kind,
      header: mappingCase.header,
      sample: mappingCase.sample,
      onUsage: (record) => usage.push(record),
    });
    spentMicros += usage.reduce((sum, item) => sum + item.costUsdMicros, 0);
    const score = scoreMapping(mappingCase.expected, outcome.ok ? outcome.value : null);
    hits += score.hits;
    total += score.total;
    measured += 1;
    if (score.wrong.length > 0) {
      console.log(`✗ ${mappingCase.id} [mapeamento] → ${score.wrong.join(", ")}`);
    }
  }
  const metrics = { cases: measured, accuracy: total === 0 ? 0 : hits / total };
  console.log(
    `\nmapeamento: ${metrics.cases} casos | acerto por campo: ${(metrics.accuracy * 100).toFixed(1)}%`,
  );
  writeFileSync(MAPPING_LAST_RUN_PATH, `${JSON.stringify(metrics, null, 2)}\n`);
  const complete = settleSuite("Mapeamento", {
    datasetSize: full.length,
    selectedSize: dataset.length,
    measured,
  });
  if (!complete) return;
  if (has("update-baseline")) {
    writeFileSync(MAPPING_BASELINE_PATH, `${JSON.stringify(metrics, null, 2)}\n`);
    console.log("Baseline de mapeamento atualizado.");
  } else if (existsSync(MAPPING_BASELINE_PATH) && !only) {
    const baseline = JSON.parse(readFileSync(MAPPING_BASELINE_PATH, "utf8")) as typeof metrics;
    if (metrics.accuracy < baseline.accuracy - 0.05 - 1e-9) {
      console.error(`PIOROU mapeamento acerto: ${baseline.accuracy} → ${metrics.accuracy}`);
      failed = true;
    } else console.log("Mapeamento dentro da tolerância do baseline.");
  } else if (!only) {
    console.log("Sem mapping-baseline.json: rode com --update-baseline para gravar o primeiro.");
  }
}

if (runExtraction) await runExtractionSuite();
if (runQuery) await runQuerySuite();
if (runItems) await runItemSuite();
if (runMapping) await runMappingSuite();
console.log(`Gasto desta rodada: US$ ${(spentMicros / 1_000_000).toFixed(4)}`);
if (failed) process.exit(1);
