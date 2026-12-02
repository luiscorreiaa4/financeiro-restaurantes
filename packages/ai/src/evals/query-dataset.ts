import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { normalizeName, WhatsappQuerySchema } from "@app/core";
import { z } from "zod";
import { EVAL_CONTEXT } from "./context";

/** Caso do interpretador de consultas (E12a): a mensagem e a consulta que a IA deve escolher. */
export const QueryEvalCaseSchema = z.object({
  id: z.string().min(1),
  text: z.string().min(1),
  expected: WhatsappQuerySchema,
});
export type QueryEvalCase = z.infer<typeof QueryEvalCaseSchema>;

const knownUnits = new Set(EVAL_CONTEXT.units.map(normalizeName));

export function parseQueryDataset(content: string): QueryEvalCase[] {
  const cases = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"))
    .map((line, index) => {
      const parsed = QueryEvalCaseSchema.safeParse(JSON.parse(line));
      if (!parsed.success) {
        throw new Error(
          `query-dataset.jsonl, caso ${index + 1}: ${parsed.error.issues[0]?.message}`,
        );
      }
      const { unit } = parsed.data.expected;
      if (unit.kind === "named" && !knownUnits.has(normalizeName(unit.name))) {
        throw new Error(`query-dataset.jsonl, caso ${index + 1}: unidade fora de EVAL_CONTEXT`);
      }
      return parsed.data;
    });
  const ids = new Set<string>();
  for (const queryCase of cases) {
    if (ids.has(queryCase.id)) throw new Error(`query-dataset.jsonl: id repetido ${queryCase.id}`);
    ids.add(queryCase.id);
  }
  return cases;
}

export const QUERY_DATASET_PATH = fileURLToPath(new URL("./query-dataset.jsonl", import.meta.url));

export function loadQueryDataset(path: string = QUERY_DATASET_PATH): QueryEvalCase[] {
  return parseQueryDataset(readFileSync(path, "utf8"));
}
