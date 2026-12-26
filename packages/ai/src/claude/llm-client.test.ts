import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createClaudeCorrectionExtractor } from "./claude-correction-extractor";
import { createClaudeEntryExtractor } from "./claude-entry-extractor";
import { createClaudeItemCategorizer } from "./claude-item-categorizer";
import { createClaudeQueryInterpreter } from "./claude-query-interpreter";
import { createAnthropicLlmClient, type LlmClient } from "./llm-client";

// Cliente real do SDK sobre um `fetch` falso e relógio falso: sem rede e sem espera real.

const DENIED = { ok: false, error: { code: "ai_call_denied" } };
const MODELS = { default: "claude-haiku-5-5", advanced: "claude-sonnet-5-5" };

const answer = (content: unknown = { type: "text", text: "{}" }) =>
  Response.json({
    id: "msg",
    type: "message",
    role: "assistant",
    model: MODELS.default,
    content: [content],
    stop_reason: "end_turn",
    usage: { input_tokens: 10, output_tokens: 5 },
  });
const failure = (status: number, headers: Record<string, string> = {}) =>
  Response.json({ type: "error", error: { type: "x", message: "x" } }, { status, headers });
type Step = () => Response;
const offline: Step = () => {
  throw new TypeError("fetch failed");
};

function client(steps: readonly Step[]) {
  /** Instante de cada requisição, contado do início. */
  const sentAt: number[] = [];
  const start = Date.now();
  const llm = createAnthropicLlmClient("chave-de-teste", {
    fetch: async () => {
      const step = steps[sentAt.length];
      sentAt.push(Date.now() - start);
      if (!step) throw new Error("requisição a mais");
      return step();
    },
  });
  return { llm, sentAt };
}

/** Roda até o fim, adiantando o relógio; o erro vira valor para não escapar da espera. */
async function finish<T>(run: Promise<T>) {
  const settled = run.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  await vi.runAllTimersAsync();
  return settled;
}

const calls: Record<string, (llm: LlmClient, may?: () => Promise<boolean>) => Promise<unknown>> = {
  complete: (llm, may) =>
    llm.complete({
      model: MODELS.default,
      schema: z.object({}),
      system: [],
      messages: [{ role: "user", text: "oi" }],
      ...(may ? { mayCallAgain: may } : {}),
    }),
  chooseTool: (llm, may) =>
    llm.chooseTool({
      model: MODELS.default,
      system: [],
      messages: [{ role: "user", text: "oi" }],
      tools: [],
      ...(may ? { mayCallAgain: may } : {}),
    }),
};

