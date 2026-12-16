import {
  internalAccountDetailSchema,
  internalAccountListSchema,
  internalAlertListSchema,
  internalHealthSchema,
  internalMeSchema,
  internalUsageSchema,
} from "@app/core/contracts";
import { describe, expect, it } from "vitest";
// @ts-expect-error módulo .mjs sem tipos
import { answerInternal } from "../../e2e/fake-internal.mjs";

// A API falsa do E2E (e2e/fake-internal.mjs) repete o contrato à mão: este teste a mantém fiel a ele.
describe("API falsa do painel interno", () => {
  const ACCOUNT = "0190a100-0000-7000-8000-000000000001";

  it.each([
    ["/api/internal/me", internalMeSchema],
    ["/api/internal/accounts", internalAccountListSchema],
    [`/api/internal/accounts/${ACCOUNT}`, internalAccountDetailSchema],
    ["/api/internal/usage?month=2026-12", internalUsageSchema],
    ["/api/internal/health", internalHealthSchema],
    ["/api/internal/alerts?month=2026-12", internalAlertListSchema],
  ])("%s responde dentro do contrato", (url, schema) => {
    const answer = answerInternal(url, "staff");
    expect(answer.status).toBe(200);
    const parsed = schema.safeParse(answer.body);
    expect(parsed.success ? null : parsed.error.issues).toBeNull();
  });
});
