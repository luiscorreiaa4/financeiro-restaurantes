import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type InvoiceItem, InvoiceList } from "./invoice-list";
import {
  type SubscriptionFact,
  type SubscriptionPlanItem,
  SubscriptionView,
} from "./subscription-view";

afterEach(cleanup);

const SAMPLE_FACTS: readonly SubscriptionFact[] = [
  { id: "fact-renewal", label: "Renovação", value: "10/01/2027" },
  { id: "fact-status", label: "Situação", value: "Ativa" },
  { id: "fact-amount", label: "Valor mensal", value: "R$ 149,00" },
];

const COMPLETE_PLAN: SubscriptionPlanItem = {
  id: "plan-z",
  name: "Plano Completo",
  description: "Ideal para operação com múltiplas unidades.",
  priceLabel: "R$ 249,00/mês",
  billingNote: "Cobrança mensal",
  badge: { label: "Disponível", variant: "outline" },
  details: [{ id: "detail-units", label: "Unidades", value: "Até 5 unidades" }],
};

const ESSENTIAL_PLAN: SubscriptionPlanItem = {
  id: "plan-a",
  name: "Plano Essencial",
  priceLabel: "R$ 149,00/mês",
  badge: { label: "Atual", variant: "default" },
  isCurrent: true,
  action: { label: "Plano atual", disabled: true, onSelect: vi.fn() },
};

const OPEN_INVOICE: InvoiceItem = {
  id: "inv-2",
  referenceLabel: "Fatura 02/2027",
  dateLabel: "10/02/2027",
  amountLabel: "R$ 149,00",
  statusLabel: "Em aberto",
  statusVariant: "outline",
  note: "Vencimento previsto",
};

const PAID_INVOICE: InvoiceItem = {
  id: "inv-1",
  referenceLabel: "Fatura 01/2027",
  dateLabel: "10/01/2027",
  amountLabel: "R$ 149,00",
  statusLabel: "Paga",
  statusVariant: "secondary",
};

function expectTouchOnlyTarget(element: HTMLElement) {
  const classes = element.className.split(/\s+/);
  expect(classes).toContain("pointer-coarse:min-h-11");
  expect(classes).toContain("pointer-coarse:min-w-11");
  expect(classes).not.toContain("min-h-11");
  expect(classes).not.toContain("min-w-11");
}

