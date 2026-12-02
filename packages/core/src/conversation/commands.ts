export type Command = "undo" | "help" | "cancel" | "support" | "switch_unit" | "switch_tenant";

const COMMANDS: Record<string, Command> = {
  desfazer: "undo",
  ajuda: "help",
  cancelar: "cancel",
  suporte: "support",
  "trocar unidade": "switch_unit",
  "trocar empresa": "switch_tenant",
};

/**
 * Reconhece os comandos `desfazer`, `ajuda`, `cancelar` e `suporte`, ignorando caixa, acento, espaços nas
 * pontas ou repetidos e pontuação final ("Desfazer!", "  AJUDA  ", "ajúda?").
 * A mensagem inteira precisa ser o comando: "desfazer o almoço" não é comando.
 */
export function parseCommand(text: string): Command | null {
  return COMMANDS[normalizeCommandText(text)] ?? null;
}

/** Sem acento, minúsculo, pontuação e espaços colapsados: base de comandos e atalhos. */
function normalizeCommandText(text: string): string {
  return text
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[\s.!?,;:]+/g, " ")
    .trim();
}

export type SummaryShortcutPeriod = "today" | "this_week" | "this_month";
export interface SummaryShortcut {
  readonly period: SummaryShortcutPeriod;
  readonly all: boolean;
}

const SUMMARY_PERIODS: Record<string, SummaryShortcutPeriod> = {
  "de hoje": "today",
  hoje: "today",
  "do dia": "today",
  "da semana": "this_week",
  semana: "this_week",
  "do mes": "this_month",
  mes: "this_month",
};

/**
 * Atalho "resumo de hoje|do dia|da semana|do mês" (com " geral" no fim para todas as unidades).
 * Como `parseCommand`, a mensagem inteira precisa ser o atalho.
 */
export function parseSummaryShortcut(text: string): SummaryShortcut | null {
  const normalized = normalizeCommandText(text);
  if (!normalized.startsWith("resumo ")) return null;
  let rest = normalized.slice("resumo ".length);
  let all = false;
  if (rest.endsWith(" geral")) {
    all = true;
    rest = rest.slice(0, -" geral".length);
  }
  const period = SUMMARY_PERIODS[rest];
  return period === undefined ? null : { period, all };
}
