import { describe, expect, it } from "vitest";
import { type QueryPeriodRef, QueryPeriodRefSchema, resolveQueryPeriod } from "./query-period";

const TODAY = "2026-12-15"; // terça

function r(ref: QueryPeriodRef, today = TODAY) {
  return resolveQueryPeriod(ref, today);
}
const p = (from: string, to: string) => ({ from, to });

describe("resolveQueryPeriod", () => {
  it("hoje", () => {
    expect(r({ kind: "today" })).toEqual({
      period: p("2026-12-15", "2026-12-15"),
      comparison: p("2026-12-14", "2026-12-14"),
    });
  });
  it("esta semana (segunda a hoje)", () => {
    expect(r({ kind: "this_week" })).toEqual({
      period: p("2026-12-14", "2026-12-15"),
      comparison: p("2026-12-07", "2026-12-08"),
    });
  });
  it("este mês e não especificado", () => {
    const expected = {
      period: p("2026-12-01", "2026-12-15"),
      comparison: p("2026-11-01", "2026-11-15"),
    };
    expect(r({ kind: "this_month" })).toEqual(expected);
    expect(r({ kind: "unspecified" })).toEqual(expected);
  });
  it("períodos fechados", () => {
    expect(r({ kind: "yesterday" })).toEqual({
      period: p("2026-12-14", "2026-12-14"),
      comparison: p("2026-12-13", "2026-12-13"),
    });
    expect(r({ kind: "last_week" })).toEqual({
      period: p("2026-12-07", "2026-12-13"),
      comparison: p("2026-11-30", "2026-12-06"),
    });
    expect(r({ kind: "last_month" })).toEqual({
      period: p("2026-11-01", "2026-11-30"),
      comparison: p("2026-10-01", "2026-10-31"),
    });
  });
  it("mês nomeado", () => {
    expect(r({ kind: "month", month: 9, year: null })).toEqual({
      period: p("2026-09-01", "2026-09-30"),
      comparison: p("2026-08-01", "2026-08-31"),
    });
    expect(r({ kind: "month", month: 12, year: null })).toEqual({
      period: p("2026-12-01", "2026-12-15"),
      comparison: p("2026-11-01", "2026-11-15"),
    });
    expect(r({ kind: "month", month: 1, year: null })).toEqual({
      period: p("2026-01-01", "2026-01-31"),
      comparison: p("2025-12-01", "2025-12-31"),
    });
    expect(r({ kind: "month", month: 1, year: 2027 })).toEqual({ kind: "future" });
    expect(r({ kind: "month", month: 12, year: null }, "2026-11-10")).toMatchObject({
      period: p("2025-12-01", "2025-12-31"),
    });
  });
  it("intervalo", () => {
    expect(r({ kind: "range", from: "2026-10-01", to: "2026-10-10" })).toEqual({
      period: p("2026-10-01", "2026-10-10"),
      comparison: p("2026-09-21", "2026-09-30"),
    });
    expect(r({ kind: "range", from: "2026-12-10", to: "2026-12-31" })).toMatchObject({
      period: p("2026-12-10", "2026-12-15"),
    });
    expect(r({ kind: "range", from: "2026-12-16", to: "2026-12-20" })).toEqual({ kind: "future" });
  });
  it("intervalo de mais de 24 meses pede um período menor", () => {
    expect(r({ kind: "range", from: "2024-12-16", to: "2026-12-15" })).toMatchObject({
      period: p("2024-12-16", "2026-12-15"),
    });
    expect(r({ kind: "range", from: "2024-12-01", to: "2026-12-15" })).toEqual({
      kind: "too_long",
    });
    expect(r({ kind: "range", from: "2001-01-01", to: "2030-01-01" })).toEqual({
      kind: "too_long",
    });
  });
  it("fim de mês limita o trecho anterior", () => {
    expect(r({ kind: "this_month" }, "2027-03-31")).toMatchObject({
      comparison: p("2027-02-01", "2027-02-28"),
    });
    expect(r({ kind: "this_month" }, "2028-03-31")).toMatchObject({
      comparison: p("2028-02-01", "2028-02-29"),
    });
    expect(r({ kind: "this_month" }, "2026-12-31")).toMatchObject({
      comparison: p("2026-11-01", "2026-11-30"),
    });
  });
  it("semana que cruza o mês", () => {
    expect(r({ kind: "this_week" }, "2026-12-02")).toMatchObject({
      period: p("2026-11-30", "2026-12-02"),
    });
  });
});

describe("QueryPeriodRefSchema", () => {
  it("valida formas", () => {
    expect(QueryPeriodRefSchema.safeParse({ kind: "today" }).success).toBe(true);
    expect(QueryPeriodRefSchema.safeParse({ kind: "month", month: 9, year: null }).success).toBe(
      true,
    );
    expect(QueryPeriodRefSchema.safeParse({ kind: "month", month: 13, year: null }).success).toBe(
      false,
    );
    expect(
      QueryPeriodRefSchema.safeParse({ kind: "range", from: "2026-10-01", to: "2026-10-10" })
        .success,
    ).toBe(true);
    expect(
      QueryPeriodRefSchema.safeParse({ kind: "range", from: "2026-10-11", to: "2026-10-10" })
        .success,
    ).toBe(false);
  });
  it("recusa anos antes de 2000", () => {
    expect(QueryPeriodRefSchema.safeParse({ kind: "month", month: 9, year: 1999 }).success).toBe(
      false,
    );
    expect(QueryPeriodRefSchema.safeParse({ kind: "month", month: 9, year: 2000 }).success).toBe(
      true,
    );
    expect(
      QueryPeriodRefSchema.safeParse({ kind: "range", from: "1999-12-31", to: "2026-10-10" })
        .success,
    ).toBe(false);
    expect(
      QueryPeriodRefSchema.safeParse({ kind: "range", from: "0001-01-01", to: "0001-01-02" })
        .success,
    ).toBe(false);
  });
});
