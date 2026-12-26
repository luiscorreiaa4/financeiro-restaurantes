import {
  type AiUsageRecord,
  err,
  fail,
  ok,
  type QueryInterpreter,
  WhatsappQuerySchema,
} from "@app/core";
import { z } from "zod";
import { llmUsageRecord } from "../pricing";
import {
  buildQuerySystem,
  buildQueryUserText,
  fromToolInput,
  QUERY_TOOLS,
} from "../query/query-prompt";
import { deniedAsResult, type LlmClient } from "./llm-client";

export interface ClaudeQueryInterpreterDeps {
  readonly llm: LlmClient;
  /** O mesmo modelo padrão da extração. */
  readonly model: string;
}

const PERGUNTAR_SCHEMA = z.object({ question: z.string().trim().min(1).max(300) });
const QUERY_BY_TOOL = {
  resumo: "summary",
  meus_lancamentos: "my_entries",
  por_categoria: "by_category",
  por_fornecedor: "by_supplier",
  por_forma_pagamento: "by_payment_method",
  por_canal: "by_sales_channel",
  evolucao: "evolution",
  preco_insumo: "item_price",
} as const;
type QueryTool = keyof typeof QUERY_BY_TOOL;
const isQueryTool = (tool: string | null): tool is QueryTool =>
  tool !== null && Object.hasOwn(QUERY_BY_TOOL, tool);

/**
 * Interpretador de consultas do WhatsApp (E12a). Uma chamada, sem nova tentativa nem escalada:
 * entrada inválida vira `ExtractionInvalid` ("não entendi"). Cada chamada gera um registro de uso.
 * Só a repetição do SDK em falha passageira consulta `mayCallAgain`, quando houver.
 */
export function createClaudeQueryInterpreter(deps: ClaudeQueryInterpreterDeps): QueryInterpreter {
  return {
    interpret: (input) =>
      deniedAsResult<Awaited<ReturnType<QueryInterpreter["interpret"]>>>(async () => {
        const response = await deps.llm.chooseTool({
          model: deps.model,
          system: buildQuerySystem(),
          messages: [
            {
              role: "user",
              text: buildQueryUserText({
                today: input.today,
                units: input.units,
                text: input.text,
              }),
            },
          ],
          tools: QUERY_TOOLS,
          ...(input.mayCallAgain ? { mayCallAgain: input.mayCallAgain } : {}),
        });
        const record: AiUsageRecord = llmUsageRecord(deps.model, response.usage);
        input.onUsage?.(record);

        if (response.stopReason === "refusal") return err({ code: "LlmRefused" });
        if (response.stopReason === "max_tokens") {
          return fail("ExtractionInvalid", { detail: "max_tokens" });
        }
        const tool = response.toolName;
        if (tool === "perguntar") {
          const parsed = PERGUNTAR_SCHEMA.safeParse(response.input);
          if (!parsed.success) return fail("ExtractionInvalid", { detail: "schema:perguntar" });
          return ok({ kind: "ask" as const, question: parsed.data.question });
        }
        if (isQueryTool(tool)) {
          const parsed = WhatsappQuerySchema.safeParse({
            ...fromToolInput(response.input),
            query: QUERY_BY_TOOL[tool],
          });
          if (!parsed.success) {
            const paths = [...new Set(parsed.error.issues.map((i) => i.path.join(".") || "raiz"))];
            return fail("ExtractionInvalid", { detail: `schema:${paths.slice(0, 5).join(",")}` });
          }
          return ok({ kind: "query" as const, query: parsed.data });
        }
        return fail("ExtractionInvalid", { detail: "sem_ferramenta" });
      }),
  };
}