describe("SubscriptionView", () => {
  it("exibe estado de carregamento com título e status acessível", () => {
    render(
      <SubscriptionView
        title="Assinatura"
        description="Resumo comercial da conta."
        state={{ status: "loading", message: "Carregando dados da assinatura..." }}
      />,
    );

    expect(screen.getByRole("heading", { level: 1, name: "Assinatura" })).toBeTruthy();
    const status = screen.getByRole("status");
    expect(status.getAttribute("aria-busy")).toBe("true");
    expect(within(status).getByText("Carregando dados da assinatura...")).toBeTruthy();
  });

  it("exibe estado vazio e dispara ação opcional com alvo de toque apenas em touch", () => {
    const onAction = vi.fn();

    render(
      <SubscriptionView
        title="Assinatura"
        state={{
          status: "empty",
          title: "Sem assinatura ativa",
          description: "Escolha um plano para começar.",
          actionLabel: "Ver planos",
          onAction,
        }}
      />,
    );

    expect(screen.getByText("Sem assinatura ativa")).toBeTruthy();
    const button = screen.getByRole("button", { name: "Ver planos" });
    expectTouchOnlyTarget(button);
    fireEvent.click(button);
    expect(onAction).toHaveBeenCalledTimes(1);
  });

  it("exibe estado de erro com role alert e nova tentativa", () => {
    const onRetry = vi.fn();

    const { rerender } = render(
      <SubscriptionView
        title="Assinatura"
        state={{
          status: "error",
          title: "Não foi possível carregar",
          description: "Tente novamente em instantes.",
          retryLabel: "Tentar novamente",
          onRetry,
        }}
      />,
    );

    const alert = screen.getByRole("alert");
    expect(within(alert).getByText("Não foi possível carregar")).toBeTruthy();
    const retryButton = within(alert).getByRole("button", {
      name: "Tentar novamente",
    });
    expectTouchOnlyTarget(retryButton);
    fireEvent.click(retryButton);
    expect(onRetry).toHaveBeenCalledTimes(1);

    rerender(
      <SubscriptionView
        title="Assinatura"
        state={{
          status: "error",
          title: "Não foi possível carregar",
          description: "Tente novamente em instantes.",
          retryLabel: "Tentar novamente",
          retrying: true,
          onRetry,
        }}
      />,
    );

    const disabledRetry = screen.getByRole("button", {
      name: "Tentar novamente",
    }) as HTMLButtonElement;
    expect(disabledRetry.disabled).toBe(true);
  });

  it("preserva a ordem do servidor para fatos e planos em grade de 1 coluna no celular", () => {
    const onSelectFirst = vi.fn();
    const onSummaryAction = vi.fn();
    const plans: readonly SubscriptionPlanItem[] = [
      { ...COMPLETE_PLAN, action: { label: "Selecionar Completo", onSelect: onSelectFirst } },
      ESSENTIAL_PLAN,
    ];

    const { container } = render(
      <SubscriptionView
        title="Assinatura"
        headingLevel="h2"
        statusBadge={{ label: "Ativa", variant: "secondary" }}
        state={{
          status: "ready",
          summaryTitle: "Resumo atual",
          facts: SAMPLE_FACTS,
          notice: {
            tone: "warning",
            title: "Alteração agendada",
            description: "Válida no próximo ciclo.",
          },
          actions: [{ id: "act-cancel", label: "Cancelar plano", onClick: onSummaryAction }],
          plansSection: {
            title: "Planos disponíveis",
            items: plans,
          },
        }}
      >
        <p>Slot de composição</p>
      </SubscriptionView>,
    );

    expect(screen.getByRole("heading", { level: 2, name: "Assinatura" })).toBeTruthy();
    expect(screen.getByRole("heading", { level: 3, name: "Resumo atual" })).toBeTruthy();
    expect(screen.getByRole("heading", { level: 4, name: "Plano Completo" })).toBeTruthy();
    expect(within(screen.getByRole("note")).getByText("Alteração agendada")).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByText("Slot de composição")).toBeTruthy();

    const factLabels = Array.from(container.querySelectorAll("dl dt")).map((el) => el.textContent);
    expect(factLabels.slice(0, 3)).toEqual(["Renovação", "Situação", "Valor mensal"]);

    const planList = screen.getByRole("list", { name: "Planos disponíveis" });
    expect(planList.className).toContain("grid-cols-1");

    const [firstPlanItem, secondPlanItem] = within(planList).getAllByRole("listitem");
    if (!firstPlanItem || !secondPlanItem) throw new Error("Esperava dois planos");
    expect(firstPlanItem.textContent).toContain("Plano Completo");
    expect(secondPlanItem.textContent).toContain("Plano Essencial");
    expect(secondPlanItem.getAttribute("aria-current")).toBe("true");

    const summaryAction = screen.getByRole("button", { name: "Cancelar plano" });
    expectTouchOnlyTarget(summaryAction);
    fireEvent.click(summaryAction);
    expect(onSummaryAction).toHaveBeenCalledTimes(1);

    const firstPlanButton = within(firstPlanItem).getByRole("button", {
      name: "Selecionar Completo",
    });
    expectTouchOnlyTarget(firstPlanButton);
    fireEvent.click(firstPlanButton);
    expect(onSelectFirst).toHaveBeenCalledTimes(1);
  });

  it("usa role alert em aviso destrutivo e trata indisponível e lista de planos vazia", () => {
    const onRetry = vi.fn();
    const { rerender } = render(
      <SubscriptionView
        title="Assinatura"
        state={{
          status: "unavailable",
          title: "Serviço indisponível",
          description: "Consulte novamente mais tarde.",
          retryLabel: "Tentar novamente",
          onRetry,
        }}
      />,
    );

    expect(screen.getByText("Serviço indisponível")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Tentar novamente" }));
    expect(onRetry).toHaveBeenCalledTimes(1);

    rerender(
      <SubscriptionView
        title="Assinatura"
        state={{
          status: "ready",
          summaryTitle: "Resumo atual",
          facts: [],
          notice: {
            tone: "destructive",
            title: "Pagamento vencido",
            description: "Regularize para retomar o acesso completo.",
          },
          plansSection: {
            title: "Planos disponíveis",
            items: [],
            emptyTitle: "Sem planos no momento",
          },
        }}
      />,
    );

    expect(within(screen.getByRole("alert")).getByText("Pagamento vencido")).toBeTruthy();
    expect(screen.getByText("Sem planos no momento")).toBeTruthy();
  });

  it("não duplica role status quando aviso de aviso prévio compõe com InvoiceList carregando", () => {
    render(
      <SubscriptionView
        title="Assinatura"
        state={{
          status: "ready",
          summaryTitle: "Resumo atual",
          facts: SAMPLE_FACTS,
          notice: {
            tone: "warning",
            title: "Alteração agendada",
            description: "Válida no próximo ciclo.",
          },
        }}
      >
        <InvoiceList
          title="Faturas"
          state={{ status: "loading", message: "Carregando faturas..." }}
        />
      </SubscriptionView>,
    );

    const statusRegions = screen.getAllByRole("status");
    expect(statusRegions).toHaveLength(1);
    expect(statusRegions[0]?.getAttribute("aria-busy")).toBe("true");
  });
});

