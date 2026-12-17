import {
  internalAccountDetailSchema,
  internalAccountListSchema,
  internalAlertListSchema,
  internalExtendTrialBodySchema,
  internalExtendTrialSchema,
  internalHealthSchema,
  internalLimitsBodySchema,
  internalLimitsSchema,
  internalMeSchema,
  internalOwnerEmailBodySchema,
  internalOwnerEmailConfirmSchema,
  internalOwnerEmailRequestSchema,
  internalReferralCodeBodySchema,
  internalReferralCodeListSchema,
  internalReferralCodePatchSchema,
  internalReferralCodeSchema,
  internalReprocessSchema,
  internalUsageSchema,
  QUERIES_PER_MONTH_MAX,
  supportAccessStateSchema,
  supportEntriesBodySchema,
  supportEntriesSchema,
  USD_MICROS_LIMIT_MAX,
} from "@app/core/contracts";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error módulo .mjs sem tipos
import { answerInternal, answerSupportAccess, resetInternal } from "../../e2e/fake-internal.mjs";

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

// As ações de suporte (F10b) também têm de responder dentro do contrato.
describe("API falsa do painel interno: ações de suporte", () => {
  const ACCOUNT = "0190a100-0000-7000-8000-000000000001";
  const OWNER = "0190a100-0000-7000-8000-0000000000b1";
  const FAILED = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a60";
  const owner = { role: "owner", accountStatus: "active" };

  afterEach(() => resetInternal());

  const check = (
    schema: { safeParse(value: unknown): { success: boolean; error?: unknown } },
    answer: { status: number; body: unknown },
  ) => {
    expect(answer.status).toBe(200);
    const parsed = schema.safeParse(answer.body);
    expect(parsed.success ? null : parsed.error).toBeNull();
  };

  it("limites, estender teste e reprocessar", () => {
    check(
      internalLimitsSchema,
      answerInternal(`/api/internal/accounts/${ACCOUNT}/limits`, "staff", "PUT", {
        monthlyLimitUsdMicros: 2_000_000,
        perMessageRefUsdMicros: null,
        queriesPerMonth: 10,
      }),
    );
    check(
      internalExtendTrialSchema,
      answerInternal(`/api/internal/accounts/${ACCOUNT}/extend-trial`, "staff", "POST", {
        days: 30,
      }),
    );
    check(
      internalReprocessSchema,
      answerInternal(`/api/internal/messages/${FAILED}/reprocess`, "staff", "POST", {}),
    );
    check(internalHealthSchema, answerInternal("/api/internal/health", "staff"));
  });

  it("troca do e-mail do dono: pedido e confirmação", () => {
    const request = answerInternal(
      `/api/internal/accounts/${ACCOUNT}/owner-email`,
      "staff",
      "POST",
      {
        userId: OWNER,
        newEmail: "novo@exemplo.com",
        identityMethod: "other",
        identityNote: "Videochamada",
      },
    );
    check(internalOwnerEmailRequestSchema, request);
    check(
      internalOwnerEmailConfirmSchema,
      answerInternal(`/api/internal/accounts/${ACCOUNT}/owner-email/confirm`, "staff", "POST", {
        changeId: (request.body as { changeId: string }).changeId,
        code: "123456",
      }),
    );
  });

  it("troca do e-mail do dono: igual ao atual e e-mail da equipe têm código próprio", () => {
    const ask = (newEmail: string) =>
      answerInternal(`/api/internal/accounts/${ACCOUNT}/owner-email`, "staff", "POST", {
        userId: OWNER,
        newEmail,
        identityMethod: "other",
        identityNote: "Videochamada",
      });
    expect(ask(" ANA@exemplo.com ")).toEqual({ status: 422, body: { code: "same_email" } });
    expect(ask("equipe@exemplo.com")).toEqual({ status: 422, body: { code: "staff_email" } });
    // Depois da troca, o "atual" é o e-mail novo.
    const request = ask("novo@exemplo.com");
    answerInternal(`/api/internal/accounts/${ACCOUNT}/owner-email/confirm`, "staff", "POST", {
      changeId: (request.body as { changeId: string }).changeId,
      code: "123456",
    });
    expect(ask("novo@exemplo.com")).toEqual({ status: 422, body: { code: "same_email" } });
    expect(ask("ana@exemplo.com").status).toBe(200);
  });

  it("leitura de lançamentos só com a autorização do dono, e o dono vê a trilha", () => {
    const url = `/api/internal/accounts/${ACCOUNT}/entries`;
    const body = { month: "2026-12", reason: "Chamado 1" };
    const read = () => answerInternal(url, "staff", "POST", body);
    expect(read().status).toBe(403);
    // Ler grava a visualização: GET não existe (a leitura é POST, com o motivo no corpo).
    expect(answerInternal(`${url}?month=2026-12&reason=Chamado+1`, "staff").status).toBe(404);
    check(supportAccessStateSchema, answerSupportAccess("POST", owner));
    check(supportEntriesSchema, read());
    const state = answerSupportAccess("GET", owner);
    check(supportAccessStateSchema, state);
    expect((state.body as { views: unknown[] }).views).toHaveLength(1);
    check(supportAccessStateSchema, answerSupportAccess("DELETE", owner));
    expect(read().status).toBe(403);
  });

  it("só o dono mexe na autorização", () => {
    expect(answerSupportAccess("POST", { role: "manager", accountStatus: "active" }).status).toBe(
      403,
    );
  });
});

