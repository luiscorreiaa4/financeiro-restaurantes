import type {
  InternalAccountDetail,
  InternalAccountItem,
  InternalHealth,
  InternalUsage,
} from "@app/core/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api/client";
import { AccountDetailScreen } from "./account-detail-screen";
import { AccountsScreen } from "./accounts-screen";
import { AlertsScreen } from "./alerts-screen";
import { HealthScreen } from "./health-screen";
import type { InternalApi } from "./internal-api";
import { UsageScreen } from "./usage-screen";

const nav = vi.hoisted(() => ({ pathname: "/interno", search: "", push: vi.fn() }));

vi.mock("next/navigation", () => ({
  usePathname: () => nav.pathname,
  useRouter: () => ({ push: nav.push }),
  useSearchParams: () => new URLSearchParams(nav.search),
}));

const ID = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
const AT = "2026-12-16T15:30:00.000Z";
const NOW = new Date("2026-12-16T12:00:00.000Z");

const account: InternalAccountItem = {
  id: ID,
  name: "Cantina do Centro",
  plan: "trial",
  status: "active",
  createdAt: AT,
  unitCount: 2,
  activeUserCount: 3,
  lastEntryAt: null,
  hasAlert: true,
};

const detail: InternalAccountDetail = {
  ...account,
  cnpj: "11222333000181",
  trialStartedAt: AT,
  trialEndsAt: AT,
  units: [{ id: ID, name: "Centro", status: "inactive" }],
  members: [{ userId: ID, name: "Ana", email: "ana@exemplo.com", role: "owner", status: "active" }],
  limits: {
    overrides: { monthlyLimitUsdMicros: null, perMessageRefUsdMicros: null, queriesPerMonth: null },
    effective: {
      monthlyLimitUsdMicros: 5_000_000,
      perMessageRefUsdMicros: 15_000,
      perMessageMinMessages: 30,
      queriesPerMonth: 300,
    },
  },
};

// O total (9.000.000) é de propósito diferente da soma das linhas (30.000).
const usage: InternalUsage = {
  month: "2026-12",
  items: [
    {
      tenant: { id: ID, name: "Cantina do Centro" },
      llmCostUsdMicros: 20_000,
      transcriptionCostUsdMicros: 10_000,
      totalCostUsdMicros: 30_000,
      processedMessages: 0,
      averageCostPerMessageUsdMicros: null,
      queriesUsed: 240,
      queriesQuota: 300,
      queriesRatioPermille: 800,
    },
  ],
  totals: {
    llmCostUsdMicros: 6_000_000,
    transcriptionCostUsdMicros: 3_000_000,
    totalCostUsdMicros: 9_000_000,
    processedMessages: 77,
    averageCostPerMessageUsdMicros: 15_000,
  },
};

const health: InternalHealth = {
  queuedCount: 4,
  averageProcessingMs: 1_500,
  failures: [
    {
      id: ID,
      receivedAt: AT,
      type: "audio",
      tenant: { id: ID, name: "Cantina do Centro" },
      errorCode: "Error:ETIMEDOUT",
    },
    {
      id: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c",
      receivedAt: AT,
      type: "text",
      tenant: null,
      errorCode: null,
    },
  ],
  sendFailures: [
    { occurredAt: AT, tenant: null, errorCode: 131047, errorTitle: "Re-engagement message" },
  ],
};

function mount(node: ReactNode) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={queryClient}>{node}</QueryClientProvider>);
}

const api = (partial: Partial<InternalApi>) => partial as InternalApi;

beforeEach(() => {
  nav.pathname = "/interno";
  nav.search = "";
  nav.push.mockClear();
});

describe("contas", () => {
  it("mostra a empresa com o marcador de alerta e o link do detalhe", async () => {
    const accounts = vi.fn(async () => ({ items: [account], nextCursor: null }));
    mount(<AccountsScreen api={api({ accounts })} />);
    const table = await screen.findByRole("table");
    expect(
      within(table).getByRole("link", { name: "Cantina do Centro" }).getAttribute("href"),
    ).toBe(`/interno/contas/${ID}`);
    expect(within(table).getByText("Alerta de custo")).toBeTruthy();
    expect(within(table).getByText("Sem lançamento")).toBeTruthy();
  });

  it("a busca vai para a URL e a lista lê a busca da URL", async () => {
    nav.search = "q=cantina";
    const accounts = vi.fn(async () => ({ items: [], nextCursor: null }));
    mount(<AccountsScreen api={api({ accounts })} />);
    expect(await screen.findByText("Nenhuma empresa encontrada.")).toBeTruthy();
    expect(accounts).toHaveBeenCalledWith({ q: "cantina", cursor: undefined });

    const box = screen.getByRole("searchbox");
    await userEvent.clear(box);
    await userEvent.type(box, "1234{enter}");
    expect(nav.push).toHaveBeenCalledWith("/interno?q=1234");
  });

  it("carrega a página seguinte pelo cursor", async () => {
    const accounts = vi
      .fn()
      .mockResolvedValueOnce({ items: [account], nextCursor: "abc" })
      .mockResolvedValueOnce({ items: [], nextCursor: null });
    mount(<AccountsScreen api={api({ accounts })} />);
    await userEvent.click(await screen.findByRole("button", { name: "Carregar mais" }));
    expect(accounts).toHaveBeenLastCalledWith({ q: undefined, cursor: "abc" });
  });

  it("erro mostra o texto fixo, nunca a mensagem da API", async () => {
    const accounts = vi.fn(async () => {
      throw new ApiError("SELECT * FROM segredo", 400, { code: "invalid_request" });
    });
    mount(<AccountsScreen api={api({ accounts })} />);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Não entendemos o pedido");
    expect(alert.textContent).not.toContain("segredo");
  });
});

