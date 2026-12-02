import type { Period } from "../contracts/period";
import type { BusinessDate } from "../entry/business-date";
import { formatBRL, type Money } from "../money/money";
import { ALL_UNITS_LABEL } from "./whatsapp-query";

// Ajudantes de formatação compartilhados pelos textos do WhatsApp (E12a e E12b). Internos ao pacote.

export function dayMonth(date: BusinessDate): string {
  return `${date.slice(8, 10)}/${date.slice(5, 7)}`;
}

export function periodLabel(period: Period): string {
  return period.from === period.to
    ? dayMonth(period.from)
    : `${dayMonth(period.from)} a ${dayMonth(period.to)}`;
}

/** Dinheiro com sinal; `formatBRL` não trata negativos. */
export function money(cents: number): string {
  return cents < 0 ? `-${formatBRL(-cents as Money)}` : formatBRL(cents as Money);
}

/** Variação com sinal, uma casa decimal (`+12,4%`). */
export function percent(permille: number): string {
  const abs = Math.abs(permille);
  const sign = permille < 0 ? "-" : "+";
  return `${sign}${Math.floor(abs / 10)},${abs % 10}%`;
}

/** Participação sem sinal, uma casa decimal (`26,5%`). */
export function share(permille: number): string {
  return `${Math.floor(permille / 10)},${permille % 10}%`;
}

/** "no" ou "em" antes do rótulo da unidade. */
export function inUnit(unitLabel: string): string {
  return `${unitLabel === ALL_UNITS_LABEL ? "em" : "no"} ${unitLabel}`;
}
