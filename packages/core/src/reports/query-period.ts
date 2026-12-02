import { z } from "zod";
import {
  addMonthsToBusinessDate,
  dayNumber,
  format,
  monthsOf,
  monthsWindow,
  type Period,
  parts,
  previousDay,
  shiftMonth,
  subtractDays,
  wholeMonth,
} from "../contracts/period";
import type { BusinessDate } from "../entry/business-date";
import { isBusinessDate } from "../entry/business-date";

/** Período citado numa consulta pelo WhatsApp, ainda sem datas (E12a). */
export type QueryPeriodRef =
  | {
      kind:
        | "today"
        | "yesterday"
        | "this_week"
        | "last_week"
        | "this_month"
        | "last_month"
        | "unspecified";
    }
  | { kind: "month"; month: number; year: number | null }
  | { kind: "range"; from: BusinessDate; to: BusinessDate };

/** Consulta antes disso é engano de leitura; o produto não tem dado tão antigo. */
const MIN_QUERY_YEAR = 2000;
/** Intervalo mais longo que uma consulta pelo WhatsApp responde. `[PROVISÓRIO – P08]` */
export const MAX_QUERY_RANGE_MONTHS = 24;

const businessDate = z
  .string()
  .refine(isBusinessDate, "data inválida")
  .refine((value) => Number(value.slice(0, 4)) >= MIN_QUERY_YEAR, "ano anterior a 2000");

export const QueryPeriodRefSchema = z.union([
  z.object({
    kind: z.enum([
      "today",
      "yesterday",
      "this_week",
      "last_week",
      "this_month",
      "last_month",
      "unspecified",
    ]),
  }),
  z.object({
    kind: z.literal("month"),
    month: z.number().int().min(1).max(12),
    year: z.number().int().min(MIN_QUERY_YEAR).max(9999).nullable(),
  }),
  z
    .object({ kind: z.literal("range"), from: businessDate, to: businessDate })
    .refine((value) => value.from <= value.to, "from deve ser anterior ou igual a to"),
]);

/**
 * `future`: o período ainda não aconteceu; `too_long`: intervalo de mais de
 * `MAX_QUERY_RANGE_MONTHS` meses. Nos dois casos a consulta vira pergunta de volta.
 */
export type ResolvedQueryPeriod =
  | { period: Period; comparison: Period }
  | { kind: "future" }
  | { kind: "too_long" };

/** 0 = segunda ... 6 = domingo (semana de segunda a domingo). 2026-12-14 é segunda. */
function weekdayIndex(date: BusinessDate): number {
  const diff = dayNumber(parts(date)) - dayNumber(parts("2026-12-14"));
  return ((diff % 7) + 7) % 7;
}

/**
 * Trecho do período anterior com o mesmo número de dias, contado do início dele e
 * limitado ao último dia dele. `previousEnd` é o último dia do período anterior.
 */
function sameStretch(
  length: number,
  previousStart: BusinessDate,
  previousEnd: BusinessDate,
): Period {
  const previousLength = dayNumber(parts(previousEnd)) - dayNumber(parts(previousStart)) + 1;
  const to =
    length >= previousLength
      ? previousEnd
      : format(subtractDays(parts(previousEnd), previousLength - length));
  return { from: previousStart, to };
}

function untilToday(
  start: BusinessDate,
  today: BusinessDate,
  previousStart: BusinessDate,
  previousEnd: BusinessDate,
): ResolvedQueryPeriod {
  const length = dayNumber(parts(today)) - dayNumber(parts(start)) + 1;
  return {
    period: { from: start, to: today },
    comparison: sameStretch(length, previousStart, previousEnd),
  };
}

function monthToDate(today: BusinessDate): ResolvedQueryPeriod {
  const now = parts(today);
  const previous = shiftMonth(now.year, now.month, -1);
  const previousMonth = wholeMonth(previous.year, previous.month);
  return untilToday(format({ ...now, day: 1 }), today, previousMonth.from, previousMonth.to);
}

function closedMonth(year: number, month: number): ResolvedQueryPeriod {
  const previous = shiftMonth(year, month, -1);
  return {
    period: wholeMonth(year, month),
    comparison: wholeMonth(previous.year, previous.month),
  };
}

/**
 * Datas de um período citado e do período de comparação. Períodos "até hoje" comparam com o
 * mesmo trecho do período anterior; períodos fechados, com o período fechado anterior.
 */
