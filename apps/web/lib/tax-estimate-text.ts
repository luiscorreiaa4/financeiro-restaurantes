import type { EstimatedTax } from "@app/core/contracts";

/** "2027-01" → "01/2027". Só formata o mês que o servidor devolveu. */
export function monthText(month: string): string {
  const [year, number] = month.split("-");
  return `${number}/${year}`;
}

/** Motivo de um mês sem estimativa, em texto fixo (RF39.CA03): nunca vira zero. */
export function issueText(issue: EstimatedTax["issues"][number]): string {
  return issue.reason === "rule_missing"
    ? `Sem regra de cálculo para ${monthText(issue.month)}`
    : `Falta um parâmetro para calcular ${monthText(issue.month)}`;
}

const SOURCE_TEXT = {
  history: "RBT12 calculado pelo histórico",
  informed: "RBT12 informado pelo dono",
} as const;

/**
 * Origem do RBT12 do Simples, sem o valor (a receita da empresa inteira não vai a quem não é dono,
 * RF39.R3). Vazio fora do Simples.
 */
export function rbt12SourceTexts(estimate: EstimatedTax): readonly string[] {
  const sources = new Set(estimate.months.map((m) => m.rbt12Source));
  return (["history", "informed"] as const)
    .filter((source) => sources.has(source))
    .map((source) => SOURCE_TEXT[source]);
}
