import {
  type AiUsageRecord,
  type ColumnMapper,
  type ColumnMapping,
  type CorrectionExtractor,
  type CorrectionResult,
  type EntryExtractor,
  type ExtractionResult,
  err,
  fail,
  type ItemCategorizer,
  ok,
  type QueryInterpreter,
  type Transcriber,
  type WhatsappQuery,
} from "@app/core";
import type {
  LlmClient,
  LlmRequest,
  LlmResponse,
  LlmToolRequest,
  LlmToolResponse,
} from "./claude/llm-client";

/** Só para testes e para o chat de desenvolvimento sem crédito de IA. */

export const ZERO_USAGE: AiUsageRecord = {
  provider: "fake",
  model: "fake",
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  audioSeconds: 0,
  costUsdMicros: 0,
};

export type ScriptedExtraction =
  | { readonly result: ExtractionResult; readonly usage?: readonly AiUsageRecord[] }
  | { readonly error: "ExtractionInvalid" | "LlmRefused" };

/** Devolve as respostas roteirizadas, uma por chamada, na ordem. Sobra de chamada é erro do teste. */
export function createFakeEntryExtractor(script: readonly ScriptedExtraction[]): EntryExtractor & {
  readonly calls: Array<Parameters<EntryExtractor["extract"]>[0]>;
} {
  const queue = [...script];
  const calls: Array<Parameters<EntryExtractor["extract"]>[0]> = [];
  return {
    calls,
    async extract(input) {
      calls.push(input);
      const next = queue.shift();
      if (next === undefined) throw new Error("FakeEntryExtractor sem resposta roteirizada");
      if ("error" in next) {
        return next.error === "LlmRefused"
          ? err({ code: "LlmRefused" })
          : fail("ExtractionInvalid", { detail: "roteirizado" });
      }
      const usage = next.usage ?? [ZERO_USAGE];
      for (const item of usage) input.onUsage?.(item);
      return ok({ result: next.result, usage });
    },
  };
}

export interface ScriptedLlmResponse extends Partial<LlmResponse> {
  /** Atalho: objeto convertido em JSON no texto. */
  readonly json?: unknown;
}

export interface ScriptedToolResponse extends Partial<LlmToolResponse> {}

const DEFAULT_TOKEN_USAGE = {
  inputTokens: 1000,
  outputTokens: 200,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
};

/**
 * `LlmClient` roteirizado: registra os pedidos para o teste conferir modelo e prefixo.
 * `script` responde `complete`; `toolScript` responde `chooseTool` (ferramenta escolhida e entrada).
 */
export function createFakeLlmClient(
  script: readonly ScriptedLlmResponse[],
  toolScript: readonly ScriptedToolResponse[] = [],
): LlmClient & {
  readonly requests: LlmRequest[];
  readonly toolRequests: LlmToolRequest[];
} {
  const queue = [...script];
  const toolQueue = [...toolScript];
  const requests: LlmRequest[] = [];
  const toolRequests: LlmToolRequest[] = [];
  return {
    requests,
    toolRequests,
    async complete(request) {
      requests.push(request);
      const next = queue.shift();
      if (next === undefined) throw new Error("FakeLlmClient sem resposta roteirizada");
      return {
        stopReason: next.stopReason ?? "end_turn",
        text: next.text ?? (next.json === undefined ? null : JSON.stringify(next.json)),
        usage: next.usage ?? DEFAULT_TOKEN_USAGE,
      };
    },
    async chooseTool(request) {
      toolRequests.push(request);
      const next = toolQueue.shift();
      if (next === undefined) throw new Error("FakeLlmClient sem ferramenta roteirizada");
      return {
        stopReason: next.stopReason ?? (next.toolName === null ? "end_turn" : "tool_use"),
        toolName: next.toolName === undefined ? null : next.toolName,
        input: next.input ?? null,
        usage: next.usage ?? DEFAULT_TOKEN_USAGE,
      };
    },
  };
}

export type ScriptedQuery =
  | { readonly result: { kind: "query"; query: WhatsappQuery } }
  | { readonly result: { kind: "ask"; question: string } }
  | { readonly error: "ExtractionInvalid" | "LlmRefused" };

