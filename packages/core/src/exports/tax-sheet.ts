import type { EstimateIssue, MonthEstimate } from "../tax/tax";
import type { TaxExportRow } from "./columns";

// Linhas da aba "Imposto estimado" do XLSX (RF39, F12). Função pura: o worker lê, o core monta.

const ISSUE_SITUATIONS: Record<EstimateIssue["reason"], string> = {
  rule_missing: "Sem regra de cálculo",
  param_missing: "Parâmetro ausente",
};

/** Período acima do limite de 24 meses: a aba traz só o aviso e esta linha, sem número algum. */
export const TAX_EXPORT_OVER_LIMIT_ROW: TaxExportRow = {
  month: "",
  regime: null,
  components: {},
  totalCents: null,
  launchedCents: null,
  situation: "Período acima de 24 meses: estimativa não calculada",
};

export interface TaxExportInput {
  readonly months: readonly MonthEstimate[];
  readonly issues: readonly EstimateIssue[];
  /** Imposto já lançado por mês ("AAAA-MM"); mês ausente sai vazio, 0 sai como 0. */
  readonly launched: readonly { readonly month: string; readonly amountCents: number }[];
}

/**
 * Uma linha por mês estimado ou com problema, em ordem. O regime sai de cada mês (o período pode
 * trocar de regime no meio); mês só com problema não tem regime na linha. `componentLabels` é a
 * união dos componentes dos meses, na ordem em que aparecem.
 */
export function buildTaxExportRows(input: TaxExportInput): {
  componentLabels: readonly string[];
  rows: readonly TaxExportRow[];
} {
  const launched = new Map(input.launched.map((item) => [item.month, item.amountCents]));
  const componentLabels: string[] = [];
  const rows: TaxExportRow[] = [];

  for (const estimate of input.months) {
    const components: Record<string, number> = {};
    for (const component of estimate.components) {
      if (!componentLabels.includes(component.label)) componentLabels.push(component.label);
      components[component.label] = (components[component.label] ?? 0) + component.amountCents;
    }
    rows.push({
      month: estimate.month,
      regime: estimate.regime,
      components,
      totalCents: estimate.amountCents,
      launchedCents: launched.get(estimate.month) ?? null,
      situation: "",
    });
  }
  for (const issue of input.issues) {
    rows.push({
      month: issue.month,
      regime: null,
      components: {},
      totalCents: null,
      launchedCents: launched.get(issue.month) ?? null,
      situation: ISSUE_SITUATIONS[issue.reason],
    });
  }
  return { componentLabels, rows: rows.toSorted((a, b) => a.month.localeCompare(b.month)) };
}
