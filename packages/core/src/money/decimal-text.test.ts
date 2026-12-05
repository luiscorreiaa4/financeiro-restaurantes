import { describe, expect, it } from "vitest";
import { decimalTextToCents } from "./decimal-text";

const dot = { decimalSeparator: ".", allowNegative: false } as const;
const comma = { decimalSeparator: ",", allowNegative: false } as const;

function cents(text: string, options: Parameters<typeof decimalTextToCents>[1]) {
  const result = decimalTextToCents(text, options);
  return result.ok ? result.value : result.error.code;
}

describe("decimalTextToCents (RNF13: só texto e bigint)", () => {
  it("lê ponto decimal", () => {
    expect(cents("1234.5", dot)).toBe(123450);
    expect(cents("10", dot)).toBe(1000);
    expect(cents("0010.50", dot)).toBe(1050);
  });

  it("lê vírgula decimal com milhar em ponto", () => {
    expect(cents("1.234,56", comma)).toBe(123456);
    expect(cents("R$ 12,5", comma)).toBe(1250);
  });

  it("lê ponto decimal com milhar em vírgula", () => {
    expect(cents("1,234.56", dot)).toBe(123456);
  });

  it("arredonda meio para cima por texto (resto de ponto flutuante do Excel)", () => {
    expect(cents("12.339999999999998", dot)).toBe(1234);
    expect(cents("0.005", dot)).toBe(1);
    expect(cents("0.004", dot)).toBe(0);
  });

  it("aceita sinal só quando permitido", () => {
    expect(cents("-10,00", { decimalSeparator: ",", allowNegative: true })).toBe(-1000);
    expect(cents("-10", dot)).toBe("invalid_decimal");
  });

  it("recusa texto que não é número", () => {
    expect(cents("abc", dot)).toBe("invalid_decimal");
    expect(cents("1e5", dot)).toBe("invalid_decimal");
    expect(cents("", dot)).toBe("invalid_decimal");
    expect(cents("1.2.3", dot)).toBe("invalid_decimal");
  });

  it("recusa o que passa do inteiro seguro", () => {
    expect(cents("999999999999999999", dot)).toBe("invalid_decimal");
  });
});
