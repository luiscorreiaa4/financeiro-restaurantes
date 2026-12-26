import Anthropic, { type Middleware } from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { type AiCallDenied, type Err, err } from "@app/core";
import { z } from "zod";
import type { PromptBlock } from "../extraction/prompt";
import type { TokenUsage } from "../pricing";

/** Fronteira fina sobre o SDK: o extrator só conhece isto, então os testes injetam respostas. */
export interface LlmMessage {
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly image?: { readonly bytes: Uint8Array; readonly contentType: string };
}

/**
 * O SDK repete sozinho em falha passageira (rede, 408, 409, 429, 5xx). Com `mayCallAgain`, cada
 * repetição só sai se ela deixar; negada, a chamada termina em `LlmCallDeniedError`. Nunca é
 * consultada antes da primeira tentativa. Sem ela, o SDK repete sem perguntar.
 */
interface RepeatableRequest {
  readonly mayCallAgain?: () => Promise<boolean>;
}

export interface LlmRequest extends RepeatableRequest {
  readonly model: string;
  /** Schema da saída estruturada (D1). */
  readonly schema: z.ZodType;
  readonly system: readonly PromptBlock[];
  readonly messages: readonly LlmMessage[];
}

export interface LlmResponse {
  /** `end_turn`, `max_tokens`, `refusal`... como veio da API. */
  readonly stopReason: string | null;
  /** Texto da resposta (o JSON da saída estruturada); nulo se não veio bloco de texto. */
  readonly text: string | null;
  readonly usage: TokenUsage;
}

export interface LlmToolDefinition {
  readonly name: string;
  readonly description: string;
  /** Schema Zod da entrada; precisa ser um objeto. */
  readonly schema: z.ZodType;
}

export interface LlmToolRequest extends RepeatableRequest {
  readonly model: string;
  readonly system: readonly PromptBlock[];
  readonly messages: readonly LlmMessage[];
  readonly tools: readonly LlmToolDefinition[];
}

export interface LlmToolResponse {
  readonly stopReason: string | null;
  /** Ferramenta escolhida; nulo se o modelo não chamou nenhuma. */
  readonly toolName: string | null;
  readonly input: unknown;
  readonly usage: TokenUsage;
}

export interface LlmClient {
  complete(request: LlmRequest): Promise<LlmResponse>;
  /** O modelo escolhe uma das ferramentas (`tool_choice: auto`); a entrada volta sem validar. */
  chooseTool(request: LlmToolRequest): Promise<LlmToolResponse>;
}

/** `mayCallAgain` negou a repetição de uma tentativa que falhou. */
export class LlmCallDeniedError extends Error {
  constructor() {
    super("repetição da chamada de IA negada");
    this.name = "LlmCallDeniedError";
  }
}

/** Para os adaptadores: a repetição negada no cliente vira o mesmo erro da segunda chamada negada. */
export async function deniedAsResult<R>(run: () => Promise<R>): Promise<R | Err<AiCallDenied>> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof LlmCallDeniedError) return err({ code: "ai_call_denied" });
    throw error;
  }
}

/** Folgado de propósito: o pensamento adaptativo também conta para o limite. */
const MAX_TOKENS = 8000;

type ImageMediaType = "image/jpeg" | "image/png" | "image/gif" | "image/webp";
const IMAGE_TYPES: readonly string[] = ["image/jpeg", "image/png", "image/gif", "image/webp"];

function toContent(message: LlmMessage): Anthropic.MessageParam["content"] {
  if (message.image === undefined) return message.text;
  if (!IMAGE_TYPES.includes(message.image.contentType)) {
    throw new Error(`tipo de imagem não suportado pela IA: ${message.image.contentType}`);
  }
  return [
    {
      type: "image",
      source: {
        type: "base64",
        media_type: message.image.contentType as ImageMediaType,
        data: Buffer.from(message.image.bytes).toString("base64"),
      },
    },
    { type: "text", text: message.text },
  ];
}

function toSystem(blocks: readonly PromptBlock[]): Anthropic.TextBlockParam[] {
  return blocks.map((block) => ({
    type: "text" as const,
    text: block.text,
    ...(block.cache ? { cache_control: { type: "ephemeral" as const } } : {}),
  }));
}

