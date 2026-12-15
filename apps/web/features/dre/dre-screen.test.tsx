import { TAX_DISCLAIMER } from "@app/core";
import type { DreLine, DreReport, EstimatedTax } from "@app/core/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DreApi } from "./dre-api";
import { DreView } from "./dre-screen";

const nav = vi.hoisted(() => ({ search: "", push: vi.fn() }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: nav.push }),
  usePathname: () => "/dre",
  useSearchParams: () => new URLSearchParams(nav.search),
}));

const NO_CHANGE = { changePermille: null, direction: null } as const;

function line(over: Partial<DreLine> & Pick<DreLine, "key" | "label" | "amountCents">): DreLine {
  return {
    kind: "line",
    level: 0,
    revenueSharePermille: null,
    previousAmountCents: null,
    change: NO_CHANGE,
    ...over,
  };
}

/** O Resultado de propósito NÃO é a soma das linhas: a tela tem que mostrar o do servidor. */
function report(over: Partial<DreReport> = {}): DreReport {
  return {
    month: "2026-11",
    detail: "groups",
    isEmpty: false,
    lines: [
      line({
        key: "revenue",
        label: "Receita bruta",
        amountCents: 5_230_000,
        revenueSharePermille: 1000,
        previousAmountCents: 4_810_000,
        change: { changePermille: 87, direction: "up" },
        children: [line({ key: "c1", label: "Salão", amountCents: 3_000_000, level: 1 })],
      }),
      line({
        key: "restricted",
        label: "Pessoal (restrito)",
        kind: "restricted",
        amountCents: 1_100_000,
      }),
      line({
        key: "result",
        label: "Resultado operacional",
        kind: "subtotal",
        amountCents: 123_456,
      }),
      line({
        key: "investments",
        label: "Investimentos do mês",
        kind: "informative",
        amountCents: 400_000,
      }),
    ],
    recurringMissing: [{ label: "Energia", restricted: false }],
    ...over,
  };
}

function show(r: DreReport) {
  const api: DreApi = { get: vi.fn().mockResolvedValue(r) };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <DreView ctx={{ tenantId: "t", unitId: "u" }} api={api} today="2026-12-14" />
    </QueryClientProvider>,
  );
  return api;
}

beforeEach(() => {
  nav.search = "month=2026-11";
  nav.push.mockReset();
});

describe("tela da DRE (RF28)", () => {
  it("os totais são os do servidor, não a soma das linhas", async () => {
    show(report());
    const table = await screen.findByRole("table");
    const row = within(table).getByRole("row", { name: /Resultado operacional/ });
    expect(row).toHaveTextContent("R$ 1.234,56");
  });

  it("linha restrita mostra o valor e nenhuma sublinha", async () => {
    show(report());
    const table = await screen.findByRole("table");
    const row = within(table).getByRole("row", { name: /Pessoal \(restrito\)/ });
    expect(row).toHaveTextContent("R$ 11.000,00");
    expect(within(table).queryByText("Salão")).not.toBeNull(); // sublinha de receita existe
    expect(within(table).getAllByRole("row")).toHaveLength(1 + 5); // cabeçalho + 5 linhas
  });

  it("mostra o aviso gerencial e o mês no título", async () => {
    show(report());
    expect(await screen.findByRole("table")).toBeDefined();
    expect(screen.getByText("Relatório gerencial, sem valor fiscal.")).toBeDefined();
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Novembro/2026");
  });

  it("sem estimatedTax não renderiza a linha estimada", async () => {
    show(report());
    await screen.findByRole("table");
    expect(screen.queryByText(/estimado/i)).toBeNull();
  });

  describe("imposto estimado na DRE (RF39.R6)", () => {
    const estimate: EstimatedTax = {
      amountCents: 295_000,
      revenueSharePermille: 56,
      regime: "lucro_presumido",
      months: [
        {
          month: "2026-11",
          regime: "lucro_presumido",
          amountCents: 295_000,
          components: [
            { label: "PIS", amountCents: 34_000 },
            { label: "COFINS", amountCents: 161_000 },
          ],
        },
      ],
      issues: [],
      disclaimer: TAX_DISCLAIMER,
    };
    const withDeductions = (extra: Partial<DreReport> = {}) =>
      report({
        lines: [
          line({ key: "revenue", label: "Receita bruta", amountCents: 5_230_000 }),
          line({
            key: "deductions",
            label: "(−) Deduções",
            amountCents: 690_000,
            children: [
              line({ key: "fees", label: "Taxas sobre as vendas", amountCents: 310_000, level: 1 }),
            ],
          }),
          line({
            key: "net_revenue",
            label: "(=) Receita líquida",
            kind: "subtotal",
            amountCents: 4_540_000,
          }),
        ],
        ...extra,
      });

    it("a linha estimada fica logo abaixo das Deduções, com os componentes e o aviso", async () => {
      show(withDeductions({ estimatedTax: estimate }));
      const table = await screen.findByRole("table");
      const labels = within(table)
        .getAllByRole("row")
        .slice(1)
        .map((row) => within(row).getAllByRole("rowheader")[0]?.textContent ?? "");
      expect(labels).toEqual([
        "Receita bruta",
        "(−) Deduções",
        "Taxas sobre as vendas",
        "Impostos sobre faturamento (estimado)informativo",
        "PIS",
        "COFINS",
        "(=) Receita líquida",
      ]);
      const row = within(table).getByRole("row", {
        name: /Impostos sobre faturamento \(estimado\)/,
      });
      expect(row).toHaveTextContent("R$ 2.950,00");
      expect(row).toHaveTextContent("5,6%");
      expect(screen.getAllByText(TAX_DISCLAIMER).length).toBeGreaterThan(0);
    });

    it("o valor estimado é o do servidor, não a soma dos componentes", async () => {
      show(withDeductions({ estimatedTax: { ...estimate, amountCents: 1 } }));
      const table = await screen.findByRole("table");
      expect(
        within(table).getByRole("row", { name: /Impostos sobre faturamento \(estimado\)/ }),
      ).toHaveTextContent("R$ 0,01");
    });

    it("com issue mostra o motivo e traço no valor, nunca zero", async () => {
      show(
        withDeductions({
          estimatedTax: {
            ...estimate,
            amountCents: null,
            revenueSharePermille: null,
            months: [],
            issues: [{ month: "2026-11", reason: "rule_missing" }],
          },
        }),
      );
      const table = await screen.findByRole("table");
      const row = within(table).getByRole("row", {
        name: /Impostos sobre faturamento \(estimado\)/,
      });
      expect(row).toHaveTextContent("—");
      expect(row).not.toHaveTextContent("R$ 0,00");
      expect(screen.getAllByText("Sem regra de cálculo para 11/2026").length).toBeGreaterThan(0);
    });
  });

  it("lista as despesas recorrentes sem lançamento", async () => {
    show(report());
    expect(await screen.findByText("Energia")).toBeDefined();
  });

  it("mês vazio mostra o aviso de vazio", async () => {
    show(report({ isEmpty: true }));
    expect(await screen.findByText(/Nenhum lançamento em Novembro\/2026/)).toBeDefined();
  });

  it("a troca para Categorias escreve na URL", async () => {
    show(report());
    await screen.findByRole("table");
    screen.getByRole("button", { name: "Categorias" }).click();
    expect(nav.push).toHaveBeenCalledWith("/dre?month=2026-11&detail=categories");
  });
});
