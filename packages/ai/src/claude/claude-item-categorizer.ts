import { err, type ItemCategorizer, normalizeName, ok } from "@app/core";
import { z } from "zod";
import { buildCategorizationSystem, buildCategorizationUserText } from "../categorization/prompt";
import { llmUsageRecord } from "../pricing";
import { deniedAsResult, type LlmClient } from "./llm-client";

/** Itens por chamada: lotes maiores estouram o limite de saída. */
export const CATEGORIZATION_BATCH_SIZE = 100;

export const ItemCategorizationSchema = z.object({
  results: z.array(z.object({ index: z.number().int(), category: z.string().nullable() })),
});

export interface ClaudeItemCategorizerDeps {
  readonly llm: LlmClient;
  readonly model: string;
}

/**
 * Categoriza itens em lotes de 100 (Haiku, saída estruturada). Nome fora da lista vira `null`
 * (o sistema confere, a IA só sugere). Falha em qualquer lote: `categorization_failed`, e quem
 * chama trata todos como sem categoria. `mayCallAgain`, quando houver, é consultada antes de cada
 * lote seguinte; negada, nada parcial é devolvido.
 */
export function createClaudeItemCategorizer(deps: ClaudeItemCategorizerDeps): ItemCategorizer {
  return {
    categorize: (input) =>
      deniedAsResult<Awaited<ReturnType<ItemCategorizer["categorize"]>>>(async () => {
        const byName = new Map(input.categories.map((name) => [normalizeName(name), name]));
        const answers: (string | null)[] = input.items.map(() => null);
        const system = buildCategorizationSystem();

        for (let start = 0; start < input.items.length; start += CATEGORIZATION_BATCH_SIZE) {
          const batch = input.items.slice(start, start + CATEGORIZATION_BATCH_SIZE);
          const text = buildCategorizationUserText({
            kind: input.kind,
            categories: input.categories,
            items: batch.map((item, offset) => ({ index: offset + 1, ...item })),
          });
          if (start > 0 && input.mayCallAgain && !(await input.mayCallAgain())) {
            return err({ code: "ai_call_denied" });
          }
          const response = await deps.llm.complete({
            model: deps.model,
            schema: ItemCategorizationSchema,
            system,
            messages: [{ role: "user", text }],
            ...(input.mayCallAgain ? { mayCallAgain: input.mayCallAgain } : {}),
          });
          input.onUsage?.(llmUsageRecord(deps.model, response.usage));
          if (response.stopReason === "refusal" || response.stopReason === "max_tokens") {
            return err({ code: "categorization_failed" });
          }
          let parsed: z.infer<typeof ItemCategorizationSchema>;
          try {
            const result = ItemCategorizationSchema.safeParse(JSON.parse(response.text ?? ""));
            if (!result.success) return err({ code: "categorization_failed" });
            parsed = result.data;
          } catch {
            return err({ code: "categorization_failed" });
          }
          for (const { index, category } of parsed.results) {
            if (index < 1 || index > batch.length || category === null) continue;
            answers[start + index - 1] = byName.get(normalizeName(category)) ?? null;
          }
        }
        return ok(answers);
      }),
  };
}
