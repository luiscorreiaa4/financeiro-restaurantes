import { describe, expect, it } from "vitest";
import { ApiError } from "@/lib/api/client";
import { actionErrorText, apiErrorCode } from "./api-error-code";

describe("código de erro da API", () => {
  it("lê o code do corpo", () => {
    expect(apiErrorCode(new ApiError("x", 409, { code: "invalid_state" }))).toBe("invalid_state");
  });

  it("status 0 é rede; corpo sem code e erro alheio são desconhecidos", () => {
    expect(apiErrorCode(new ApiError("x", 0))).toBe("network");
    expect(apiErrorCode(new ApiError("x", 500, "texto"))).toBe("unknown");
    expect(apiErrorCode(new ApiError("x", 500, { code: 7 }))).toBe("unknown");
    expect(apiErrorCode(new Error("x"))).toBe("unknown");
  });

  it("o texto vem do código e nunca da mensagem da API", () => {
    expect(actionErrorText(new ApiError("SQL secreto", 409, { code: "invalid_state" }))).toBe(
      "A importação mudou enquanto você olhava; os dados foram recarregados.",
    );
    expect(actionErrorText(new ApiError("SQL secreto", 500, { code: "inventado" }))).toBe(
      "Não foi possível concluir. Tente de novo.",
    );
  });
});
