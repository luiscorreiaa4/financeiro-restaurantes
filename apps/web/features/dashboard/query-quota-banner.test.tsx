import type { QueryQuota } from "@app/core/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { meFixture } from "@/lib/api/me-fixture";
import type { QueryQuotaApi } from "./query-quota-api";
import { QueryQuotaBanner } from "./query-quota-banner";

function ownerMe() {
  const me = meFixture();
  return {
    ...me,
    context: { ...me.context, allowedActions: [...me.context.allowedActions, "usage:view"] },
  };
}

function fakeApi(quota: QueryQuota): QueryQuotaApi {
  return { get: vi.fn(async () => quota) };
}

function mount(me: ReturnType<typeof meFixture>, api: QueryQuotaApi) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <QueryQuotaBanner me={me} api={api} />
    </QueryClientProvider>,
  );
}

describe("faixa de aviso da cota de consultas (RF21.R3)", () => {
  it("com warn mostra o uso e a cota que o servidor entregou, sem calcular nada", async () => {
    // 12 de 40 não é 80%: a tela confia no `warn` do servidor e só formata os números.
    const api = fakeApi({ used: 12, quota: 40, ratioPermille: 300, warn: true });
    mount(ownerMe(), api);

    expect(
      await screen.findByText(
        "Você usou 12 de 40 consultas pelo WhatsApp neste mês. No painel não há limite.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/%/)).not.toBeInTheDocument();
  });

  it("formata milhar com ponto", async () => {
    mount(ownerMe(), fakeApi({ used: 1_000, quota: 1_250, ratioPermille: 800, warn: true }));
    expect(
      await screen.findByText(/Você usou 1\.000 de 1\.250 consultas pelo WhatsApp/),
    ).toBeInTheDocument();
  });

  it("sem warn a faixa não aparece", async () => {
    const api = fakeApi({ used: 239, quota: 300, ratioPermille: 796, warn: false });
    const { container } = mount(ownerMe(), api);

    await waitFor(() => expect(api.get).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(container).toBeEmptyDOMElement());
    expect(screen.queryByText(/consultas pelo WhatsApp/)).not.toBeInTheDocument();
  });

  it("quem não tem usage:view (gerente, lançador, contador) nem chama a rota", async () => {
    const api = fakeApi({ used: 300, quota: 300, ratioPermille: 1000, warn: true });
    const manager = meFixture(); // sem "usage:view" nas ações permitidas
    const { container } = mount(manager, api);

    expect(container).toBeEmptyDOMElement();
    expect(api.get).not.toHaveBeenCalled();
  });

  it("erro na consulta não quebra o dashboard: a faixa só não aparece", async () => {
    const api: QueryQuotaApi = {
      get: vi.fn(async () => {
        throw new Error("fora do ar");
      }),
    };
    const { container } = mount(ownerMe(), api);

    await waitFor(() => expect(api.get).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });
});
