import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiClient } from "@/lib/api/client";
import { meFixture } from "@/lib/api/me-fixture";
import { CompaniesScreen } from "./companies-screen";

const router = { replace: vi.fn(), refresh: vi.fn(), push: vi.fn() };
vi.mock("next/navigation", () => ({ useRouter: () => router }));

beforeEach(() => {
  router.replace.mockReset();
  router.refresh.mockReset();
});

const T1 = "0190a000-0000-7000-8000-000000000001";
const T2 = "0190a000-0000-7000-8000-000000000002";
const U3 = "0190a000-0000-7000-8000-0000000000a3";

const me = meFixture({
  companies: [
    {
      tenantId: T1,
      name: "Bistrô Demo",
      cnpj: "12345678000190",
      role: "accountant",
      accountStatus: "active",
      startUnitId: "all",
    },
    {
      tenantId: T2,
      name: "Pizzaria Sul",
      cnpj: null,
      role: "accountant",
      accountStatus: "canceled",
      startUnitId: U3,
    },
  ],
});

function setup(post = vi.fn(async () => undefined)) {
  render(<CompaniesScreen me={me} api={{ post } as unknown as ApiClient} />);
  return { post };
}

const itemOf = (name: string) => screen.getByText(name).closest("li") as unknown as HTMLElement;

describe("CompaniesScreen", () => {
  it("lista cada empresa com CNPJ formatado, papel e situação", () => {
    setup();
    expect(within(itemOf("Bistrô Demo")).getByText("CNPJ 12.345.678/0001-90")).toBeInTheDocument();
    expect(within(itemOf("Bistrô Demo")).getByText("Contador")).toBeInTheDocument();
    expect(within(itemOf("Pizzaria Sul")).getByText("CNPJ não informado")).toBeInTheDocument();
    expect(within(itemOf("Pizzaria Sul")).getByText("Cancelada")).toBeInTheDocument();
  });

  it("a busca filtra e avisa quando nada casa", async () => {
    setup();
    const search = screen.getByLabelText("Buscar por nome ou CNPJ");
    await userEvent.type(search, "pizza");
    expect(screen.queryByText("Bistrô Demo")).not.toBeInTheDocument();
    expect(screen.getByText("Pizzaria Sul")).toBeInTheDocument();
    await userEvent.clear(search);
    await userEvent.type(search, "zzz");
    expect(screen.getByRole("status")).toHaveTextContent("Nenhuma empresa encontrada.");
  });

  it("Entrar troca o contexto pela rota /api/context e vai para /", async () => {
    const { post } = setup();
    await userEvent.click(screen.getByRole("button", { name: "Entrar em Pizzaria Sul" }));
    expect(post).toHaveBeenCalledWith(
      "/api/context",
      { tenantId: T2, unitId: U3 },
      expect.anything(),
    );
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/"));
    expect(router.refresh).toHaveBeenCalled();
  });

  it("se a troca falhar, avisa e fica na lista", async () => {
    setup(vi.fn(async () => Promise.reject(new Error("x"))));
    await userEvent.click(screen.getByRole("button", { name: "Entrar em Bistrô Demo" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Não foi possível entrar");
    expect(router.replace).not.toHaveBeenCalled();
  });
});