beforeEach(() => {
  vi.useFakeTimers();
  // Sem o sorteio, a espera do SDK é exata: 500 ms e depois 1 s.
  vi.spyOn(Math, "random").mockReturnValue(0);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe.each(Object.keys(calls))("R18 I4 repetições do SDK em %s", (name) => {
  const call = calls[name] as (typeof calls)[string];

  it.each<[string, Step]>([
    ["429", () => failure(429)],
    ["529", () => failure(529)],
    ["queda de rede", offline],
  ])("%s e permissão negada: nenhuma repetição sai", async (_, step) => {
    const { llm, sentAt } = client([step, () => answer()]);
    const may = vi.fn(async () => false);
    const result = await finish(call(llm, may));
    expect(result).toMatchObject({ error: { name: "LlmCallDeniedError" } });
    expect(sentAt).toHaveLength(1);
    expect(may).toHaveBeenCalledTimes(1);
  });

  it("a permissão é consultada depois da espera, junto da repetição", async () => {
    const { llm, sentAt } = client([() => failure(529), offline, () => answer()]);
    const start = Date.now();
    const askedAt: number[] = [];
    const result = await finish(
      call(llm, async () => {
        askedAt.push(Date.now() - start);
        return true;
      }),
    );
    expect(result).toHaveProperty("value");
    expect(sentAt).toEqual([0, 500, 1500]);
    expect(askedAt).toEqual([500, 1500]);
  });

  it("negada só na segunda repetição: a primeira saiu", async () => {
    const { llm, sentAt } = client([() => failure(500), () => failure(500), () => answer()]);
    let asked = 0;
    const result = await finish(call(llm, async () => ++asked === 1));
    expect(result).toMatchObject({ error: { name: "LlmCallDeniedError" } });
    expect(sentAt).toHaveLength(2);
  });

  it.each([
    ["com a permissão", async () => true],
    ["sem ela", undefined],
  ] as const)("%s: respeita retry-after, o limite e o que não se repete", async (_, may) => {
    const waited = client([() => failure(429, { "retry-after": "7" }), () => answer()]);
    expect(await finish(call(waited.llm, may))).toHaveProperty("value");
    expect(waited.sentAt).toEqual([0, 7000]);

    const down = client([() => failure(503), () => failure(503), () => failure(503)]);
    expect(await finish(call(down.llm, may))).toMatchObject({ error: { status: 503 } });
    expect(down.sentAt).toEqual([0, 500, 1500]);

    const cut = client([offline, offline, offline]);
    const lost = await finish(call(cut.llm, may));
    expect((lost as { error: Error }).error.constructor.name).toBe("APIConnectionError");
    expect(cut.sentAt).toHaveLength(3);

    const invalid = client([() => failure(400)]);
    expect(await finish(call(invalid.llm, may))).toMatchObject({ error: { status: 400 } });
    expect(invalid.sentAt).toHaveLength(1);
  });

  it("falha da própria consulta sobe como veio, mesmo parecendo falha de rede", async () => {
    const { llm, sentAt } = client([() => failure(529), () => answer()]);
    const broken = new Error("banco: timed out");
    const may = vi.fn(async () => {
      throw broken;
    });
    expect(await finish(call(llm, may))).toEqual({ error: broken });
    expect(sentAt).toHaveLength(1);
    expect(may).toHaveBeenCalledTimes(1);
  });

  it("resposta de primeira: a permissão nem é consultada", async () => {
    const { llm } = client([() => answer()]);
    const may = vi.fn(async () => false);
    expect(await finish(call(llm, may))).toHaveProperty("value");
    expect(may).not.toHaveBeenCalled();
  });
});

interface Input {
  readonly mayCallAgain?: () => Promise<boolean>;
  readonly onUsage: (record: unknown) => void;
}
const adapters: Record<string, (llm: LlmClient, input: Input) => Promise<unknown>> = {
  extrator: (llm, input) =>
    createClaudeEntryExtractor({ llm, models: MODELS }).extract({
      ...input,
      text: "gelo 50",
      today: "2026-12-10",
      context: { units: [], categories: [], paymentMethods: [], suppliers: [] },
    }),
  corretor: (llm, input) =>
    createClaudeCorrectionExtractor({ llm, models: MODELS }).extract({
      ...input,
      text: "foi 400",
      entries: [],
      today: "2026-12-10",
    }),
  categorizador: (llm, input) =>
    createClaudeItemCategorizer({ llm, model: MODELS.default }).categorize({
      ...input,
      kind: "expense",
      items: [{ description: "Gelo", ncm: null }],
      categories: ["Bebidas"],
    }),
  interpretador: (llm, input) =>
    createClaudeQueryInterpreter({ llm, model: MODELS.default }).interpret({
      ...input,
      text: "quanto vendi?",
      units: [],
      today: "2026-12-10",
    }),
};

describe.each(Object.keys(adapters))("R18 I4 %s", (name) => {
  const run = adapters[name] as (typeof adapters)[string];

  it("negado na repetição da primeira chamada: erro próprio, sem uso inventado", async () => {
    const { llm, sentAt } = client([() => failure(529), () => answer()]);
    const usage: unknown[] = [];
    const may = vi.fn(async () => false);
    const result = await finish(
      run(llm, { mayCallAgain: may, onUsage: (record) => usage.push(record) }),
    );
    expect(result).toEqual({ value: DENIED });
    expect(sentAt).toHaveLength(1);
    expect(may).toHaveBeenCalledTimes(1);
    expect(usage).toEqual([]);
  });

  it("permitido: a falha passageira é repetida e só a resposta é medida", async () => {
    const { llm, sentAt } = client([
      () => failure(529),
      () => answer({ type: "text", text: "lixo" }),
      () => answer({ type: "text", text: "lixo" }),
    ]);
    const usage: unknown[] = [];
    const result = await finish(
      run(llm, { mayCallAgain: async () => true, onUsage: (record) => usage.push(record) }),
    );
    expect(result).toHaveProperty("value");
    expect(usage).toHaveLength(sentAt.length - 1);
  });
});

describe.each(["extrator", "corretor"])("R18 I4 %s, segunda chamada", (name) => {
  it("negada na repetição: mede só a primeira", async () => {
    const { llm, sentAt } = client([
      () => answer({ type: "text", text: "lixo" }),
      () => failure(529),
      () => answer(),
    ]);
    const usage: unknown[] = [];
    let asked = 0;
    const result = await finish(
      (adapters[name] as (typeof adapters)[string])(llm, {
        mayCallAgain: async () => ++asked === 1,
        onUsage: (record) => usage.push(record),
      }),
    );
    expect(result).toEqual({ value: DENIED });
    expect(sentAt).toHaveLength(2);
    expect(usage).toHaveLength(1);
  });
});
