import { describe, expect, it } from "vitest";
import {
  internalAccountDetailSchema,
  internalAccountListQuerySchema,
  internalAccountListSchema,
  internalAlertListSchema,
  internalErrorCodeSchema,
  internalHealthSchema,
  internalMeSchema,
  internalMonthQuerySchema,
  internalUsageSchema,
} from "./internal";

const ID = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
const AT = "2026-12-16T12:00:00.000Z";
const tenant = { id: ID, name: "Cantina" };

const account = {
  id: ID,
  name: "Cantina",
  plan: "trial",
  status: "active",
  createdAt: AT,
  unitCount: 1,
  activeUserCount: 2,
  lastEntryAt: null,
  hasAlert: false,
};
const unit = { id: ID, name: "Centro", status: "active" };
const member = { userId: ID, name: "Ana", email: null, role: "owner", status: "active" };
const detail = {
  ...account,
  cnpj: null,
  trialStartedAt: AT,
  trialEndsAt: AT,
  units: [unit],
  members: [member],
};
const usageItem = {
  tenant,
  llmCostUsdMicros: 0,
  transcriptionCostUsdMicros: 0,
  totalCostUsdMicros: 0,
  processedMessages: 0,
  averageCostPerMessageUsdMicros: null,
  queriesUsed: 0,
  queriesQuota: 300,
  queriesRatioPermille: null,
};
const totals = {
  llmCostUsdMicros: 0,
  transcriptionCostUsdMicros: 0,
  totalCostUsdMicros: 0,
  processedMessages: 0,
  averageCostPerMessageUsdMicros: null,
};
const usage = { month: "2026-12", items: [usageItem], totals };
const failure = { receivedAt: AT, type: "audio", tenant: null, errorCode: "Error:ETIMEDOUT" };
const sendFailure = {
  occurredAt: AT,
  tenant: null,
  errorCode: 130497,
  errorTitle: "Restricted country",
};
const health = {
  queuedCount: 0,
  averageProcessingMs: null,
  failures: [failure],
  sendFailures: [sendFailure],
};
const alert = {
  id: ID,
  tenant,
  kind: "monthly_cost",
  valueUsdMicros: 5_000_001,
  thresholdUsdMicros: 5_000_000,
  createdAt: AT,
};

const accepts = (schema: { safeParse(v: unknown): { success: boolean } }, value: unknown) =>
  schema.safeParse(value).success;

