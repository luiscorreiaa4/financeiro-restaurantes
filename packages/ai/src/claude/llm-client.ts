import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";
import type { PromptBlock } from "../extraction/prompt";
import type { TokenUsage } from "../pricing";

/** Fronteira fina sobre o SDK: o extrator só conhece isto, então os testes injetam respostas. */
export interface LlmMessage {
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly image?: { readonly bytes: Uint8Array; readonly contentType: string };
}

export interface LlmRequest {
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
  /** Uso estrito: a API garante nome e entrada conforme o schema (a validação completa segue no Zod). */
  readonly strict?: boolean;
}

export interface LlmToolRequest {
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

/** Limites que o schema estrito da API não aceita; o Zod do chamador continua validando-os. */
const UNSUPPORTED_KEYWORDS = new Set([
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
  "format",
  "pattern",
]);

/** Tira as palavras-chave sem suporte e garante `additionalProperties: false` em todo objeto. */
function toStrictJson(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(toStrictJson);
  if (typeof node !== "object" || node === null) return node;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (UNSUPPORTED_KEYWORDS.has(key)) continue;
    if (key === "properties" && typeof value === "object" && value !== null) {
      // Os nomes dos campos não são palavras-chave: só os schemas de cada campo são limpos.
      out[key] = Object.fromEntries(
        Object.entries(value).map(([name, field]) => [name, toStrictJson(field)]),
      );
      continue;
    }
    out[key] = toStrictJson(value);
  }
  if (out.type === "object") out.additionalProperties = false;
  return out;
}

export function toInputSchema(schema: z.ZodType): Anthropic.Tool.InputSchema {
  const { $schema: _ignored, ...json } = z.toJSONSchema(schema) as Record<string, unknown>;
  return toStrictJson(json) as Anthropic.Tool.InputSchema;
}

/**
 * Adaptador da API da Anthropic: saída estruturada (`output_config.format`, D1), `effort` baixo,
 * sem `temperature` (os modelos novos recusam) e cache no fim do bloco estável do system.
 */
export function createAnthropicLlmClient(apiKey: string): LlmClient {
  const client = new Anthropic({ apiKey });
  return {
    async complete(request) {
      const response = await client.messages.create({
        model: request.model,
        max_tokens: MAX_TOKENS,
        system: toSystem(request.system),
        messages: toMessages(request.messages),
        output_config: { effort: "low", format: zodOutputFormat(request.schema) },
      });
      const block = response.content.find((item) => item.type === "text");
      return {
        stopReason: response.stop_reason,
        text: block?.type === "text" ? block.text : null,
        usage: toUsage(response.usage),
      };
    },
    async chooseTool(request) {
      const response = await client.messages.create({
        model: request.model,
        max_tokens: MAX_TOKENS,
        system: toSystem(request.system),
        messages: toMessages(request.messages),
        tools: request.tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          input_schema: toInputSchema(tool.schema),
          ...(tool.strict === undefined ? {} : { strict: tool.strict }),
        })),
        tool_choice: { type: "auto" },
        output_config: { effort: "low" },
      });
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
