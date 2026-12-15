import { describe, expect, it } from "vitest";
import type { EstimateIssue, MonthEstimate } from "../tax/tax";
import { TAX_EXPORT_COLUMNS, taxExportColumns } from "./columns";
import { buildTaxExportRows, TAX_EXPORT_OVER_LIMIT_ROW } from "./tax-sheet";

const simples = (month: string, amountCents: number): MonthEstimate => ({
  month,
  regime: "simples_nacional",
  amountCents,
  components: [{ label: "Simples Nacional", amountCents }],
  rbt12Source: "history",
});

const presumido = (month: string): MonthEstimate => ({
  month,
  regime: "lucro_presumido",
  amountCents: 1_000,
  components: [
    { label: "PIS", amountCents: 100 },
    { label: "COFINS", amountCents: 900 },
  ],
});

function cells(labels: readonly string[], row: ReturnType<typeof buildTaxExportRows>["rows"][0]) {
  return Object.fromEntries(taxExportColumns(labels).map((c) => [c.label, c.value(row)]));
}

describe("colunas da aba Imposto estimado", () => {
  it("sem componentes: Mês, Regime, Total estimado, Imposto lançado e Situação", () => {
    expect(TAX_EXPORT_COLUMNS.map((c) => c.label)).toEqual([
      "Mês",
      "Regime",
      "Total estimado",
      "Imposto lançado",
      "Situação",
    ]);
  });

  it("os componentes entram entre o Regime e o Total, e dinheiro é do tipo money", () => {
    const columns = taxExportColumns(["PIS", "COFINS"]);
    expect(columns.map((c) => c.label)).toEqual([
      "Mês",
      "Regime",
      "PIS",
      "COFINS",
      "Total estimado",
      "Imposto lançado",
      "Situação",
    ]);
    expect(columns.filter((c) => c.type === "money").map((c) => c.label)).toEqual([
      "PIS",
      "COFINS",
      "Total estimado",
      "Imposto lançado",
    ]);
  });
});

describe("buildTaxExportRows", () => {
  it("uma linha por mês, em ordem, com o imposto lançado de cada mês (0 é válido)", () => {
    const { rows, componentLabels } = buildTaxExportRows({
      months: [simples("2026-11", 5_000), simples("2026-10", 4_000)],
      issues: [],
      launched: [
        { month: "2026-10", amountCents: 0 },
        { month: "2026-11", amountCents: 3_000 },
      ],
    });
    expect(componentLabels).toEqual(["Simples Nacional"]);
    expect(rows.map((r) => cells(componentLabels, r))).toEqual([
      {
        Mês: "10/2026",
        Regime: "Simples Nacional",
        "Simples Nacional": 4_000,
        "Total estimado": 4_000,
        "Imposto lançado": 0,
        Situação: "",
      },
      {
        Mês: "11/2026",
        Regime: "Simples Nacional",
        "Simples Nacional": 5_000,
        "Total estimado": 5_000,
        "Imposto lançado": 3_000,
        Situação: "",
      },
    ]);
  });

  it("troca de regime: componentes de cada mês, célula vazia onde o regime não tem o componente", () => {
    const { rows, componentLabels } = buildTaxExportRows({
      months: [simples("2026-10", 4_000), presumido("2026-11")],
      issues: [],
      launched: [],
    });
    expect(componentLabels).toEqual(["Simples Nacional", "PIS", "COFINS"]);
    expect(cells(componentLabels, rows[0] as never)).toMatchObject({
      "Simples Nacional": 4_000,
      PIS: null,
      COFINS: null,
    });
    expect(cells(componentLabels, rows[1] as never)).toMatchObject({
      Regime: "Lucro Presumido",
      "Simples Nacional": null,
      PIS: 100,
      COFINS: 900,
      "Imposto lançado": null,
    });
  });

  it("mês com problema mostra o motivo e o total vazio, nunca zero", () => {
    const issues: EstimateIssue[] = [
      { month: "2027-01", reason: "rule_missing" },
      { month: "2027-02", reason: "param_missing" },
    ];
    const { rows, componentLabels } = buildTaxExportRows({
      months: [simples("2026-12", 9_000)],
      issues,
      launched: [{ month: "2027-01", amountCents: 700 }],
    });
    expect(rows.map((r) => r.month)).toEqual(["2026-12", "2027-01", "2027-02"]);
    expect(cells(componentLabels, rows[1] as never)).toMatchObject({
      Mês: "01/2027",
      Regime: "",
      "Simples Nacional": null,
      "Total estimado": null,
      "Imposto lançado": 700,
      Situação: "Sem regra de cálculo",
    });
    expect(cells(componentLabels, rows[2] as never)).toMatchObject({
      "Total estimado": null,
      Situação: "Parâmetro ausente",
    });
  });

  it("sem meses e sem problemas: nenhuma linha", () => {
    expect(buildTaxExportRows({ months: [], issues: [], launched: [] })).toEqual({
      componentLabels: [],
      rows: [],
    });
  });

  it("linha do período acima do limite não traz número", () => {
    expect(TAX_EXPORT_OVER_LIMIT_ROW).toMatchObject({
      month: "",
      totalCents: null,
      launchedCents: null,
      situation: "Período acima de 24 meses: estimativa não calculada",
    });
    expect(TAX_EXPORT_OVER_LIMIT_ROW.components).toEqual({});
  });
});