// A fake repete as regras à mão (o .mjs não importa o pacote): ela tem de recusar o que o contrato
// recusa, e aceitar o que ele aceita, nos mesmos limites.
describe("API falsa do painel interno: recusa o que o contrato recusa", () => {
  const ACCOUNT = "0190a100-0000-7000-8000-000000000001";
  const OWNER = "0190a100-0000-7000-8000-0000000000b1";
  const owner = { role: "owner", accountStatus: "active" };

  afterEach(() => resetInternal());

  const call = (method: string, path: string, body: unknown) =>
    answerInternal(`/api/internal${path}`, "staff", method, body) as { status: number };

  const sameVerdict = (
    schema: { safeParse(value: unknown): { success: boolean } },
    method: string,
    path: string,
    body: unknown,
  ) => {
    const contract = schema.safeParse(body).success;
    const status = call(method, path, body).status;
    expect(status === 422, JSON.stringify(body)).toBe(!contract);
  };

  it("limites: tetos, negativo, fração, chave a mais ou a menos", () => {
    const path = `/accounts/${ACCOUNT}/limits`;
    const ok = {
      monthlyLimitUsdMicros: 5_000_000,
      perMessageRefUsdMicros: null,
      queriesPerMonth: 10,
    };
    for (const body of [
      ok,
      { ...ok, monthlyLimitUsdMicros: USD_MICROS_LIMIT_MAX },
      { ...ok, monthlyLimitUsdMicros: USD_MICROS_LIMIT_MAX + 1 },
      { ...ok, perMessageRefUsdMicros: USD_MICROS_LIMIT_MAX + 1 },
      { ...ok, queriesPerMonth: QUERIES_PER_MONTH_MAX },
      { ...ok, queriesPerMonth: QUERIES_PER_MONTH_MAX + 1 },
      { ...ok, queriesPerMonth: -1 },
      { ...ok, queriesPerMonth: 1.5 },
      { ...ok, extra: 1 },
      { monthlyLimitUsdMicros: 1, perMessageRefUsdMicros: 1 },
    ]) {
      sameVerdict(internalLimitsBodySchema, "PUT", path, body);
    }
  });

  it("estender o teste: 1 a 90 dias, inteiro, sem chave a mais", () => {
    const path = `/accounts/${ACCOUNT}/extend-trial`;
    for (const body of [
      { days: 0 },
      { days: 1 },
      { days: 90 },
      { days: 91 },
      { days: 1.5 },
      { days: "7" },
      { days: 7, extra: true },
      {},
    ]) {
      sameVerdict(internalExtendTrialBodySchema, "POST", path, body);
    }
  });

  it("troca do e-mail do dono: método, nota, e-mail e chave a mais", () => {
    const path = `/accounts/${ACCOUNT}/owner-email`;
    const ok = {
      userId: OWNER,
      newEmail: "novo@exemplo.com",
      identityMethod: "other",
      identityNote: "Videochamada",
    };
    for (const body of [
      ok,
      { ...ok, newEmail: "  NOVO@exemplo.com " },
      { ...ok, newEmail: "sem-arroba" },
      { ...ok, newEmail: `${"a".repeat(250)}@exemplo.com` },
      { ...ok, identityMethod: "telepatia" },
      { ...ok, identityNote: "   " },
      { ...ok, identityNote: "x".repeat(500) },
      { ...ok, identityNote: "x".repeat(501) },
      { ...ok, extra: 1 },
    ]) {
      sameVerdict(internalOwnerEmailBodySchema, "POST", path, body);
    }
  });

  it("leitura de lançamentos: motivo vazio, longo ou com controle; mês, limite e chave a mais", () => {
    authorizeOwner();
    const path = `/accounts/${ACCOUNT}/entries`;
    const ok = { month: "2026-12", reason: "Chamado 1" };
    for (const body of [
      ok,
      { ...ok, reason: "" },
      { ...ok, reason: "   " },
      { ...ok, reason: "x".repeat(200) },
      { ...ok, reason: "x".repeat(201) },
      { ...ok, reason: "a\u0007b" },
      { ...ok, reason: "a\u0000b" },
      { ...ok, reason: "a\nb" },
      { ...ok, reason: "a\u007fb" },
      { ...ok, month: "2026-13" },
      { ...ok, month: "2026-1" },
      { ...ok, limit: 0 },
      { ...ok, limit: 100 },
      { ...ok, limit: 101 },
      { ...ok, limit: "10" },
      { ...ok, limit: "abc" },
      { ...ok, cursor: "" },
      { ...ok, cursor: "c".repeat(512) },
      { ...ok, cursor: "c".repeat(513) },
      { ...ok, extra: 1 },
      { month: "2026-12" },
    ]) {
      sameVerdict(supportEntriesBodySchema, "POST", path, body);
    }
  });

  function authorizeOwner() {
    answerSupportAccess("POST", owner);
  }

  it("reprocessar: corpo vazio passa; qualquer chave é 422", () => {
    const path = "/messages/0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a60/reprocess";
    expect(call("POST", path, { force: true }).status).toBe(422);
  });
});

