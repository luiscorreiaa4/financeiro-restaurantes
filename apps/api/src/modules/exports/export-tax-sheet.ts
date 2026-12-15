import {
  type Actor,
  buildTaxExportRows,
  can,
  reportScopeFor,
  TAX_DISCLAIMER,
  TAX_EXPORT_COLUMNS,
  TAX_EXPORT_OVER_LIMIT_ROW,
  TAX_EXPORT_SHEET_NAME,
  type TaxExportRow,
  taxExportColumns,
} from "@app/core";
import { type Period, periodWithinLimit } from "@app/core/contracts";
import type { reportReader, TaxRepo, Transaction } from "@app/db";
import type { ExportSheet } from "../../infra/exports/export-writers";
import { estimateForPeriod } from "../reports/tax-estimate";

export interface TaxSheetDeps {
  readonly taxRepo: TaxRepo;
  readonly reportReader: Pick<typeof reportReader, "revenueByMonth">;
}

export interface TaxSheetInput {
  readonly tenantId: string;
  readonly actor: Actor;
  /** Unidade escolhida no pedido (`"all"` = todas as de acesso), a mesma do recorte da exportação. */
  readonly activeUnitId: string;
  readonly requestedUnitIds?: readonly string[] | undefined;
  /** O filtro de datas da exportação. */
  readonly period: Period;
}

/**
 * Aba "Imposto estimado" do XLSX (RF39, desenho 6.5), ou `null` = sem a aba. Roda no `tx` do
 * pedido (um `withTenant` só; nunca abre outro).
 *
 * Falha fechado: sem `report:view` (a estimativa exige a mesma permissão do painel, RF39.R1, e
 * quem só tem `export:data` não a recebe), com unidade fora do acesso ou com a opção desligada, não
 * há aba. O recorte (unidades e folha) é o `reportScopeFor` do ator: a receita e o imposto lançado
 * saem só do que ele vê, e o RBT12 do Simples (da empresa inteira) nunca entra na aba, só o
 * resultado.
 *
 * Período acima de 24 meses (o mesmo limite dos filtros e do dashboard): NÃO calcula. A aba traz o
 * aviso e uma linha sem número. Os filtros do pedido já respeitam o limite (`entryFiltersSchema`),
 * então é uma guarda: o custo da estimativa cresce com os meses.
 */
export async function loadTaxSheet(
  tx: Transaction,
  deps: TaxSheetDeps,
  input: TaxSheetInput,
): Promise<ExportSheet<TaxExportRow> | null> {
  const { actor, period } = input;
  // Defesa em profundidade: `reportScopeFor` abaixo também nega quem não tem `report:view`. A
  // guarda explícita fica para o caso de o recorte um dia deixar de checar a permissão.
  if (!can(actor, "report:view")) return null;
  const scope = reportScopeFor({
    actor,
    activeUnitId: input.activeUnitId,
    ...(input.requestedUnitIds === undefined ? {} : { requestedUnitIds: input.requestedUnitIds }),
  });
  if (!scope.ok) return null;

  // `loadSettingsIn` roda duas vezes no mesmo `tx` (aqui e dentro de `estimateForPeriod`). Em READ
  // COMMITTED, se o dono desligar a opção entre as duas leituras, `estimateForPeriod` devolve
  // `null` e a aba sai só com o aviso: nenhum número vaza, e a próxima exportação já vem sem aba.
  const settings = await deps.taxRepo.loadSettingsIn(tx, input.tenantId);
  if (!settings.enabled) return null;

  const sheet = (
    rows: readonly TaxExportRow[],
    componentLabels: readonly string[] = [],
  ): ExportSheet<TaxExportRow> => ({
    name: TAX_EXPORT_SHEET_NAME,
    columns: componentLabels.length === 0 ? TAX_EXPORT_COLUMNS : taxExportColumns(componentLabels),
    rows,
    notice: TAX_DISCLAIMER,
  });

  if (!periodWithinLimit(period.from, period.to)) return sheet([TAX_EXPORT_OVER_LIMIT_ROW]);

  const estimate = await estimateForPeriod(tx, deps, input.tenantId, scope.value, period);
  // Opção ligada, mas nenhum mês do período dentro de um regime já iniciado: só o aviso.
  if (estimate === null) return sheet([]);
  const launched = await deps.taxRepo.launchedTaxByMonth(tx, scope.value, period);
  const { componentLabels, rows } = buildTaxExportRows({
    months: estimate.months,
    issues: estimate.issues,
    launched,
  });
  return sheet(rows, componentLabels);
}
