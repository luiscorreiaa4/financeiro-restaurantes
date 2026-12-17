import { describe, expect, it } from "vitest";
import {
  add,
  formatBRL,
  formatUsdMicros,
  type Money,
  money,
  mulBasisPoints,
  parseUsdMicrosInput,
  subtract,
  ZERO,
} from "./money";

const m = (cents: number): Money => {
  const result = money(cents);
  if (!result.ok) throw new Error(`centavos inválidos: ${cents}`);
  return result.value;
};

describe("dinheiro em centavos", () => {
  it("aceita zero e valores inteiros positivos", () => {
    expect(money(0).ok).toBe(true);
    expect(money(12345).ok).toBe(true);
  });

  it("rejeita valor negativo", () => {
    const result = money(-1);
    expect(result).toEqual({ ok: false, error: { code: "InvalidAmount", value: -1 } });
  });

  it("rejeita valor com casas decimais, NaN e infinito", () => {
    expect(money(10.5).ok).toBe(false);
    expect(money(Number.NaN).ok).toBe(false);
    expect(money(Number.POSITIVE_INFINITY).ok).toBe(false);
  });

  it("rejeita valor acima do inteiro seguro", () => {
    expect(money(Number.MAX_SAFE_INTEGER + 1).ok).toBe(false);
    expect(money(Number.MAX_SAFE_INTEGER).ok).toBe(true);
  });

  it("soma sem erro de ponto flutuante (0,10 + 0,20 = 0,30)", () => {
    const result = add(m(10), m(20));
    expect(result).toEqual({ ok: true, value: 30 });
  });

  it("avisa estouro quando a soma passa do inteiro seguro", () => {
    const result = add(m(Number.MAX_SAFE_INTEGER), m(1));
    expect(result).toEqual({ ok: false, error: { code: "MoneyOverflow" } });
  });

  it("subtrai e permite chegar a zero", () => {
    expect(subtract(m(500), m(500))).toEqual({ ok: true, value: ZERO });
  });

  it("rejeita subtração que ficaria negativa", () => {
    const result = subtract(m(100), m(101));
    expect(result.ok).toBe(false);
  });
});

describe("multiplicação por pontos-base", () => {
  it("calcula 3,20% de R$ 100,00", () => {
    expect(mulBasisPoints(m(10000), 320)).toEqual({ ok: true, value: 320 });
  });

  it("zero vezes qualquer taxa é zero, e qualquer valor com taxa zero é zero", () => {
    expect(mulBasisPoints(ZERO, 320)).toEqual({ ok: true, value: 0 });
    expect(mulBasisPoints(m(10000), 0)).toEqual({ ok: true, value: 0 });
  });

  it("arredonda meio centavo para cima (0,5 vira 1)", () => {
    // 50 centavos × 1,00% = 0,5 centavo
    expect(mulBasisPoints(m(50), 100)).toEqual({ ok: true, value: 1 });
  });

  it("arredonda para baixo quando a fração é menor que meio centavo", () => {
    // 49 centavos × 1,00% = 0,49 centavo
    expect(mulBasisPoints(m(49), 100)).toEqual({ ok: true, value: 0 });
    // 1050 centavos × 3,20% = 33,6 centavos → 34
    expect(mulBasisPoints(m(1050), 320)).toEqual({ ok: true, value: 34 });
    // 1000 centavos × 3,24% = 32,4 centavos → 32
    expect(mulBasisPoints(m(1000), 324)).toEqual({ ok: true, value: 32 });
  });

  it("calcula valores enormes sem perder precisão (bigint por dentro)", () => {
    // R$ 90 trilhões em centavos × 1,00%
    const big = m(9_000_000_000_000_000);
    expect(mulBasisPoints(big, 100)).toEqual({ ok: true, value: 90_000_000_000_000 });
  });

  it("avisa estouro quando o resultado passa do inteiro seguro", () => {
    const result = mulBasisPoints(m(Number.MAX_SAFE_INTEGER), 20000);
    expect(result).toEqual({ ok: false, error: { code: "MoneyOverflow" } });
  });

  it("rejeita taxa negativa ou fracionária", () => {
    expect(mulBasisPoints(m(100), -1).ok).toBe(false);
    expect(mulBasisPoints(m(100), 1.5).ok).toBe(false);
  });
});

describe("formatação em reais", () => {
  it.each([
    [0, "R$ 0,00"],
    [5, "R$ 0,05"],
    [99, "R$ 0,99"],
    [100, "R$ 1,00"],
    [123456, "R$ 1.234,56"],
    [100000000, "R$ 1.000.000,00"],
    [9_007_199_254_740_991, "R$ 90.071.992.547.409,91"],
  ])("formata %i centavos como %s", (cents, expected) => {
    expect(formatBRL(m(cents))).toBe(expected);
  });
});

describe("formatUsdMicros (custo de IA em micro-dólar)", () => {
  it("formata com 2 ou 4 casas", () => {
    expect(formatUsdMicros(5_000_000, 2)).toBe("US$ 5,00");
    expect(formatUsdMicros(15_000, 4)).toBe("US$ 0,0150");
    expect(formatUsdMicros(0, 4)).toBe("US$ 0,0000");
    expect(formatUsdMicros(1_234_560_000, 2)).toBe("US$ 1.234,56");
  });

  it("arredonda meio para cima", () => {
    expect(formatUsdMicros(5_000, 2)).toBe("US$ 0,01");
    expect(formatUsdMicros(4_999, 2)).toBe("US$ 0,00");
    expect(formatUsdMicros(999_999, 2)).toBe("US$ 1,00");
    expect(formatUsdMicros(50, 4)).toBe("US$ 0,0001");
  });

  it("recusa fração e negativo", () => {
    expect(() => formatUsdMicros(0.5, 2)).toThrow(RangeError);
    expect(() => formatUsdMicros(-1, 2)).toThrow(RangeError);
  });
});

describe("parseUsdMicrosInput (limite de custo digitado em dólar)", () => {
  const micros = (text: string) => {
    const result = parseUsdMicrosInput(text);
    return result.ok ? result.value : result.error.code;
  };

  it("lê dólar com vírgula ou ponto decimal, com milhar e prefixo", () => {
    expect(micros("5")).toBe(5_000_000);
    expect(micros("2,50")).toBe(2_500_000);
    expect(micros("0,015")).toBe(15_000);
    expect(micros("0.015")).toBe(15_000);
    expect(micros("1.234,56")).toBe(1_234_560_000);
    expect(micros("US$ 5,00")).toBe(5_000_000);
    expect(micros("  $0,000001 ")).toBe(1);
    expect(micros("0")).toBe(0);
  });

  it("é exato em inteiros (nunca passa por float)", () => {
    expect(micros("0,1")).toBe(100_000);
    expect(micros("0,3")).toBe(300_000);
    expect(micros("1000000")).toBe(1_000_000_000_000);
  });

  it("recusa vazio, negativo, texto, mais de 6 casas e valor acima do inteiro seguro", () => {
    for (const text of [
      "",
      "  ",
      "-1",
      "abc",
      "1,2,3",
      "0,0000001",
      "1e3",
      "9999999999999999999",
    ]) {
      expect(micros(text), text).toBe("InvalidAmount");
    }
  });
});
