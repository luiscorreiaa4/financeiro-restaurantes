import {
  type EstimateIssue,
  estimateTax,
  type MonthEstimate,
  type ReportScope,
  resolveRbt12,
  sumEstimates,
  TAX_DISCLAIMER,
  type TaxSettingsPeriod,
} from "@app/core";
import { type EstimatedTax, estimatedTaxSchema, type Period } from "@app/core/contracts";
import type { reportReader, TaxRepo, Transaction } from "@app/db";

export interface TaxEstimateDeps {
  readonly taxRepo: TaxRepo;
  readonly reportReader: Pick<typeof reportReader, "revenueByMonth">;
}

/** Último dia do mês "AAAA-MM", como data de negócio. */
function lastDayOf(month: string): string {
  const [year, number] = month.split("-").map(Number) as [number, number];
  const day = new Date(Date.UTC(year, number, 0)).getUTCDate();
  return `${month}-${String(day).padStart(2, "0")}`;
}

/** O valor guardado vem de jsonb: só inteiro seguro e não negativo vale como informado. */
function informedRbt12(params: Readonly<Record<string, number>>): number | undefined {
  const value: unknown = params.rbt12Cents;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/**
 * Configuração vigente no último dia do mês; `undefined` = o regime ainda não tinha começado ou a
 * linha mais recente até o mês é "não sei" (o mês não herda o regime de antes).
 */
function settingOf(
  periods: readonly TaxSettingsPeriod[],
  undecidedFrom: readonly string[],
  month: string,
): TaxSettingsPeriod | undefined {
  const closing = lastDayOf(month);
  const period = periods
    .filter((candidate) => candidate.validFrom <= closing)
    .toSorted((a, b) => b.validFrom.localeCompare(a.validFrom))[0];
  const undecided = undecidedFrom
    .filter((from) => from <= closing)
    .toSorted()
    .at(-1);
  if (undecided !== undefined && (period === undefined || undecided > period.validFrom)) {
    return undefined;
  }
  return period;
}

/**
 * Imposto estimado do período (RF39, desenho 6.4), mês civil a mês civil. `null` = opção
 * desligada, ou nenhum mês do período dentro de um regime já iniciado: a chave `estimatedTax`
 * não sai na resposta (RF39.CA01).
 *
 * Tudo roda no `tx` de quem chama (`loadSettingsIn`, `loadRulesIn`, as somas e o histórico do
 * RBT12): a rota segura uma conexão do pool e uma segunda por requisição travaria o pool sob carga.
 * Nunca use aqui `loadSettings` ou `loadRules`, que abrem outro `withTenant`.
 *
 * A receita é a do recorte do ator; o RBT12 do Simples é o da EMPRESA inteira. O valor do RBT12
 * nunca entra no resultado, só a origem (`history` ou `informed`).
 */
export async function estimateForPeriod(
  tx: Transaction,
  deps: TaxEstimateDeps,
  tenantId: string,
  scope: ReportScope,
  period: Period,
): Promise<EstimatedTax | null> {
  const settings = await deps.taxRepo.loadSettingsIn(tx, tenantId);
  if (!settings.enabled) return null;
  const rules = await deps.taxRepo.loadRulesIn(tx);
  const revenue = await deps.reportReader.revenueByMonth(tx, scope, period);

  const months: MonthEstimate[] = [];
  const issues: EstimateIssue[] = [];
  let regime: TaxSettingsPeriod["regime"] | null = null;
  let grossRevenueCents = 0;

  for (const { month, grossRevenueCents: revenueCents } of revenue) {
    const setting = settingOf(settings.periods, settings.undecidedFrom, month);
    if (setting === undefined) continue;
    // O % da receita usa só os meses dentro de um regime já iniciado (os anteriores não diluem).
    grossRevenueCents += revenueCents;
    regime = setting.regime;

    // Cópia: os parâmetros guardados da configuração não mudam.
    let params: Readonly<Record<string, number>> = setting.params;
    let rbt12Source: MonthEstimate["rbt12Source"];
    if (setting.regime === "simples_nacional") {
      const history = await deps.taxRepo.companyRevenueHistory(tx, tenantId, month);
      const rbt12 = resolveRbt12({ ...history, informedCents: informedRbt12(setting.params) });
      if (rbt12 === null) {
        issues.push({ month, reason: "param_missing" });
        continue;
      }
      params = { ...setting.params, rbt12Cents: rbt12.cents };
      rbt12Source = rbt12.source;
    }

    const estimate = estimateTax({
      enabled: true,
      month,
      revenueCents,
      settings: [{ ...setting, params }],
      rules,
    });
    if (!estimate.ok) {
      // `TaxRuleNotFound` também sai do Simples com RBT12 acima da última faixa (R$ 4,8 mi): vira
      // `rule_missing`. Qualquer outro código (`TaxParamMissing`) vira `param_missing`.
      issues.push({
        month,
        reason: estimate.error.code === "TaxRuleNotFound" ? "rule_missing" : "param_missing",
      });
      continue;
    }
    if (estimate.value === null) continue;
    months.push({
      month,
      regime: setting.regime,
      amountCents: estimate.value.totalCents,
      components: estimate.value.components,
      ...(rbt12Source === undefined ? {} : { rbt12Source }),
    });
  }

  if (regime === null) return null;
  return estimatedTaxSchema.parse({
    ...sumEstimates(months, issues, grossRevenueCents),
    regime,
    months,
    issues,
    disclaimer: TAX_DISCLAIMER,
  });
}