export function resolveQueryPeriod(ref: QueryPeriodRef, today: BusinessDate): ResolvedQueryPeriod {
  const now = parts(today);
  switch (ref.kind) {
    case "today": {
      const day = format(previousDay(now));
      return { period: { from: today, to: today }, comparison: { from: day, to: day } };
    }
    case "yesterday": {
      const day = previousDay(now);
      const before = format(previousDay(day));
      const yesterday = format(day);
      return {
        period: { from: yesterday, to: yesterday },
        comparison: { from: before, to: before },
      };
    }
    case "this_week": {
      const start = subtractDays(now, weekdayIndex(today));
      const previousStart = subtractDays(start, 7);
      return untilToday(format(start), today, format(previousStart), format(previousDay(start)));
    }
    case "last_week": {
      const start = subtractDays(now, weekdayIndex(today));
      const from = subtractDays(start, 7);
      const comparisonFrom = subtractDays(from, 7);
      return {
        period: { from: format(from), to: format(previousDay(start)) },
        comparison: { from: format(comparisonFrom), to: format(previousDay(from)) },
      };
    }
    case "this_month":
    case "unspecified":
      return monthToDate(today);
    case "last_month": {
      const previous = shiftMonth(now.year, now.month, -1);
      return closedMonth(previous.year, previous.month);
    }
    case "month": {
      const year = ref.year ?? (ref.month <= now.month ? now.year : now.year - 1);
      if (year > now.year || (year === now.year && ref.month > now.month))
        return { kind: "future" };
      if (year === now.year && ref.month === now.month) return monthToDate(today);
      return closedMonth(year, ref.month);
    }
    case "range": {
      if (ref.from > today) return { kind: "future" };
      const period = { from: ref.from, to: ref.to > today ? today : ref.to };
      const from = parts(period.from);
      const to = parts(period.to);
      if (period.to >= addMonthsToBusinessDate(period.from, MAX_QUERY_RANGE_MONTHS)) {
        return { kind: "too_long" };
      }
      // Comparação: o mesmo número de dias logo antes do início.
      const length = dayNumber(to) - dayNumber(from) + 1;
      const comparisonEnd = previousDay(from);
      return {
        period,
        comparison: {
          from: format(subtractDays(comparisonEnd, length - 1)),
          to: format(comparisonEnd),
        },
      };
    }
  }
}

/** Meses da evolução sem período citado (DD-46). `[PROVISÓRIO – P08]` */
export const EVOLUTION_DEFAULT_MONTHS = 6;
/** Máximo de meses da evolução; acima disso ficam os mais recentes (DD-46). `[PROVISÓRIO – P08]` */
export const EVOLUTION_MAX_MONTHS = 10;
/** Dias da consulta de preço de insumo sem período citado (DD-46). `[PROVISÓRIO – P08]` */
export const PRICE_DEFAULT_DAYS = 90;

export type EvolutionWindow = {
  period: Period;
  months: readonly string[];
  truncated: boolean;
};

/** Janela mensal da evolução: meses "AAAA-MM" em ordem crescente (DD-46). */
export function resolveEvolutionWindow(
  ref: QueryPeriodRef,
  today: BusinessDate,
): EvolutionWindow | { kind: "future" } | { kind: "too_long" } {
  if (ref.kind === "unspecified") {
    return {
      period: monthsWindow(today, EVOLUTION_DEFAULT_MONTHS),
      months: monthsOf(today, EVOLUTION_DEFAULT_MONTHS),
      truncated: false,
    };
  }
  const resolved = resolveQueryPeriod(ref, today);
  if ("kind" in resolved) return resolved;
  const { period } = resolved;
  const first = parts(period.from);
  const last = parts(period.to);
  const count = (last.year - first.year) * 12 + (last.month - first.month) + 1;
  if (count <= EVOLUTION_MAX_MONTHS) {
    return { period, months: monthsOf(period.to, count), truncated: false };
  }
  return {
    period: { from: monthsWindow(period.to, EVOLUTION_MAX_MONTHS).from, to: period.to },
    months: monthsOf(period.to, EVOLUTION_MAX_MONTHS),
    truncated: true,
  };
}

/** Janela do preço de insumo: sem período, os últimos `PRICE_DEFAULT_DAYS` dias (DD-46). */
export function resolvePriceWindow(
  ref: QueryPeriodRef,
  today: BusinessDate,
): { period: Period } | { kind: "future" } | { kind: "too_long" } {
  if (ref.kind === "unspecified") {
    return {
      period: { from: format(subtractDays(parts(today), PRICE_DEFAULT_DAYS - 1)), to: today },
    };
  }
  const resolved = resolveQueryPeriod(ref, today);
  if ("kind" in resolved) return resolved;
  return { period: resolved.period };
}
