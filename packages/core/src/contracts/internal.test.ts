import { describe, expect, it } from "vitest";
import {
  internalAccountDetailSchema,
  internalAccountListQuerySchema,
  internalAccountListSchema,
  internalAlertListSchema,
  internalErrorCodeSchema,
  internalExtendTrialBodySchema,
  internalExtendTrialSchema,
  internalHealthSchema,
  internalLimitsBodySchema,
  internalLimitsSchema,
  internalMeSchema,
  internalMonthQuerySchema,
  internalOwnerEmailBodySchema,
  internalOwnerEmailConfirmBodySchema,
  internalOwnerEmailConfirmSchema,
  internalOwnerEmailRequestSchema,
  internalReferralCodeBodySchema,
  internalReferralCodeListSchema,
  internalReferralCodePatchSchema,
  internalReferralCodeSchema,
  internalReprocessSchema,
  internalUsageSchema,
  QUERIES_PER_MONTH_MAX,
  USD_MICROS_LIMIT_MAX,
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
const limits = {
  overrides: { monthlyLimitUsdMicros: null, perMessageRefUsdMicros: null, queriesPerMonth: 10 },
  effective: {
    monthlyLimitUsdMicros: 5_000_000,
    perMessageRefUsdMicros: 15_000,
    perMessageMinMessages: 30,
    queriesPerMonth: 10,
  },
};
const detail = {
  ...account,
  cnpj: null,
  trialStartedAt: AT,
  trialEndsAt: AT,
  units: [unit],
  members: [member],
  limits,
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
const failure = {
  id: ID,
  receivedAt: AT,
  type: "audio",
  tenant: null,
  errorCode: "Error:ETIMEDOUT",
};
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
    expect(accepts(internalAccountDetailSchema, { ...detail, limits: undefined })).toBe(false);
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
      [internalAccountDetailSchema, { ...detail, limits: { ...limits, ...extra } }],
      [
        internalAccountDetailSchema,
        { ...detail, limits: { ...limits, overrides: { ...limits.overrides, ...extra } } },
      ],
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
      "support_access_required",
      "message_has_entries",
      "not_failed",
      "reprocess_pending",
      "not_owner",
      "email_in_use",
      "invalid_code",
      "too_many_attempts",
      "expired",
      "same_email",
      "staff_email",
      "referral_code_taken",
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

describe("falha de mensagem carrega o id para reprocessar (herdado da F10a, B4)", () => {
  it("exige o id e recusa id que não é UUID", () => {
    const { id: _id, ...withoutId } = failure;
    expect(accepts(internalHealthSchema, { ...health, failures: [withoutId] })).toBe(false);
    expect(
      accepts(internalHealthSchema, { ...health, failures: [{ ...failure, id: "123" }] }),
    ).toBe(false);
  });
});

describe("ajustar limites (C11)", () => {
  const body = {
    monthlyLimitUsdMicros: 2_000_000,
    perMessageRefUsdMicros: null,
    queriesPerMonth: 10,
  };

  it("aceita inteiros não negativos e nulo (usa o padrão)", () => {
    expect(accepts(internalLimitsBodySchema, body)).toBe(true);
    expect(
      accepts(internalLimitsBodySchema, {
        monthlyLimitUsdMicros: null,
        perMessageRefUsdMicros: null,
        queriesPerMonth: null,
      }),
    ).toBe(true);
    expect(accepts(internalLimitsBodySchema, { ...body, queriesPerMonth: 0 })).toBe(true);
  });

  it("recusa negativo, fracionado, texto, campo ausente e campo extra", () => {
    for (const field of ["monthlyLimitUsdMicros", "perMessageRefUsdMicros", "queriesPerMonth"]) {
      for (const bad of [-1, 0.5, "10", Number.NaN]) {
        expect(
          accepts(internalLimitsBodySchema, { ...body, [field]: bad }),
          `${field}=${bad}`,
        ).toBe(false);
      }
      const { [field]: _omitted, ...missing } = body as Record<string, unknown>;
      expect(accepts(internalLimitsBodySchema, missing), `sem ${field}`).toBe(false);
    }
    expect(accepts(internalLimitsBodySchema, { ...body, extra: 1 })).toBe(false);
  });

  it("teto: aceita o máximo e recusa o máximo mais um (colunas int32 e bigint)", () => {
    expect(QUERIES_PER_MONTH_MAX).toBe(2_147_483_647);
    expect(USD_MICROS_LIMIT_MAX).toBe(1_000_000_000_000);
    const limits = [
      ["monthlyLimitUsdMicros", USD_MICROS_LIMIT_MAX],
      ["perMessageRefUsdMicros", USD_MICROS_LIMIT_MAX],
      ["queriesPerMonth", QUERIES_PER_MONTH_MAX],
    ] as const;
    for (const [field, max] of limits) {
      expect(accepts(internalLimitsBodySchema, { ...body, [field]: max }), field).toBe(true);
      expect(accepts(internalLimitsBodySchema, { ...body, [field]: max + 1 }), field).toBe(false);
    }
  });

  it("resposta traz o que foi gravado e o valor efetivo", () => {
    const response = {
      overrides: body,
      effective: {
        monthlyLimitUsdMicros: 2_000_000,
        perMessageRefUsdMicros: 15_000,
        perMessageMinMessages: 30,
        queriesPerMonth: 10,
      },
    };
    expect(accepts(internalLimitsSchema, response)).toBe(true);
    expect(accepts(internalLimitsSchema, { ...response, extra: 1 })).toBe(false);
    expect(
      accepts(internalLimitsSchema, {
        ...response,
        effective: { ...response.effective, queriesPerMonth: null },
      }),
    ).toBe(false);
  });
});

describe("estender o teste (C10)", () => {
  it("aceita de 1 a 90 dias inteiros", () => {
    for (const days of [1, 30, 90]) {
      expect(accepts(internalExtendTrialBodySchema, { days }), String(days)).toBe(true);
    }
    for (const days of [0, 91, -1, 1.5, "30", undefined]) {
      expect(accepts(internalExtendTrialBodySchema, { days }), String(days)).toBe(false);
    }
    expect(accepts(internalExtendTrialBodySchema, { days: 30, extra: 1 })).toBe(false);
  });

  it("resposta traz o novo fim do teste", () => {
    expect(accepts(internalExtendTrialSchema, { trialEndsAt: AT })).toBe(true);
    expect(accepts(internalExtendTrialSchema, { trialEndsAt: null })).toBe(false);
  });
});

describe("reprocessar mensagem (C13)", () => {
  it("resposta é só o estado, sem conteúdo", () => {
    expect(accepts(internalReprocessSchema, { status: "requeued" })).toBe(true);
    expect(accepts(internalReprocessSchema, { status: "received" })).toBe(false);
    expect(accepts(internalReprocessSchema, { status: "requeued", text: "oi" })).toBe(false);
  });
});

describe("troca do e-mail do dono (C12, C19)", () => {
  const body = {
    userId: ID,
    newEmail: "novo@restaurante.com",
    identityMethod: "video_call_document",
    identityNote: "Chamada de vídeo com RG na mão",
  };

  it("aceita o pedido e normaliza o e-mail novo e a nota", () => {
    expect(
      internalOwnerEmailBodySchema.parse({
        ...body,
        newEmail: "  Novo@Restaurante.COM ",
        identityNote: "  ok  ",
      }),
    ).toEqual({ ...body, newEmail: "novo@restaurante.com", identityNote: "ok" });
  });

  it("recusa método fora da lista, e-mail inválido, nota vazia ou longa, campo extra", () => {
    const bad = (changes: Record<string, unknown>) =>
      accepts(internalOwnerEmailBodySchema, { ...body, ...changes });
    expect(bad({ identityMethod: "telepatia" })).toBe(false);
    expect(bad({ newEmail: "sem-arroba" })).toBe(false);
    expect(bad({ newEmail: "" })).toBe(false);
    expect(bad({ identityNote: "   " })).toBe(false);
    expect(bad({ identityNote: "x".repeat(501) })).toBe(false);
    expect(bad({ userId: "123" })).toBe(false);
    expect(bad({ extra: 1 })).toBe(false);
    expect(bad({ identityNote: "x".repeat(500) })).toBe(true);
  });

  it("pedido devolve o id e o vencimento do código, nunca o código", () => {
    expect(accepts(internalOwnerEmailRequestSchema, { changeId: ID, expiresAt: AT })).toBe(true);
    expect(
      accepts(internalOwnerEmailRequestSchema, { changeId: ID, expiresAt: AT, code: "123456" }),
    ).toBe(false);
  });

  it("confirmação pede o id e o código de 6 dígitos", () => {
    expect(accepts(internalOwnerEmailConfirmBodySchema, { changeId: ID, code: "123456" })).toBe(
      true,
    );
    expect(internalOwnerEmailConfirmBodySchema.parse({ changeId: ID, code: " 123456 " }).code).toBe(
      "123456",
    );
    for (const code of ["12345", "1234567", "12345a", "", undefined]) {
      expect(
        accepts(internalOwnerEmailConfirmBodySchema, { changeId: ID, code }),
        String(code),
      ).toBe(false);
    }
    expect(
      accepts(internalOwnerEmailConfirmBodySchema, { changeId: ID, code: "123456", extra: 1 }),
    ).toBe(false);
    expect(accepts(internalOwnerEmailConfirmSchema, { confirmedAt: AT })).toBe(true);
  });
});

describe("códigos de indicação (RF01.R14, C16)", () => {
  const item = {
    id: ID,
    code: "CONTABILX",
    partnerName: "Contabilidade X",
    partnerKind: "accountant",
    active: true,
    createdAt: AT,
    accountCount: 3,
  };

  it("o item e a lista são estritos e trazem a contagem de contas", () => {
    expect(internalReferralCodeSchema.parse(item)).toEqual(item);
    expect(internalReferralCodeListSchema.parse({ items: [item] })).toEqual({ items: [item] });
    expect(internalReferralCodeSchema.safeParse({ ...item, extra: 1 }).success).toBe(false);
    expect(internalReferralCodeSchema.safeParse({ ...item, accountCount: -1 }).success).toBe(false);
    expect(internalReferralCodeSchema.safeParse({ ...item, partnerKind: "x" }).success).toBe(false);
  });

  it("criar: o código é aparado e posto em maiúsculas; formato ruim é recusado", () => {
    const parsed = internalReferralCodeBodySchema.parse({
      code: " contabilx ",
      partnerName: "  Contabilidade X ",
      partnerKind: "accountant",
    });
    expect(parsed).toEqual({
      code: "CONTABILX",
      partnerName: "Contabilidade X",
      partnerKind: "accountant",
    });
    for (const code of ["ab", "con tab", "a".repeat(33), "", 7]) {
      expect(
        internalReferralCodeBodySchema.safeParse({ code, partnerName: "X", partnerKind: "other" })
          .success,
        String(code),
      ).toBe(false);
    }
  });

  it("criar: nome obrigatório (até 120), tipo conhecido, sem campo extra (nem autor nem data)", () => {
    const ok = { code: "ABC", partnerName: "X", partnerKind: "other" };
    expect(internalReferralCodeBodySchema.safeParse(ok).success).toBe(true);
    expect(internalReferralCodeBodySchema.safeParse({ ...ok, partnerName: "   " }).success).toBe(
      false,
    );
    expect(
      internalReferralCodeBodySchema.safeParse({ ...ok, partnerName: "x".repeat(121) }).success,
    ).toBe(false);
    expect(internalReferralCodeBodySchema.safeParse({ ...ok, partnerKind: "x" }).success).toBe(
      false,
    );
    for (const extra of [{ createdBy: ID }, { createdAt: AT }, { active: false }, { id: ID }]) {
      expect(internalReferralCodeBodySchema.safeParse({ ...ok, ...extra }).success).toBe(false);
    }
  });

  it("alterar: só nome e situação, ao menos um, sem o código nem o tipo", () => {
    expect(internalReferralCodePatchSchema.parse({ active: false })).toEqual({ active: false });
    expect(internalReferralCodePatchSchema.parse({ partnerName: " Novo " })).toEqual({
      partnerName: "Novo",
    });
    for (const bad of [{}, { code: "NOVO" }, { partnerKind: "other" }, { active: "sim" }]) {
      expect(internalReferralCodePatchSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(
        false,
      );
    }
  });

  it("a lista de contas filtra por código de indicação (uuid)", () => {
    expect(internalAccountListQuerySchema.parse({ referralCodeId: ID }).referralCodeId).toBe(ID);
    expect(internalAccountListQuerySchema.safeParse({ referralCodeId: "x" }).success).toBe(false);
  });

  it("o erro `referral_code_taken` é um código conhecido", () => {
    expect(internalErrorCodeSchema.parse("referral_code_taken")).toBe("referral_code_taken");
  });
});