function toMessages(messages: readonly LlmMessage[]): Anthropic.MessageParam[] {
  return messages.map((message) => ({ role: message.role, content: toContent(message) }));
}

function toUsage(usage: Anthropic.Usage): TokenUsage {
  return {
    inputTokens: usage.input_tokens,
    outputTokens: usage.output_tokens,
    cacheReadTokens: usage.cache_read_input_tokens ?? 0,
    cacheWriteTokens: usage.cache_creation_input_tokens ?? 0,
  };
}

/**
 * Fecha todo objeto com `additionalProperties: false` e mantém o resto do JSON Schema do Zod como
 * está: as dicas (`format`, `minimum`, `maxLength`...) continuam chegando ao modelo. Sem `strict`
 * nas ferramentas, a API aceita essas palavras-chave.
 */
function closeObjects(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(closeObjects);
  if (typeof node !== "object" || node === null) return node;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === "properties" && typeof value === "object" && value !== null) {
      // Os nomes dos campos não são palavras-chave: só os schemas de cada campo são percorridos.
      out[key] = Object.fromEntries(
        Object.entries(value).map(([name, field]) => [name, closeObjects(field)]),
      );
      continue;
    }
    out[key] = closeObjects(value);
  }
  if (out.type === "object") out.additionalProperties = false;
  return out;
}

export function toInputSchema(schema: z.ZodType): Anthropic.Tool.InputSchema {
  const { $schema: _ignored, ...json } = z.toJSONSchema(schema) as Record<string, unknown>;
  return closeObjects(json) as Anthropic.Tool.InputSchema;
}

/**
 * Adaptador da API da Anthropic: saída estruturada (`output_config.format`, D1), `effort` baixo,
 * sem `temperature` (os modelos novos recusam) e cache no fim do bloco estável do system.
 */
export function createAnthropicLlmClient(
  apiKey: string,
  /** Só os testes mudam isto. */
  options: { readonly fetch?: typeof fetch } = {},
): LlmClient {
  const client = new Anthropic({ apiKey, ...options });
  /**
   * O middleware roda em cada tentativa, dentro do laço do SDK e depois da espera: a consulta fica
   * junto do envio, e o limite, a espera e o `retry-after` continuam sendo os do SDK.
   */
  const create = async (
    params: Anthropic.MessageCreateParamsNonStreaming,
    mayCallAgain: RepeatableRequest["mayCallAgain"],
  ) => {
    if (!mayCallAgain) return client.messages.create(params);
    let attempts = 0;
    let stopped: { readonly error: unknown } | undefined;
    const askBeforeRepeating: Middleware = async (request, next) => {
      attempts += 1;
      if (attempts > 1) {
        try {
          if (!(await mayCallAgain())) throw new LlmCallDeniedError();
        } catch (error) {
          // O SDK repetiria um erro da consulta com cara de rede: sai o neutro e o original volta
          // abaixo.
          stopped = { error };
          throw new LlmCallDeniedError();
        }
      }
      return next(request);
    };
    try {
      return await client.messages.create(params, { middleware: [askBeforeRepeating] });
    } catch (error) {
      throw stopped ? stopped.error : error;
    }
  };
  return {
    async complete(request) {
      const response = await create(
        {
          model: request.model,
          max_tokens: MAX_TOKENS,
          system: toSystem(request.system),
          messages: toMessages(request.messages),
          output_config: { effort: "low", format: zodOutputFormat(request.schema) },
        },
        request.mayCallAgain,
      );
      const block = response.content.find((item) => item.type === "text");
      return {
        stopReason: response.stop_reason,
        text: block?.type === "text" ? block.text : null,
        usage: toUsage(response.usage),
      };
    },
    async chooseTool(request) {
      const response = await create(
        {
          model: request.model,
          max_tokens: MAX_TOKENS,
          system: toSystem(request.system),
          messages: toMessages(request.messages),
          tools: request.tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            input_schema: toInputSchema(tool.schema),
          })),
          tool_choice: { type: "auto" },
          output_config: { effort: "low" },
        },
        request.mayCallAgain,
      );
      const block = response.content.find((item) => item.type === "tool_use");
      return {
        stopReason: response.stop_reason,
        toolName: block?.type === "tool_use" ? block.name : null,
        input: block?.type === "tool_use" ? block.input : null,
        usage: toUsage(response.usage),
      };
    },
  };
}
