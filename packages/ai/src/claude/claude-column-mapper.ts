import { type ColumnMapper, type ColumnMapping, ColumnMappingSchema, err, ok } from "@app/core";
import { buildMappingSystem, buildMappingUserText } from "../mapping/prompt";
import { llmUsageRecord } from "../pricing";
import type { LlmClient } from "./llm-client";

export interface ClaudeColumnMapperDeps {
  readonly llm: LlmClient;
  readonly model: string;
}

function parseMapping(text: string | null, columns: number): ColumnMapping | null {
  let json: unknown;
  try {
    json = JSON.parse(text ?? "");
  } catch {
    return null;
  }
  const parsed = ColumnMappingSchema.safeParse(json);
  if (!parsed.success) return null;
  const outside = Object.values(parsed.data.columns).some(
    (index) => index !== null && index >= columns,
  );
  // A linha do cabeçalho é a que o sistema mandou; o modelo não a conhece.
  return outside ? null : { ...parsed.data, headerRow: 0 };
}

/**
 * Sugere o mapeamento das colunas (RF35.R2; Haiku, saída estruturada). Qualquer falha, inclusive
 * da chamada, vira `mapping_failed`: a pessoa mapeia à mão e a importação não fica presa.
 */
export function createClaudeColumnMapper(deps: ClaudeColumnMapperDeps): ColumnMapper {
  return {
    async suggest(input) {
      try {
        const response = await deps.llm.complete({
          model: deps.model,
          schema: ColumnMappingSchema,
          system: buildMappingSystem(),
          messages: [{ role: "user", text: buildMappingUserText(input) }],
        });
        input.onUsage?.(llmUsageRecord(deps.model, response.usage));
        if (response.stopReason === "refusal" || response.stopReason === "max_tokens") {
          return err({ code: "mapping_failed" });
        }
        const mapping = parseMapping(response.text, input.header.length);
        return mapping ? ok(mapping) : err({ code: "mapping_failed" });
      } catch {
        return err({ code: "mapping_failed" });
      }
    },
  };
}