describe("detalhe da conta", () => {
  it("mostra CNPJ, teste, unidades e pessoas", async () => {
    mount(<AccountDetailScreen id={ID} api={api({ account: vi.fn(async () => detail) })} />);
    expect(
      await screen.findByRole("heading", { level: 1, name: "Cantina do Centro" }),
    ).toBeTruthy();
    expect(screen.getByText("11.222.333/0001-81")).toBeTruthy();
    expect(screen.getByText("Inativa")).toBeTruthy();
    expect(screen.getByText("ana@exemplo.com")).toBeTruthy();
    expect(screen.getByText("Dono · Ativo")).toBeTruthy();
  });
});

describe("custos", () => {
  const usageFn = () => vi.fn(async (_month: string) => usage);

  it("os totais são os do servidor e a média sem mensagem é um traço", async () => {
    nav.search = "mes=2026-12";
    mount(<UsageScreen api={api({ usage: usageFn() })} now={NOW} />);
    const totals = await screen.findByRole("group", { name: "Total geral" });
    expect(totals.textContent).toContain("US$ 9,0000");
    expect(totals.textContent).toContain("US$ 0,0150");
    expect(totals.textContent).toContain("77");

    const table = screen.getByRole("table");
    expect(within(table).getByText("US$ 0,0300")).toBeTruthy();
    expect(within(table).getByText("—")).toBeTruthy();
    expect(within(table).getByText("240 de 300 (80,0%)")).toBeTruthy();
  });

  it("sem mês na URL usa o mês corrente; trocar o mês vai para a URL", async () => {
    nav.pathname = "/interno/custos";
    const fn = usageFn();
    mount(<UsageScreen api={api({ usage: fn })} now={NOW} />);
    await screen.findByRole("table");
    expect(fn).toHaveBeenCalledWith("2026-12");

    const month = screen.getByLabelText("Mês") as HTMLInputElement;
    const { fireEvent } = await import("@testing-library/react");
    fireEvent.change(month, { target: { value: "2026-11" } });
    expect(nav.push).toHaveBeenCalledWith("/interno/custos?mes=2026-11");
  });
});

describe("saúde", () => {
  it("falha mostra horário, tipo, empresa e código, sem conteúdo", async () => {
    mount(<HealthScreen api={api({ health: vi.fn(async () => health) })} />);
    const table = await screen.findByRole("table", { name: "Mensagens com falha" });
    const rows = within(table).getAllByRole("row");
    expect(rows[1]?.textContent).toContain("16/12/2026 12:30");
    expect(rows[1]?.textContent).toContain("Áudio");
    expect(rows[1]?.textContent).toContain("Cantina do Centro");
    expect(rows[1]?.textContent).toContain("Error:ETIMEDOUT");
    expect(rows[2]?.textContent).toContain("Não identificada");
    expect(screen.getByRole("group", { name: "Processamento" }).textContent).toContain("1,5 s");
    const sends = screen.getByRole("table", { name: "Falhas de envio" });
    expect(sends.textContent).toContain("131047");
    expect(sends.textContent).toContain("Re-engagement message");
  });

  it("sem falhas diz que não há", async () => {
    const empty = { queuedCount: 0, averageProcessingMs: null, failures: [], sendFailures: [] };
    mount(<HealthScreen api={api({ health: vi.fn(async () => empty) })} />);
    expect(await screen.findByText("Nenhuma mensagem com falha.")).toBeTruthy();
    expect(screen.getByText("Nenhuma falha de envio.")).toBeTruthy();
    expect(screen.getByRole("group", { name: "Processamento" }).textContent).toContain("—");
  });
});

describe("alertas", () => {
  it("lista o alerta do mês com o valor e o limite", async () => {
    nav.search = "mes=2026-11";
    const alerts = vi.fn(async () => ({
      month: "2026-11",
      items: [
        {
          id: ID,
          tenant: { id: ID, name: "Cantina do Centro" },
          kind: "monthly_cost" as const,
          valueUsdMicros: 5_200_000,
          thresholdUsdMicros: 5_000_000,
          createdAt: AT,
        },
      ],
    }));
    mount(<AlertsScreen api={api({ alerts })} now={NOW} />);
    expect(await screen.findByText("Custo do mês")).toBeTruthy();
    expect(screen.getByText("US$ 5,2000")).toBeTruthy();
    expect(screen.getByText("US$ 5,0000")).toBeTruthy();
    expect(alerts).toHaveBeenCalledWith("2026-11");
  });
});