// Códigos de indicação (F10c) na API falsa: dentro do contrato, com os mesmos erros.
describe("API falsa do painel interno: códigos de indicação", () => {
  afterEach(() => resetInternal());

  it("lista, cria, altera e recusa duplicado dentro do contrato", () => {
    const list = answerInternal("/api/internal/referral-codes", "staff");
    expect(list.status).toBe(200);
    expect(internalReferralCodeListSchema.safeParse(list.body).success).toBe(true);

    const body = { code: " nova-2026 ", partnerName: "Parceiro Novo", partnerKind: "other" };
    // O servidor normaliza o código antes de gravar (contrato do corpo).
    const parsedBody = internalReferralCodeBodySchema.parse(body);
    expect(parsedBody.code).toBe("NOVA-2026");
    const created = answerInternal("/api/internal/referral-codes", "staff", "POST", parsedBody);
    expect(created.status).toBe(201);
    const item = internalReferralCodeSchema.parse(created.body);

    const duplicate = answerInternal("/api/internal/referral-codes", "staff", "POST", parsedBody);
    expect(duplicate).toEqual({ status: 409, body: { code: "referral_code_taken" } });

    const patch = internalReferralCodePatchSchema.parse({ active: false });
    const patched = answerInternal(
      `/api/internal/referral-codes/${item.id}`,
      "staff",
      "PATCH",
      patch,
    );
    expect(patched.status).toBe(200);
    expect(internalReferralCodeSchema.parse(patched.body).active).toBe(false);
  });
});
