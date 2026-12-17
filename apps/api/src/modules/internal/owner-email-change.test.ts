import { describe, expect, it } from "vitest";
import { createOwnerEmailCodeHasher, newOwnerEmailCode } from "./owner-email-change";

const SECRET = "segredo-de-teste-com-mais-de-32-caracteres";
const CHANGE = "01a1c02e-6f18-7456-a575-89a708669e91";

describe("código da troca de e-mail do dono (RF03.Obs3)", () => {
  it("o código tem 6 dígitos, com zeros à esquerda, e varia", () => {
    const codes = new Set(Array.from({ length: 200 }, newOwnerEmailCode));
    for (const code of codes) expect(code).toMatch(/^\d{6}$/);
    expect(codes.size).toBeGreaterThan(150);
  });

  it("o hash é um HMAC em hexadecimal que não contém o código", () => {
    const hasher = createOwnerEmailCodeHasher(SECRET);
    const hash = hasher.hash(CHANGE, "123456");
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toContain("123456");
  });

  it("confere só o código certo, do pedido certo, com o segredo certo", () => {
    const hasher = createOwnerEmailCodeHasher(SECRET);
    const stored = hasher.hash(CHANGE, "123456");
    expect(hasher.matches(CHANGE, "123456", stored)).toBe(true);
    expect(hasher.matches(CHANGE, "123457", stored)).toBe(false);
    // O mesmo código em outro pedido dá outro hash.
    expect(hasher.matches("01a1c02e-6f18-7456-a575-89a708669e92", "123456", stored)).toBe(false);
    // Outro segredo não confere (o dump do banco sozinho não basta).
    expect(createOwnerEmailCodeHasher(`${SECRET}x`).matches(CHANGE, "123456", stored)).toBe(false);
  });

  it("hash guardado malformado ou de outro tamanho nunca confere e não lança", () => {
    const hasher = createOwnerEmailCodeHasher(SECRET);
    for (const stored of ["", "zz", "abcd", `${hasher.hash(CHANGE, "123456")}00`]) {
      expect(hasher.matches(CHANGE, "123456", stored)).toBe(false);
    }
  });

  it("recusa segredo vazio", () => {
    expect(() => createOwnerEmailCodeHasher("")).toThrow();
  });
});
