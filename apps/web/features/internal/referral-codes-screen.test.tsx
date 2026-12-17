import type { InternalReferralCode } from "@app/core/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api/client";
import type { InternalApi } from "./internal-api";
import { ReferralCodesScreen } from "./referral-codes-screen";

const ID_A = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a51";
const ID_B = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a52";
const AT = "2026-12-16T15:30:00.000Z";

const contabilx: InternalReferralCode = {
  id: ID_A,
  code: "CONTABILX",
  partnerName: "Contabilidade X",
  partnerKind: "accountant",
  active: true,
  createdAt: AT,
  accountCount: 7,
};
const evento: InternalReferralCode = {
  id: ID_B,
  code: "FEIRA-2026",
  partnerName: "Feira do Bom Prato",
  partnerKind: "other",
  active: false,
  createdAt: AT,
  accountCount: 0,
};

function fakeApi(overrides: Partial<InternalApi> = {}): InternalApi {
  return {
    referralCodes: vi.fn(async () => ({ items: [contabilx, evento] })),
    createReferralCode: vi.fn(async () => contabilx),
    updateReferralCode: vi.fn(async () => ({ ...contabilx, active: false })),
    ...overrides,
  } as unknown as InternalApi;
}

function mount(api: InternalApi) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <ReferralCodesScreen api={api} />
    </QueryClientProvider>,
  );
}

describe("códigos de indicação no /interno (RF01.R14)", () => {
  it("lista código, parceiro, tipo, situação e a contagem de contas que vem do servidor", async () => {
    mount(fakeApi());

    const first = (await screen.findByText("CONTABILX")).closest("li") as HTMLElement;
    expect(within(first).getByText("Contabilidade X")).toBeInTheDocument();
    expect(within(first).getByText("Contador")).toBeInTheDocument();
    expect(within(first).getByText("Ativo")).toBeInTheDocument();
    // A tela só formata `accountCount`: não soma nem conta linhas.
    expect(within(first).getByText("7")).toBeInTheDocument();
    const second = screen.getByText("FEIRA-2026").closest("li") as HTMLElement;
    expect(within(second).getByText("Outro")).toBeInTheDocument();
    expect(within(second).getByText("Inativo")).toBeInTheDocument();
  });

  it("cadastra o código em maiúsculas e sem espaços e mostra a lista de novo", async () => {
    const user = userEvent.setup();
    const api = fakeApi();
    mount(api);
    await screen.findByText("CONTABILX");

    await user.type(screen.getByLabelText("Código"), " contabilx ");
    await user.type(screen.getByLabelText("Nome do parceiro"), "Contabilidade X");
    await user.selectOptions(screen.getByLabelText("Tipo"), "accountant");
    await user.click(screen.getByRole("button", { name: "Cadastrar código" }));

    await waitFor(() =>
      expect(api.createReferralCode).toHaveBeenCalledWith({
        code: "CONTABILX",
        partnerName: "Contabilidade X",
        partnerKind: "accountant",
      }),
    );
    expect(await screen.findByRole("status")).toHaveTextContent("Código cadastrado.");
    expect(api.referralCodes).toHaveBeenCalledTimes(2);
  });

  it("código fora do formato não vai ao servidor", async () => {
    const user = userEvent.setup();
    const api = fakeApi();
    mount(api);
    await screen.findByText("CONTABILX");

    await user.type(screen.getByLabelText("Código"), "ab");
    await user.type(screen.getByLabelText("Nome do parceiro"), "Parceiro");
    await user.click(screen.getByRole("button", { name: "Cadastrar código" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/de 3 a 32/);
    expect(api.createReferralCode).not.toHaveBeenCalled();
  });

  it("409 referral_code_taken mostra texto fixo, nunca a mensagem da API", async () => {
    const user = userEvent.setup();
    const api = fakeApi({
      createReferralCode: vi.fn(async () => {
        throw new ApiError("conflito", 409, { code: "referral_code_taken", message: "SQL leak" });
      }),
    });
    mount(api);
    await screen.findByText("CONTABILX");

    await user.type(screen.getByLabelText("Código"), "CONTABILX");
    await user.type(screen.getByLabelText("Nome do parceiro"), "Contabilidade X");
    await user.click(screen.getByRole("button", { name: "Cadastrar código" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Este código de indicação já está cadastrado.");
    expect(alert).not.toHaveTextContent("SQL leak");
  });

  it("desativa um código ativo e ativa um inativo, só com o campo `active`", async () => {
    const user = userEvent.setup();
    const api = fakeApi();
    mount(api);
    const first = (await screen.findByText("CONTABILX")).closest("li") as HTMLElement;

    await user.click(within(first).getByRole("button", { name: "Desativar" }));
    await waitFor(() =>
      expect(api.updateReferralCode).toHaveBeenCalledWith(ID_A, { active: false }),
    );

    const second = screen.getByText("FEIRA-2026").closest("li") as HTMLElement;
    await user.click(within(second).getByRole("button", { name: "Ativar" }));
    await waitFor(() =>
      expect(api.updateReferralCode).toHaveBeenCalledWith(ID_B, { active: true }),
    );
  });

  it("erro ao carregar mostra texto fixo e permite tentar de novo", async () => {
    const referralCodes = vi
      .fn()
      .mockRejectedValueOnce(new ApiError("x", 500, { code: "invalid_request" }))
      .mockResolvedValueOnce({ items: [contabilx] });
    const user = userEvent.setup();
    mount(fakeApi({ referralCodes } as Partial<InternalApi>));

    expect(await screen.findByRole("alert")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByText("CONTABILX")).toBeInTheDocument();
  });
});
