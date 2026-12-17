import { describe, expect, it, vi } from "vitest";
import type { ApiClient } from "@/lib/api/client";
import { ApiError } from "@/lib/api/client";
import { createInternalApi, internalErrorCode, internalErrorMessage } from "./internal-api";

function paths() {
  const get = vi.fn(async (_path: string) => ({}) as never);
  return { get, api: createInternalApi({ get } as unknown as ApiClient) };
}

describe("cliente da API interna", () => {
  it("monta os caminhos das rotas", async () => {
    const { get, api } = paths();
    await api.me();
    await api.accounts({ q: " Bar do Zé ", cursor: "abc", limit: 20 });
    await api.account("a/b");
    await api.usage("2026-12");
    await api.health();
    await api.alerts("2026-11");

    expect(get.mock.calls.map((c) => c[0])).toEqual([
      "/api/internal/me",
      "/api/internal/accounts?q=Bar+do+Z%C3%A9&cursor=abc&limit=20",
      "/api/internal/accounts/a%2Fb",
      "/api/internal/usage?month=2026-12",
      "/api/internal/health",
      "/api/internal/alerts?month=2026-11",
    ]);
  });

  it("omite busca e cursor vazios (a API responde 400 a eles)", async () => {
    const { get, api } = paths();
    await api.accounts({ q: "  ", cursor: "" });

    expect(get.mock.calls[0]?.[0]).toBe("/api/internal/accounts");
  });

  it("monta os pedidos das ações de suporte", async () => {
    const get = vi.fn(async (_path: string) => ({}) as never);
    const post = vi.fn(async (_path: string, _body: unknown) => ({}) as never);
    const put = vi.fn(async (_path: string, _body: unknown) => ({}) as never);
    const api = createInternalApi({ get, post, put } as unknown as ApiClient);
    const limits = {
      monthlyLimitUsdMicros: 2_000_000,
      perMessageRefUsdMicros: null,
      queriesPerMonth: 10,
    };
    await api.setLimits("a/b", limits);
    await api.extendTrial("a/b", 30);
    await api.reprocess("m1");
    await api.supportEntries("a/b", { month: "2026-12", reason: "Chamado 123", limit: 50 });
    await api.supportEntries("a/b", {
      month: "2026-12",
      reason: "Chamado 123",
      cursor: "c",
      limit: 50,
    });

    expect(put.mock.calls).toEqual([
      ["/api/internal/accounts/a%2Fb/limits", limits, expect.anything()],
    ]);
    expect(post.mock.calls.map((call) => [call[0], call[1]])).toEqual([
      ["/api/internal/accounts/a%2Fb/extend-trial", { days: 30 }],
      ["/api/internal/messages/m1/reprocess", {}],
      [
        "/api/internal/accounts/a%2Fb/entries",
        { month: "2026-12", reason: "Chamado 123", limit: 50 },
      ],
      [
        "/api/internal/accounts/a%2Fb/entries",
        { month: "2026-12", reason: "Chamado 123", cursor: "c", limit: 50 },
      ],
    ]);
    // O motivo nunca vai à URL: nenhuma leitura de lançamento é GET.
    expect(get.mock.calls.map((call) => call[0]).join()).not.toContain("entries");
  });

  it("lê o código do erro e devolve texto fixo, nunca o da API", () => {
    const error = new ApiError("x", 403, {
      code: "internal_second_factor_required",
      message: "cru",
    });
    expect(internalErrorCode(error)).toBe("internal_second_factor_required");
    expect(internalErrorMessage(error)).toContain("app autenticador");
    expect(internalErrorCode(new ApiError("x", 500, { code: "internal" }))).toBeNull();
    expect(internalErrorMessage(new ApiError("x", 500, { message: "cru" }))).toBe(
      "Algo deu errado. Tente de novo.",
    );
    expect(internalErrorMessage(new ApiError("x", 0))).toContain("Verifique sua conexão");
  });

  it("cada código das ações de suporte tem texto fixo próprio", () => {
    const expected: Record<string, string> = {
      support_access_required: "O dono não autorizou o acesso ou a autorização venceu.",
      message_has_entries: "Esta mensagem já gerou lançamentos e não pode ser reprocessada.",
      not_failed: "Só mensagens com falha podem ser reprocessadas.",
      reprocess_pending: "A mensagem ainda está sendo finalizada. Tente de novo em instantes.",
      not_owner: "Este usuário não é o dono desta empresa.",
      email_in_use: "Este e-mail já está em uso.",
      invalid_code: "Código incorreto.",
      too_many_attempts: "Muitas tentativas. Peça um novo código.",
      expired: "O código venceu. Peça um novo.",
      same_email: "O e-mail novo é igual ao atual.",
      staff_email:
        "Este e-mail ou este usuário é da equipe do produto e não pode ser alterado por aqui.",
    };
    for (const [code, text] of Object.entries(expected)) {
      expect(internalErrorMessage(new ApiError("x", 409, { code, message: "cru" })), code).toBe(
        text,
      );
    }
  });
});
