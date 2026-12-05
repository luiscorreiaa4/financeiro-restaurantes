import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { EVAL_CONTEXT } from "./context";

/** Caso do classificador de itens (E14a): a descrição e a categoria esperada (null = abster-se). */
export const ItemEvalCaseSchema = z.object({
  id: z.string().min(1),
  description: z.string().min(1),
  ncm: z.string().nullable(),
  expected: z.string().nullable(),
});
export type ItemEvalCase = z.infer<typeof ItemEvalCaseSchema>;

export function parseItemDataset(content: string): ItemEvalCase[] {
  return content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"))
    .map((line, index) => {
      const parsed = ItemEvalCaseSchema.safeParse(JSON.parse(line));
      if (!parsed.success) {
        throw new Error(
          `item-dataset.jsonl, caso ${index + 1}: ${parsed.error.issues[0]?.message}`,
        );
      }
      const { expected } = parsed.data;
      if (expected !== null && !EVAL_CONTEXT.categories.includes(expected)) {
        throw new Error(
          `item-dataset.jsonl, caso ${index + 1}: categoria "${expected}" não existe`,
        );
      }
      return parsed.data;
    });
}

export function loadItemDataset(): ItemEvalCase[] {
  return parseItemDataset(
    readFileSync(fileURLToPath(new URL("./item-dataset.jsonl", import.meta.url)), "utf8"),
  );
}
