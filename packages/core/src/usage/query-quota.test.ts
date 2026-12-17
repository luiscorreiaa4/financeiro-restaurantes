import { describe, expect, it } from "vitest";
import { queryQuotaStatus } from "./query-quota";

describe("cota de consultas visível ao dono (RF21.R3, RF21.Obs1)", () => {
  it("239 de 300: abaixo de 80%, sem aviso", () => {
    expect(queryQuotaStatus(239, 300)).toEqual({
      used: 239,
      quota: 300,
      ratioPermille: 796,
      warn: false,
    });
  });

  it("240 de 300: exatamente 80%, avisa", () => {
    expect(queryQuotaStatus(240, 300)).toEqual({
      used: 240,
      quota: 300,
      ratioPermille: 800,
      warn: true,
    });
  });

  it("300 de 300: 100%, avisa", () => {
    expect(queryQuotaStatus(300, 300)).toMatchObject({ ratioPermille: 1000, warn: true });
  });

  it("nenhuma consulta: 0 por mil e sem aviso", () => {
    expect(queryQuotaStatus(0, 300)).toEqual({
      used: 0,
      quota: 300,
      ratioPermille: 0,
      warn: false,
    });
  });

  it("o limite de 80% vale para qualquer cota, em inteiros (cota 10: 8 avisa, 7 não)", () => {
    expect(queryQuotaStatus(7, 10).warn).toBe(false);
    expect(queryQuotaStatus(8, 10).warn).toBe(true);
    expect(queryQuotaStatus(1, 1).warn).toBe(true);
  });

  it("acima da cota (a cota foi reduzida depois): a razão não passa de 1000 e avisa", () => {
    expect(queryQuotaStatus(50, 10)).toEqual({
      used: 50,
      quota: 10,
      ratioPermille: 1000,
      warn: true,
    });
  });

  it("a razão arredonda para baixo, nunca sobe para o aviso por arredondamento", () => {
    // 2399/3000 = 799,67 por mil: 799, sem aviso.
    expect(queryQuotaStatus(2399, 3000)).toMatchObject({ ratioPermille: 799, warn: false });
  });

  it("cota zero ou negativa: sem divisão por zero; o canal já recusa, então conta como esgotada", () => {
    for (const quota of [0, -5]) {
      expect(queryQuotaStatus(0, quota)).toEqual({
        used: 0,
        quota: Math.max(quota, 0),
        ratioPermille: 1000,
        warn: true,
      });
      expect(queryQuotaStatus(7, quota).ratioPermille).toBe(1000);
    }
  });

  it("valor que não é número finito não vira NaN nem Infinity", () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY]) {
      const status = queryQuotaStatus(bad, 300);
      expect(Number.isFinite(status.used)).toBe(true);
      expect(Number.isFinite(status.ratioPermille)).toBe(true);
      const other = queryQuotaStatus(10, bad);
      expect(Number.isFinite(other.quota)).toBe(true);
      expect(Number.isFinite(other.ratioPermille)).toBe(true);
    }
  });

  it("uso negativo (defeito de leitura) é tratado como zero", () => {
    expect(queryQuotaStatus(-3, 300)).toMatchObject({ used: 0, ratioPermille: 0, warn: false });
  });
});
