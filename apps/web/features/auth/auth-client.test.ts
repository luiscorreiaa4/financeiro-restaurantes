import { describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api/client";
import {
  authErrorCode,
  authErrorMessage,
  createAuthClient,
  secondFactorErrorMessage,
} from "./auth-client";

function answering(body: unknown) {
  return vi.fn<typeof fetch>(
    async () =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  );
}

describe("segundo passo do login (F10a)", () => {
  const credentials = { email: "equipe@demo.dev", password: "demo12345", rememberMe: false };

  it("signInWithPassword diz se a conta pede o segundo fator", async () => {
    const twoFactor = createAuthClient(
      answering({ twoFactorRedirect: true, twoFactorMethods: ["totp"] }),
    );
    const plain = createAuthClient(answering({ token: "t", user: {} }));

    await expect(twoFactor.signInWithPassword(credentials)).resolves.toBe("second_factor");
    await expect(plain.signInWithPassword(credentials)).resolves.toBe("signed_in");
  });

  it("verifyTotp e verifyBackupCode mandam só o código, cada um na sua rota", async () => {
    const fetchMock = answering({ token: "t", user: {} });
    const client = createAuthClient(fetchMock);

    await client.verifyTotp("123456");
    await client.verifyBackupCode("abcde-12345");

    expect(fetchMock.mock.calls.map(([url, init]) => [String(url), init?.body])).toEqual([
      ["/api/auth/two-factor/verify-totp", JSON.stringify({ code: "123456" })],
      ["/api/auth/two-factor/verify-backup-code", JSON.stringify({ code: "abcde-12345" })],
    ]);
  });

  it("erro do segundo fator vira texto fixo por código, nunca a mensagem da API", () => {
    const codes = [
      "INVALID_CODE",
      "INVALID_BACKUP_CODE",
      "INVALID_TWO_FACTOR_COOKIE",
      "TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE",
      "ACCOUNT_TEMPORARILY_LOCKED",
      "TWO_FACTOR_NOT_ALLOWED",
      "TOO_MANY_REQUESTS",
      "NO_ACTIVE_UNIT",
    ];
    const texts = codes.map((code) =>
      secondFactorErrorMessage(new ApiError("x", 400, { code, message: "bruta do servidor" })),
    );

    for (const text of texts) expect(text).not.toContain("bruta do servidor");
    expect(new Set(texts).size).toBe(codes.length);
    expect(
      secondFactorErrorMessage(new ApiError("x", 500, { code: "OUTRO", message: "stack" })),
    ).toBe("Algo deu errado. Tente de novo.");
    expect(secondFactorErrorMessage(new ApiError("x", 0))).toContain(
      "Não foi possível falar com o servidor",
    );
  });
});

describe("mensagens de erro do acesso", () => {
  it("usa a message em português da API e expõe o code", () => {
    const error = new ApiError("x", 400, { code: "INVALID_OTP", message: "Código inválido." });

    expect(authErrorMessage(error)).toBe("Código inválido.");
    expect(authErrorCode(error)).toBe("INVALID_OTP");
  });

  it("sem message: texto de reserva por code (código expirado e excesso de tentativas)", () => {
    expect(authErrorMessage(new ApiError("x", 400, { code: "OTP_EXPIRED", message: "" }))).toBe(
      "O código expirou. Peça um novo.",
    );
    expect(
      authErrorMessage(new ApiError("x", 403, { code: "TOO_MANY_ATTEMPTS", message: "" })),
    ).toBe("Muitas tentativas com este código. Peça um novo.");
  });

  it("API fora do ar e erro desconhecido têm texto próprio", () => {
    expect(authErrorMessage(new ApiError("x", 0))).toContain(
      "Não foi possível falar com o servidor",
    );
    expect(authErrorMessage(new Error("boom"))).toBe("Algo deu errado. Tente de novo.");
    expect(authErrorCode(new Error("boom"))).toBeNull();
  });
});