describe("contrato do painel interno (RF38)", () => {
  it("aceita as respostas válidas", () => {
    expect(accepts(internalMeSchema, { email: "luis@x.com" })).toBe(true);
    expect(accepts(internalAccountListSchema, { items: [account], nextCursor: null })).toBe(true);
    expect(accepts(internalAccountDetailSchema, detail)).toBe(true);
    expect(accepts(internalUsageSchema, usage)).toBe(true);
    expect(accepts(internalHealthSchema, health)).toBe(true);
    expect(accepts(internalAlertListSchema, { month: "2026-12", items: [alert] })).toBe(true);
  });

  it("recusa campo extra em todos os níveis", () => {
    const extra = { extra: 1 };
    const cases: [{ safeParse(v: unknown): { success: boolean } }, unknown][] = [
      [internalMeSchema, { email: "luis@x.com", ...extra }],
      [internalAccountListSchema, { items: [], nextCursor: null, ...extra }],
      [internalAccountListSchema, { items: [{ ...account, ...extra }], nextCursor: null }],
      [internalAccountDetailSchema, { ...detail, ...extra }],
      [internalAccountDetailSchema, { ...detail, units: [{ ...unit, ...extra }] }],
      [internalAccountDetailSchema, { ...detail, members: [{ ...member, ...extra }] }],
      [internalUsageSchema, { ...usage, items: [{ ...usageItem, ...extra }] }],
      [internalUsageSchema, { ...usage, totals: { ...totals, ...extra } }],
      [
        internalUsageSchema,
        { ...usage, items: [{ ...usageItem, tenant: { ...tenant, ...extra } }] },
      ],
      [internalHealthSchema, { ...health, ...extra }],
      [internalAlertListSchema, { month: "2026-12", items: [{ ...alert, ...extra }] }],
    ];
    for (const [schema, value] of cases) expect(accepts(schema, value)).toBe(false);
  });

  it("falha de mensagem e de envio não carregam conteúdo (RF38.R2, CA01)", () => {
    for (const field of ["text", "transcription", "mediaKey", "raw", "waId"]) {
      const withContent = { ...health, failures: [{ ...failure, [field]: "segredo" }] };
      expect(accepts(internalHealthSchema, withContent), field).toBe(false);
    }
    for (const field of ["errorDetail", "recipientId", "raw"]) {
      const withContent = { ...health, sendFailures: [{ ...sendFailure, [field]: "segredo" }] };
      expect(accepts(internalHealthSchema, withContent), field).toBe(false);
    }
  });

  it("dinheiro é inteiro de micro-dólar, nunca negativo nem fracionado", () => {
    for (const bad of [0.5, -1]) {
      const value = { ...usage, items: [{ ...usageItem, totalCostUsdMicros: bad }] };
      expect(accepts(internalUsageSchema, value)).toBe(false);
    }
  });

  it("mês é AAAA-MM existente", () => {
    expect(accepts(internalMonthQuerySchema, { month: "2026-12" })).toBe(true);
    for (const month of ["2026-13", "2026-1", "2026-12-01", undefined]) {
      expect(accepts(internalMonthQuerySchema, { month }), String(month)).toBe(false);
    }
  });

  it("consulta da lista de contas: limite padrão, teto e parâmetro desconhecido", () => {
    expect(internalAccountListQuerySchema.parse({})).toEqual({ limit: 50 });
    expect(internalAccountListQuerySchema.parse({ q: " 1234 ", limit: "10" })).toEqual({
      q: "1234",
      limit: 10,
    });
    expect(accepts(internalAccountListQuerySchema, { limit: "101" })).toBe(false);
    expect(accepts(internalAccountListQuerySchema, { q: " " })).toBe(false);
    expect(accepts(internalAccountListQuerySchema, { outro: "1" })).toBe(false);
  });

  it("códigos de erro", () => {
    expect(internalErrorCodeSchema.options).toEqual([
      "forbidden",
      "internal_second_factor_required",
      "not_found",
      "invalid_request",
    ]);
  });

  it("consumo da cota vem calculado do servidor, em milésimos", () => {
    const withRatio = (queriesRatioPermille: unknown) => ({
      ...usage,
      items: [{ ...usageItem, queriesRatioPermille }],
    });
    for (const ok of [null, 0, 800, 1200]) {
      expect(accepts(internalUsageSchema, withRatio(ok)), String(ok)).toBe(true);
    }
    for (const bad of [-1, 0.5, undefined]) {
      expect(accepts(internalUsageSchema, withRatio(bad)), String(bad)).toBe(false);
    }
  });

  it("falha de envio diz quando e de qual empresa", () => {
    const withSend = (changes: Record<string, unknown>) => ({
      ...health,
      sendFailures: [{ ...sendFailure, ...changes }],
    });
    expect(accepts(internalHealthSchema, withSend({ tenant }))).toBe(true);
    expect(accepts(internalHealthSchema, withSend({ occurredAt: null }))).toBe(false);
    expect(accepts(internalHealthSchema, withSend({ occurredAt: undefined }))).toBe(false);
    expect(accepts(internalHealthSchema, withSend({ tenant: undefined }))).toBe(false);
  });

  it("código de erro do processamento aceita só código curto, nunca texto livre", () => {
    const withCode = (errorCode: unknown) => ({
      ...health,
      failures: [{ ...failure, errorCode }],
    });
    // Formatos de `describeError`: nome da classe, ou nome:código.
    for (const ok of [
      null,
      "Error",
      "UnknownError",
      "SendFailedError",
      "Error:ECONNRESET",
      "PostgresError:23505",
      "TypeError:ERR_INVALID_ARG_TYPE",
    ]) {
      expect(accepts(internalHealthSchema, withCode(ok)), String(ok)).toBe(true);
    }
    for (const bad of ["paguei 200 de gás", "Error: falhou", "a\nb", "", "x".repeat(81)]) {
      expect(accepts(internalHealthSchema, withCode(bad)), bad).toBe(false);
    }
  });

  it("título da falha de envio tem no máximo 200 caracteres", () => {
    const withTitle = (errorTitle: string) => ({
      ...health,
      sendFailures: [{ ...sendFailure, errorTitle }],
    });
    expect(accepts(internalHealthSchema, withTitle("x".repeat(200)))).toBe(true);
    expect(accepts(internalHealthSchema, withTitle("x".repeat(201)))).toBe(false);
  });
});
