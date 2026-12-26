import { describe, expect, it } from "vitest";
import {
  businessMonthRange,
  currentBusinessMonth,
  monthStartInstant,
  quotaMonthAt,
} from "./business-month";

describe("mês de negócio em America/Sao_Paulo", () => {
  it("começa à meia-noite de São Paulo, aceitando data ou AAAA-MM", () => {
    expect(monthStartInstant("2026-12-10").toISOString()).toBe("2026-12-01T03:00:00.000Z");
    expect(monthStartInstant("2026-01").toISOString()).toBe("2026-01-01T03:00:00.000Z");
  });

  it("acompanha o horário de verão que já existiu", () => {
    expect(monthStartInstant("2018-12").toISOString()).toBe("2018-12-01T02:00:00.000Z");
  });

  it("o intervalo termina no início do mês seguinte, inclusive na virada do ano", () => {
    const { from, to } = businessMonthRange("2026-12");

    expect(from.toISOString()).toBe("2026-12-01T03:00:00.000Z");
    expect(to.toISOString()).toBe("2027-01-01T03:00:00.000Z");
  });

  it("recusa mês malformado", () => {
    for (const month of ["2026-13", "2026-1", "2026-03-01", "março"]) {
      expect(() => businessMonthRange(month)).toThrow(RangeError);
    }
  });

  it("o mês corrente vira à meia-noite de São Paulo, não à de UTC", () => {
    expect(currentBusinessMonth(new Date("2026-03-01T02:59:59Z"))).toBe("2026-02");
    expect(currentBusinessMonth(new Date("2026-03-01T03:00:00Z"))).toBe("2026-03");
  });

  it("R18 L3 o mês da cota começa no próprio instante da virada e termina no seguinte", () => {
    const start = new Date("2026-12-01T03:00:00.000Z");
    const november = quotaMonthAt(new Date(start.getTime() - 1));
    const december = quotaMonthAt(start);
    expect(november.to).toEqual(start);
    expect(december.from).toEqual(start);
  });
});
