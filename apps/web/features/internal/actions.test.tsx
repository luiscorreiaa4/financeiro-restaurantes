import type { InternalAccountDetail, SupportEntries } from "@app/core/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api/client";
import { ExtendTrialForm } from "./extend-trial-form";
import { HealthScreen } from "./health-screen";
import type { InternalApi } from "./internal-api";
import { LimitsForm, microsToInput, parseLimitsForm } from "./limits-form";
import { OwnerEmailForm } from "./owner-email-form";
import { SupportEntriesScreen } from "./support-entries-screen";

vi.mock("next/navigation", () => ({
  usePathname: () => "/interno",
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

const ID = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
const MSG = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c";
const USER = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5d";
const AT = "2026-12-16T15:30:00.000Z";

const limits: InternalAccountDetail["limits"] = {
  overrides: { monthlyLimitUsdMicros: null, perMessageRefUsdMicros: null, queriesPerMonth: null },
  effective: {
    monthlyLimitUsdMicros: 5_000_000,
    perMessageRefUsdMicros: 15_000,
    perMessageMinMessages: 30,
    queriesPerMonth: 300,
  },
};

function mount(node: ReactNode) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={queryClient}>{node}</QueryClientProvider>);
}

const api = (partial: Partial<InternalApi>) => partial as InternalApi;

/** Resposta que só chega quando o teste manda: o segundo clique acontece com o pedido em voo. */
function deferred<T>() {
  let release: (value: T) => void = () => {};
  const promise = new Promise<T>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

describe("limites", () => {
  it("converte o texto em dólar para micro-dólar inteiro e vazio vira padrão", () => {
    expect(parseLimitsForm({ monthly: "2,50", perMessage: "0,015", queries: "10" })).toEqual({
      ok: true,
      body: {
        monthlyLimitUsdMicros: 2_500_000,
        perMessageRefUsdMicros: 15_000,
        queriesPerMonth: 10,
      },
    });
    expect(parseLimitsForm({ monthly: "", perMessage: " ", queries: "" })).toEqual({
      ok: true,
      body: { monthlyLimitUsdMicros: null, perMessageRefUsdMicros: null, queriesPerMonth: null },
    });
    for (const bad of [
      { monthly: "-1", perMessage: "", queries: "" },
      { monthly: "abc", perMessage: "", queries: "" },
      { monthly: "1000001", perMessage: "", queries: "" },
      { monthly: "", perMessage: "0,0000001", queries: "" },
      { monthly: "", perMessage: "", queries: "1,5" },
      { monthly: "", perMessage: "", queries: "-3" },
      { monthly: "", perMessage: "", queries: "2147483648" },
    ]) {
      expect(parseLimitsForm(bad).ok, JSON.stringify(bad)).toBe(false);
    }
  });

  it("mostra o micro-dólar como texto sem passar por float", () => {
    expect(microsToInput(null)).toBe("");
    expect(microsToInput(2_500_000)).toBe("2,5");
    expect(microsToInput(15_000)).toBe("0,015");
    expect(microsToInput(5_000_000)).toBe("5");
    expect(microsToInput(1)).toBe("0,000001");
  });

  it("salva os limites digitados, com o padrão no placeholder, e não duplica o envio", async () => {
    const saved = {
      overrides: {
        monthlyLimitUsdMicros: 2_000_000,
        perMessageRefUsdMicros: null,
        queriesPerMonth: 10,
      },
      effective: limits.effective,
    };
    const pending = deferred<typeof saved>();
    const setLimits = vi.fn(() => pending.promise);
    mount(<LimitsForm accountId={ID} limits={limits} api={api({ setLimits })} />);
    expect(screen.getByLabelText(/Limite mensal/).getAttribute("placeholder")).toBe(
      "Padrão: US$ 5,00",
    );
    expect(screen.getByLabelText(/Referência/).getAttribute("placeholder")).toBe(
      "Padrão: US$ 0,0150",
    );

    await userEvent.type(screen.getByLabelText(/Limite mensal/), "2");
    await userEvent.type(screen.getByLabelText("Consultas por mês"), "10");
    const button = screen.getByRole("button", { name: "Salvar limites" });
    await userEvent.dblClick(button);
    expect(setLimits).toHaveBeenCalledTimes(1);
    pending.release(saved);
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Limites salvos."));
    expect(setLimits).toHaveBeenCalledWith(ID, {
      monthlyLimitUsdMicros: 2_000_000,
      perMessageRefUsdMicros: null,
      queriesPerMonth: 10,
    });
  });

  it("valor inválido não chama a API e mostra o motivo", async () => {
    const setLimits = vi.fn();
    mount(<LimitsForm accountId={ID} limits={limits} api={api({ setLimits })} />);
    await userEvent.type(screen.getByLabelText(/Limite mensal/), "-5");
    await userEvent.click(screen.getByRole("button", { name: "Salvar limites" }));
    expect(screen.getByRole("alert").textContent).toContain("Limite mensal");
    expect(setLimits).not.toHaveBeenCalled();
  });

  it("'Voltar ao padrão' envia tudo nulo", async () => {
    const setLimits = vi.fn(async () => ({
      overrides: limits.overrides,
      effective: limits.effective,
    }));
    mount(<LimitsForm accountId={ID} limits={limits} api={api({ setLimits })} />);
    await userEvent.click(screen.getByRole("button", { name: "Voltar ao padrão" }));
    expect(setLimits).toHaveBeenCalledWith(ID, {
      monthlyLimitUsdMicros: null,
      perMessageRefUsdMicros: null,
      queriesPerMonth: null,
    });
  });
});

describe("estender o teste", () => {
  it("recusa dias fora de 1 a 90 sem chamar a API", async () => {
    const extendTrial = vi.fn();
    mount(<ExtendTrialForm accountId={ID} status="active" api={api({ extendTrial })} />);
    const field = screen.getByLabelText("Dias a acrescentar");
    for (const bad of ["0", "91", "abc", "1,5"]) {
      await userEvent.clear(field);
      await userEvent.type(field, bad);
      await userEvent.click(screen.getByRole("button", { name: "Estender teste" }));
      expect(screen.getByRole("alert").textContent).toContain("de 1 a 90");
    }
    expect(extendTrial).not.toHaveBeenCalled();
  });

  it("envia os dias uma vez só e mostra a situação da conta", async () => {
    const pending = deferred<{ trialEndsAt: string }>();
    const extendTrial = vi.fn(() => pending.promise);
    mount(<ExtendTrialForm accountId={ID} status="read_only" api={api({ extendTrial })} />);
    expect(screen.getByText(/Situação da conta: Somente leitura/)).toBeTruthy();
    await userEvent.dblClick(screen.getByRole("button", { name: "Estender teste" }));
    expect(extendTrial).toHaveBeenCalledTimes(1);
    pending.release({ trialEndsAt: "2027-01-15T12:00:00.000Z" });
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("Teste até"));
    expect(extendTrial).toHaveBeenCalledWith(ID, 7);
  });
});

describe("trocar o e-mail do dono", () => {
  const members: InternalAccountDetail["members"] = [
    { userId: USER, name: "Ana Souza", email: "ana@exemplo.com", role: "owner", status: "active" },
    { userId: MSG, name: "Beto", email: null, role: "manager", status: "active" },
  ];

  it("pede o código, depois confirma com o que o dono ditou", async () => {
    const requestOwnerEmail = vi.fn(async () => ({
      changeId: MSG,
      expiresAt: "2026-12-16T16:00:00.000Z",
    }));
    const confirmOwnerEmail = vi.fn(async () => ({ confirmedAt: AT }));
    mount(
      <OwnerEmailForm
        accountId={ID}
        members={members}
        api={api({ requestOwnerEmail, confirmOwnerEmail })}
      />,
    );
    expect(within(screen.getByLabelText("Dono")).queryByText("Beto")).toBeNull();
    await userEvent.type(screen.getByLabelText("E-mail novo"), "novo@exemplo.com");
    await userEvent.type(screen.getByLabelText("Anotação da confirmação"), "Videochamada 16/12");
    await userEvent.dblClick(screen.getByRole("button", { name: "Enviar código ao e-mail novo" }));
    expect(requestOwnerEmail).toHaveBeenCalledTimes(1);
    expect(requestOwnerEmail).toHaveBeenCalledWith(ID, {
      userId: USER,
      newEmail: "novo@exemplo.com",
      identityMethod: "video_call_document",
      identityNote: "Videochamada 16/12",
    });

    const code = await screen.findByLabelText("Código");
    await userEvent.type(code, "12");
    await userEvent.click(screen.getByRole("button", { name: "Confirmar a troca" }));
    expect(screen.getByRole("alert").textContent).toContain("6 números");
    expect(confirmOwnerEmail).not.toHaveBeenCalled();

    await userEvent.type(code, "3456");
    await userEvent.click(screen.getByRole("button", { name: "Confirmar a troca" }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("E-mail trocado"));
    expect(confirmOwnerEmail).toHaveBeenCalledWith(ID, { changeId: MSG, code: "123456" });
  });

  it("e-mail em uso mostra o texto fixo e não avança ao código", async () => {
    const requestOwnerEmail = vi.fn(async () => {
      throw new ApiError("x", 409, { code: "email_in_use", message: "cru" });
    });
    mount(<OwnerEmailForm accountId={ID} members={members} api={api({ requestOwnerEmail })} />);
    await userEvent.type(screen.getByLabelText("E-mail novo"), "outro@exemplo.com");
    await userEvent.type(screen.getByLabelText("Anotação da confirmação"), "Videochamada");
    await userEvent.click(screen.getByRole("button", { name: "Enviar código ao e-mail novo" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Este e-mail já está em uso.");
    expect(screen.queryByLabelText("Código")).toBeNull();
  });

  it("depois de 3 erros volta ao primeiro passo", async () => {
    const requestOwnerEmail = vi.fn(async () => ({ changeId: MSG, expiresAt: AT }));
    const confirmOwnerEmail = vi.fn(async () => {
      throw new ApiError("x", 429, { code: "too_many_attempts" });
    });
    mount(
      <OwnerEmailForm
        accountId={ID}
        members={members}
        api={api({ requestOwnerEmail, confirmOwnerEmail })}
      />,
    );
    await userEvent.type(screen.getByLabelText("E-mail novo"), "novo@exemplo.com");
    await userEvent.type(screen.getByLabelText("Anotação da confirmação"), "Videochamada");
    await userEvent.click(screen.getByRole("button", { name: "Enviar código ao e-mail novo" }));
    await userEvent.type(await screen.findByLabelText("Código"), "111111");
    await userEvent.click(screen.getByRole("button", { name: "Confirmar a troca" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Muitas tentativas");
    expect(await screen.findByLabelText("E-mail novo")).toBeTruthy();
  });

  it("empresa sem dono ativo não oferece a troca", () => {
    mount(<OwnerEmailForm accountId={ID} members={[members[1] as never]} api={api({})} />);
    expect(screen.getByText("Esta empresa não tem dono ativo.")).toBeTruthy();
  });
});

describe("reprocessar mensagem", () => {
  const health = {
    queuedCount: 0,
    averageProcessingMs: null,
    failures: [
      { id: MSG, receivedAt: AT, type: "audio" as const, tenant: null, errorCode: "Error:X" },
    ],
    sendFailures: [],
  };

  it("clique duplo faz um pedido só", async () => {
    const pending = deferred<{ status: "requeued" }>();
    const reprocess = vi.fn(() => pending.promise);
    mount(<HealthScreen api={api({ health: vi.fn(async () => health), reprocess })} />);
    const table = await screen.findByRole("table", { name: "Mensagens com falha" });
    await userEvent.dblClick(within(table).getByRole("button", { name: "Reprocessar" }));
    expect(reprocess).toHaveBeenCalledTimes(1);
    expect(reprocess).toHaveBeenCalledWith(MSG);
    pending.release({ status: "requeued" });
    expect(await within(table).findByText("Reenfileirada.")).toBeTruthy();
  });

  it("mensagem já com lançamentos mostra o texto fixo", async () => {
    const reprocess = vi.fn(async () => {
      throw new ApiError("x", 409, { code: "message_has_entries", message: "cru" });
    });
    mount(<HealthScreen api={api({ health: vi.fn(async () => health), reprocess })} />);
    const table = await screen.findByRole("table", { name: "Mensagens com falha" });
    await userEvent.click(within(table).getByRole("button", { name: "Reprocessar" }));
    expect((await within(table).findByRole("alert")).textContent).toBe(
      "Esta mensagem já gerou lançamentos e não pode ser reprocessada.",
    );
  });
});

describe("lançamentos pelo suporte", () => {
  // Os totais do servidor (1.000,00 e 9.000,00) são diferentes da soma das linhas (30,00).
  const page: SupportEntries = {
    items: [
      {
        id: ID,
        occurredOn: "2026-12-10",
        type: "revenue",
        description: "Vendas do dia",
        categoryName: null,
        unitName: "Centro",
        paymentMethodName: "Pix",
        amountCents: 3000,
      },
    ],
    totals: { revenueCents: 100_000, expenseCents: 900_000 },
    nextCursor: "c2",
  };

  it("pede o motivo antes de carregar", async () => {
    const supportEntries = vi.fn();
    mount(<SupportEntriesScreen id={ID} api={api({ supportEntries })} />);
    await userEvent.click(screen.getByRole("button", { name: "Ver lançamentos" }));
    expect(screen.getByRole("alert").textContent).toContain("motivo");
    await userEvent.type(screen.getByLabelText("Motivo do acesso"), "   ");
    await userEvent.click(screen.getByRole("button", { name: "Ver lançamentos" }));
    expect(supportEntries).not.toHaveBeenCalled();
  });

  it("mostra os totais do servidor e carrega mais pelo cursor", async () => {
    const supportEntries = vi
      .fn()
      .mockResolvedValueOnce(page)
      .mockResolvedValueOnce({ ...page, items: [], nextCursor: null });
    mount(<SupportEntriesScreen id={ID} api={api({ supportEntries })} />);
    await userEvent.type(screen.getByLabelText("Motivo do acesso"), "  Chamado 123  ");
    await userEvent.click(screen.getByRole("button", { name: "Ver lançamentos" }));
    const totals = await screen.findByRole("group", { name: "Totais do mês" });
    expect(totals.textContent).toContain("R$ 1.000,00");
    expect(totals.textContent).toContain("R$ 9.000,00");
    expect(supportEntries).toHaveBeenCalledWith(ID, {
      month: expect.stringMatching(/^\d{4}-\d{2}$/),
      reason: "Chamado 123",
    });
    expect(screen.getAllByText("Vendas do dia").length).toBeGreaterThan(0);

    await userEvent.click(screen.getByRole("button", { name: "Carregar mais" }));
    await waitFor(() => expect(supportEntries).toHaveBeenCalledTimes(2));
    expect(supportEntries.mock.calls[1]?.[1]).toMatchObject({
      reason: "Chamado 123",
      cursor: "c2",
    });
    expect(screen.queryByRole("button", { name: "Carregar mais" })).toBeNull();
  });

  it("sem autorização do dono mostra o texto fixo e limpa a tela", async () => {
    const supportEntries = vi.fn(async () => {
      throw new ApiError("x", 403, { code: "support_access_required", message: "cru" });
    });
    mount(<SupportEntriesScreen id={ID} api={api({ supportEntries })} />);
    await userEvent.type(screen.getByLabelText("Motivo do acesso"), "Chamado 123");
    await userEvent.click(screen.getByRole("button", { name: "Ver lançamentos" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "O dono não autorizou o acesso ou a autorização venceu.",
    );
    expect(screen.queryByRole("group", { name: "Totais do mês" })).toBeNull();
  });
});
