import { describe, expect, it } from "vitest";
import { EMAIL_CHANGE, IDENTITY_METHODS } from "./email-change";

describe("troca do e-mail do dono pelo suporte (RF03.Obs2, Obs3, C12)", () => {
  it("código de 6 dígitos, 15 minutos e 3 tentativas", () => {
    expect(EMAIL_CHANGE).toEqual({ codeLength: 6, ttlMs: 900_000, maxAttempts: 3 });
  });

  it("métodos de confirmação da identidade em lista fechada", () => {
    expect(IDENTITY_METHODS).toEqual(["video_call_document", "company_data_and_phone", "other"]);
  });
});
