import type { Period } from "../contracts/period";
import type { BusinessDate } from "../entry/business-date";
import { changeOf, computeIndicators, type PeriodSums } from "./indicators";
import { dayMonth, inUnit, money, percent, periodLabel } from "./whatsapp-format";

// Textos das consultas pelo WhatsApp (E12a). Todos `[PROVISÓRIO – P08]`.

/** `[PROVISÓRIO – P08]` */
export const NO_REPORT_ACCESS_TEXT =
  "Você não tem acesso a resumos pelo WhatsApp. Peça ao dono da conta, se precisar.";
/** `[PROVISÓRIO – P08]` */
export const RESTRICTED_LINE = "Não inclui valores restritos.";
/** `[PROVISÓRIO – P08]` */
export const MIXED_MESSAGE_HINT = "Para consultas, mande a pergunta numa mensagem separada.";
/** `[PROVISÓRIO – P08]` */
export const UNIT_NOT_FOUND_TEXT =
  'Não encontrei essa unidade entre as suas. Diga o nome de uma delas ou mande "geral".';

/** `[PROVISÓRIO – P08]` */
export function quotaExceededText(link: string): string {
  return `As consultas pelo WhatsApp deste mês acabaram. Veja os números no painel: ${link}.`;
}

/** Máximo de lançamentos listados em "meus lançamentos". */
export const MY_ENTRIES_MAX_LINES = 8;
const DESCRIPTION_MAX = 40;

export function summaryText(input: {
  period: Period;
  comparison: Period;
  unitLabel: string;
  current: PeriodSums;
  previous: PeriodSums;
  restricted: boolean;
}): string {
  const label = periodLabel(input.period);
  if (input.current.entryCount === 0) {
    return `Nenhum lançamento de ${label} ${inUnit(input.unitLabel)}.`;
  }
  const cur = computeIndicators(input.current);
  const prev = computeIndicators(input.previous);
  const { changePermille } = changeOf(cur.resultCents, prev.resultCents, "money");
  const variation =
    changePermille === null
      ? ""
      : ` (${percent(changePermille)} sobre ${periodLabel(input.comparison)})`;
  const lines = [
    `Resumo de ${label}, ${input.unitLabel}:`,
    `Receita: ${money(cur.grossRevenueCents)}`,
    `Taxas e deduções: ${money(cur.deductionsCents)}`,
    `Despesas: ${money(cur.operatingExpensesCents)}`,
    `Resultado: ${money(cur.resultCents)}${variation}`,
  ];
  if (input.restricted) lines.push(RESTRICTED_LINE);
  return lines.join("\n");
}

export interface MyEntryLine {
  occurredOn: BusinessDate;
  description: string;
  type: "revenue" | "expense";
  amountCents: number;
}

function truncate(text: string): string {
  const chars = Array.from(text);
  return chars.length <= DESCRIPTION_MAX
    ? text
    : `${chars.slice(0, DESCRIPTION_MAX - 1).join("")}…`;
}

export function myEntriesText(input: {
  period: Period;
  unitLabel: string;
  lines: readonly MyEntryLine[];
  totals: { count: number; revenueCents: number; expenseCents: number };
  panelLink: string;
}): string {
  const shown = input.lines.slice(0, MY_ENTRIES_MAX_LINES);
  const { count, revenueCents, expenseCents } = input.totals;
  const out = [`Seus lançamentos de ${periodLabel(input.period)}, ${input.unitLabel}:`];
  for (const l of shown) {
    const sign = l.type === "revenue" ? "+" : "-";
    out.push(
      `${dayMonth(l.occurredOn)} ${truncate(l.description)} ${sign} ${money(l.amountCents)}`,
    );
  }
  out.push(
    `${count} ${count === 1 ? "lançamento" : "lançamentos"}: receitas ${money(revenueCents)}, despesas ${money(expenseCents)}.`,
  );
  if (count > shown.length) {
    out.push(`e mais ${count - shown.length}. Veja todos no painel: ${input.panelLink}`);
  }
  return out.join("\n");
}
