// Limites do mês de negócio como instantes, para somar registros com `timestamptz`.

const BUSINESS_TIME_ZONE = "America/Sao_Paulo";
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

function zoneParts(instant: number, timeZone: string): Record<string, string> {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(instant);
  return Object.fromEntries(parts.map((part) => [part.type, part.value]));
}

/** Deslocamento do fuso (ms) no instante dado. */
function zoneOffsetMs(instant: number, timeZone: string): number {
  const { year, month, day, hour, minute, second } = zoneParts(instant, timeZone);
  const asUtc = Date.UTC(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute),
    Number(second),
  );
  return asUtc - Math.floor(instant / 1000) * 1000;
}

/** Instante UTC em que começa o mês de `monthOrDate` (`AAAA-MM` ou `AAAA-MM-DD`) no fuso. */
export function monthStartInstant(monthOrDate: string, timeZone = BUSINESS_TIME_ZONE): Date {
  const year = Number(monthOrDate.slice(0, 4));
  const month = Number(monthOrDate.slice(5, 7));
  const guess = Date.UTC(year, month - 1, 1);
  const first = guess - zoneOffsetMs(guess, timeZone);
  // Reconfere com o deslocamento do próprio instante achado (mudança de horário no meio).
  return new Date(guess - zoneOffsetMs(first, timeZone));
}

/** Intervalo `[from, to)` do mês `AAAA-MM`. Lança `RangeError` para mês malformado. */
export function businessMonthRange(
  month: string,
  timeZone = BUSINESS_TIME_ZONE,
): { from: Date; to: Date } {
  if (!MONTH.test(month)) throw new RangeError(`Mês inválido: ${month}`);
  const next = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 1));
  return {
    from: monthStartInstant(month, timeZone),
    to: monthStartInstant(next.toISOString(), timeZone),
  };
}

/** Intervalo `[from, to)` de instantes. */
export interface InstantRange {
  readonly from: Date;
  readonly to: Date;
}

/**
 * Mês da cota de consultas (RF21.R3) em que o instante cai: o de São Paulo, em qualquer unidade. É a
 * única definição, a mesma do canal, do dono e da equipe.
 */
export function quotaMonthAt(now: Date): InstantRange {
  return businessMonthRange(currentBusinessMonth(now));
}

/** Mês de negócio (`AAAA-MM`) em que o instante cai. */
export function currentBusinessMonth(now: Date, timeZone = BUSINESS_TIME_ZONE): string {
  const { year, month } = zoneParts(now.getTime(), timeZone);
  return `${year}-${month}`;
}