/** Interpretador de consultas roteirizado, na ordem das chamadas. */
export function createFakeQueryInterpreter(script: readonly ScriptedQuery[]): QueryInterpreter & {
  readonly calls: Array<Parameters<QueryInterpreter["interpret"]>[0]>;
} {
  const queue = [...script];
  const calls: Array<Parameters<QueryInterpreter["interpret"]>[0]> = [];
  return {
    calls,
    async interpret(input) {
      calls.push(input);
      const next = queue.shift();
      if (next === undefined) throw new Error("FakeQueryInterpreter sem resposta roteirizada");
      input.onUsage?.(ZERO_USAGE);
      if ("error" in next) {
        return next.error === "LlmRefused"
          ? err({ code: "LlmRefused" })
          : fail("ExtractionInvalid", { detail: "roteirizado" });
      }
      return ok(next.result);
    },
  };
}

/** Correção roteirizada, na ordem das chamadas. */
export function createFakeCorrectionExtractor(
  script: readonly (CorrectionResult | { readonly error: "ExtractionInvalid" | "LlmRefused" })[],
): CorrectionExtractor & { readonly calls: Array<Parameters<CorrectionExtractor["extract"]>[0]> } {
  const queue = [...script];
  const calls: Array<Parameters<CorrectionExtractor["extract"]>[0]> = [];
  return {
    calls,
    async extract(input) {
      calls.push(input);
      const next = queue.shift();
      if (next === undefined) throw new Error("FakeCorrectionExtractor sem resposta roteirizada");
      if ("error" in next) {
        return next.error === "LlmRefused"
          ? err({ code: "LlmRefused" })
          : fail("ExtractionInvalid", { detail: "roteirizado" });
      }
      input.onUsage?.(ZERO_USAGE);
      return ok({ result: next, usage: [ZERO_USAGE] });
    },
  };
}

/** Transcrição roteirizada: texto ou erro, na ordem das chamadas. */
export function createFakeTranscriber(
  script: readonly (
    | { readonly text: string }
    | { readonly error: "ExtractionInvalid" | "MediaUnavailable" }
  )[],
): Transcriber & { readonly calls: Array<Parameters<Transcriber["transcribe"]>[0]> } {
  const queue = [...script];
  const calls: Array<Parameters<Transcriber["transcribe"]>[0]> = [];
  return {
    calls,
    async transcribe(input) {
      calls.push(input);
      const next = queue.shift();
      if (next === undefined) throw new Error("FakeTranscriber sem resposta roteirizada");
      if ("error" in next) return fail(next.error, { detail: "roteirizado" });
      return ok({
        text: next.text,
        usage: {
          ...ZERO_USAGE,
          provider: "openai",
          model: "gpt-transcribe",
          audioSeconds: Math.ceil(input.audioSeconds),
          costUsdMicros: Math.round(input.audioSeconds * 100),
        },
      });
    },
  };
}

/** Classificador de itens roteirizado: lista de categorias por chamada, ou erro (E14). */
export function createFakeItemCategorizer(
  script: readonly (readonly (string | null)[] | { readonly error: "categorization_failed" })[],
): ItemCategorizer & { readonly calls: Array<Parameters<ItemCategorizer["categorize"]>[0]> } {
  const queue = [...script];
  const calls: Array<Parameters<ItemCategorizer["categorize"]>[0]> = [];
  return {
    calls,
    async categorize(input) {
      calls.push(input);
      const next = queue.shift();
      if (next === undefined) throw new Error("FakeItemCategorizer sem resposta roteirizada");
      input.onUsage?.(ZERO_USAGE);
      if ("error" in next) return err({ code: "categorization_failed" });
      return ok(next);
    },
  };
}

/** Sugeridor de mapeamento roteirizado: um mapeamento por chamada, ou erro (E14b). */
export function createFakeColumnMapper(
  script: readonly (ColumnMapping | { readonly error: "mapping_failed" })[],
): ColumnMapper & { readonly calls: Array<Parameters<ColumnMapper["suggest"]>[0]> } {
  const queue = [...script];
  const calls: Array<Parameters<ColumnMapper["suggest"]>[0]> = [];
  return {
    calls,
    async suggest(input) {
      calls.push(input);
      const next = queue.shift();
      if (next === undefined) throw new Error("FakeColumnMapper sem resposta roteirizada");
      input.onUsage?.(ZERO_USAGE);
      if ("error" in next) return err({ code: "mapping_failed" });
      return ok(next);
    },
  };
}
