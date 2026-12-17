import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Component, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthClient } from "@/features/auth/auth-client";
import { ApiError } from "@/lib/api/client";
import type { InternalApi } from "./internal-api";
import { InternalShell } from "./internal-shell";

const nav = vi.hoisted(() => ({ pathname: "/interno" }));

vi.mock("next/navigation", () => ({
  usePathname: () => nav.pathname,
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
}));

function fakeApi(me: InternalApi["me"]): InternalApi {
  return { me } as InternalApi;
}

function refuse(status: number, code: string): InternalApi["me"] {
  return vi.fn(async () => {
    throw new ApiError(`A API respondeu ${status}`, status, { code });
  });
}

function mount(api: InternalApi) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const auth = { signOut: vi.fn(async () => {}) } as unknown as AuthClient;
  const onSignedOut = vi.fn();
  render(
    <QueryClientProvider client={queryClient}>
      <InternalShell api={api} auth={auth} onSignedOut={onSignedOut}>
        <p>conteúdo da página</p>
      </InternalShell>
    </QueryClientProvider>,
  );
  return { queryClient, auth, onSignedOut };
}

/** Faz as vezes da fronteira de "não encontrada" do Next. */
class Boundary extends Component<{ children: ReactNode }, { message: string | null }> {
  override state = { message: null as string | null };
  static getDerivedStateFromError(error: Error) {
    return { message: error.message };
  }
  override render() {
    return this.state.message ?? this.props.children;
  }
}

beforeEach(() => {
  nav.pathname = "/interno";
});

describe("casca do painel interno", () => {
  it("com acesso monta o menu e a página", async () => {
    mount(fakeApi(vi.fn(async () => ({ email: "equipe@exemplo.com" }))));

    expect(await screen.findByText("conteúdo da página")).toBeInTheDocument();
    const menu = within(screen.getByRole("navigation", { name: "Painel interno" }));
    expect(menu.getAllByRole("link").map((l) => [l.textContent, l.getAttribute("href")])).toEqual([
      ["Contas", "/interno"],
      ["Custos", "/interno/custos"],
      ["Saúde", "/interno/saude"],
      ["Alertas", "/interno/alertas"],
      ["Indicações", "/interno/indicacoes"],
    ]);
    expect(menu.getByRole("link", { name: "Contas" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("button", { name: "Sair" })).toBeInTheDocument();
  });

  it("o detalhe de uma conta mantém 'Contas' marcado", async () => {
    nav.pathname = "/interno/contas/abc";
    mount(fakeApi(vi.fn(async () => ({ email: "equipe@exemplo.com" }))));

    await screen.findByText("conteúdo da página");
    expect(screen.getByRole("link", { name: "Contas" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("link", { name: "Custos" })).not.toHaveAttribute("aria-current");
  });

  it("403 de segundo fator mostra o texto, sem menu e sem a página", async () => {
    const user = userEvent.setup();
    const { auth, onSignedOut, queryClient } = mount(
      fakeApi(refuse(403, "internal_second_factor_required")),
    );

    expect(
      await screen.findByRole("heading", { name: "Entre com senha e app autenticador" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("navigation")).not.toBeInTheDocument();
    expect(screen.queryByText("conteúdo da página")).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Ativar agora" })).toHaveAttribute(
      "href",
      "/interno/ativar",
    );
    expect(screen.getByRole("button", { name: "Sair" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Sair e entrar de novo" }));
    expect(auth.signOut).toHaveBeenCalledTimes(1);
    expect(onSignedOut).toHaveBeenCalledTimes(1);
    expect(queryClient.getQueryCache().getAll()).toHaveLength(0);
  });

  it("'Sair' do cabeçalho limpa o cache de consultas", async () => {
    const user = userEvent.setup();
    const { onSignedOut, queryClient } = mount(
      fakeApi(vi.fn(async () => ({ email: "equipe@exemplo.com" }))),
    );
    await screen.findByText("conteúdo da página");

    await user.click(screen.getByRole("button", { name: "Sair" }));

    expect(onSignedOut).toHaveBeenCalledTimes(1);
    expect(queryClient.getQueryCache().getAll()).toHaveLength(0);
  });

  it("403 forbidden é página não encontrada", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <Boundary>
        <QueryClientProvider client={queryClient}>
          <InternalShell api={fakeApi(refuse(403, "forbidden"))}>
            <p>conteúdo da página</p>
          </InternalShell>
        </QueryClientProvider>
      </Boundary>,
    );

    expect(await screen.findByText("NEXT_NOT_FOUND")).toBeInTheDocument();
    expect(screen.queryByText("conteúdo da página")).not.toBeInTheDocument();
    vi.restoreAllMocks();
  });

  it("outra falha mostra o texto fixo e 'Tentar de novo'", async () => {
    const user = userEvent.setup();
    const me = vi.fn(async () => ({ email: "equipe@exemplo.com" }));
    me.mockRejectedValueOnce(new ApiError("x", 500, { code: "internal" }));
    mount(fakeApi(me));

    expect(await screen.findByRole("alert")).toHaveTextContent("Algo deu errado");
    expect(screen.queryByRole("navigation")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByText("conteúdo da página")).toBeInTheDocument();
  });

  it("/interno/ativar não consulta /api/internal/me e não mostra o menu", () => {
    nav.pathname = "/interno/ativar";
    const me = vi.fn(async () => ({ email: "x" }));
    mount(fakeApi(me));

    expect(screen.getByText("conteúdo da página")).toBeInTheDocument();
    expect(me).not.toHaveBeenCalled();
    expect(screen.queryByRole("navigation")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sair" })).toBeInTheDocument();
  });
});