describe("InvoiceList", () => {
  it("exibe estados de carregamento, vazio, indisponível e erro com nova tentativa", () => {
    const onRetry = vi.fn();
    const { rerender } = render(
      <InvoiceList
        title="Faturas"
        state={{ status: "loading", message: "Carregando faturas..." }}
      />,
    );

    expect(screen.getByRole("status").getAttribute("aria-busy")).toBe("true");

    rerender(
      <InvoiceList
        title="Faturas"
        state={{
          status: "empty",
          title: "Nenhuma fatura",
          description: "Sem cobranças emitidas.",
        }}
      />,
    );
    expect(screen.getByText("Nenhuma fatura")).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();

    rerender(
      <InvoiceList
        title="Faturas"
        state={{
          status: "unavailable",
          title: "Histórico indisponível",
          description: "Indisponibilidade temporária.",
          retryLabel: "Recarregar",
          onRetry,
        }}
      />,
    );
    expect(screen.queryByRole("status")).toBeNull();
    const reloadButton = screen.getByRole("button", { name: "Recarregar" });
    expectTouchOnlyTarget(reloadButton);
    fireEvent.click(reloadButton);
    expect(onRetry).toHaveBeenCalledTimes(1);

    rerender(
      <InvoiceList
        title="Faturas"
        state={{
          status: "error",
          title: "Erro ao carregar faturas",
          description: "Verifique e tente novamente.",
          retryLabel: "Tentar novamente",
          onRetry,
        }}
      />,
    );
    expect(screen.getByRole("alert")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Tentar novamente" }));
    expect(onRetry).toHaveBeenCalledTimes(2);
  });

  it("renderiza tabela no desktop e cartões no celular na ordem exata do servidor", () => {
    const onSelectFirst = vi.fn();
    const items: readonly InvoiceItem[] = [
      { ...OPEN_INVOICE, action: { label: "Detalhes", onSelect: onSelectFirst } },
      PAID_INVOICE,
    ];

    render(
      <InvoiceList
        title="Faturas"
        description="Histórico exibido na ordem do servidor."
        state={{ status: "ready", items }}
      />,
    );

    const table = screen.getByRole("table", { name: "Faturas" });
    const [, firstRow, secondRow] = within(table).getAllByRole("row");
    if (!firstRow || !secondRow) throw new Error("Esperava duas linhas de fatura");
    expect(firstRow.textContent).toContain("Fatura 02/2027");
    expect(secondRow.textContent).toContain("Fatura 01/2027");
    expect(secondRow.textContent).toContain("—");

    const desktopAction = within(firstRow).getByRole("button", { name: "Detalhes" });
    expectTouchOnlyTarget(desktopAction);
    fireEvent.click(desktopAction);
    expect(onSelectFirst).toHaveBeenCalledTimes(1);

    const mobileList = screen.getByRole("list", { name: "Faturas" });
    expect(mobileList.className).toContain("grid-cols-1");
    const [firstCard, secondCard] = within(mobileList).getAllByRole("listitem");
    if (!firstCard || !secondCard) throw new Error("Esperava dois cartões de fatura");
    expect(firstCard.textContent).toContain("Fatura 02/2027");
    expect(secondCard.textContent).toContain("Fatura 01/2027");

    const mobileAction = within(firstCard).getByRole("button", { name: "Detalhes" });
    expectTouchOnlyTarget(mobileAction);
    fireEvent.click(mobileAction);
    expect(onSelectFirst).toHaveBeenCalledTimes(2);
  });

  it("exibe fallback quando o estado ready recebe lista vazia", () => {
    render(
      <InvoiceList
        title="Faturas"
        state={{
          status: "ready",
          items: [],
          emptyTitle: "Sem faturas registradas",
        }}
      />,
    );

    expect(screen.getByText("Sem faturas registradas")).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();
  });
});
