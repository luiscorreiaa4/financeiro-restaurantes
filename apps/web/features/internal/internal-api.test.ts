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
});
