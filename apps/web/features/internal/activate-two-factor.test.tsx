import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api/client";
import { ActivateTwoFactor } from "./activate-two-factor";
import type { ActivationClient } from "./activation-client";

const SECRET = "JBSWY3DPEHPK3PXP";
const URI = `otpauth://totp/Financeiro%20Restaurantes:equipe%40exemplo.com?secret=${SECRET}&issuer=Financeiro%20Restaurantes`;
const CODES = ["aaaaa-11111", "bbbbb-22222"];

function fakeClient(overrides: Partial<ActivationClient> = {}): ActivationClient {
  return {
    enable: vi.fn(async () => ({ totpURI: URI, backupCodes: CODES })),
    verifyTotp: vi.fn(async () => {}),
    signOut: vi.fn(async () => {}),
    ...overrides,
  };
}

function apiError(status: number, code: string): ApiError {
  return new ApiError(`A API respondeu ${status}`, status, {
    code,
    message: "Mensagem bruta da API.",
  });
}

function mount(client: ActivationClient, onSignedOut = vi.fn()) {
  const queryClient = new QueryClient();
  const view = render(
    <QueryClientProvider client={queryClient}>
      <ActivateTwoFactor client={client} onSignedOut={onSignedOut} />
    </QueryClientProvider>,
  );
  return { ...view, queryClient, onSignedOut };
}

async function submitPassword(user: ReturnType<typeof userEvent.setup>) {
  await user.type(screen.getByLabelText("Senha"), "minha-senha-1");
  await user.click(screen.getByRole("button", { name: "Continuar" }));
}

async function typeCode(user: ReturnType<typeof userEvent.setup>, code: string) {
  await user.click(screen.getByLabelText("Código do app autenticador"));
  await user.paste(code);
}

afterEach(() => vi.restoreAllMocks());

describe("ativação do segundo fator", () => {
  it("senha, QR e chave em texto, código, códigos de reserva uma vez e sair", async () => {
    const user = userEvent.setup();
    const write = vi.spyOn(navigator.clipboard, "writeText");
    const client = fakeClient();
    const { queryClient, onSignedOut, container } = mount(client);
    queryClient.setQueryData(["internal", "me"], { email: "equipe@exemplo.com" });

    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    await submitPassword(user);

    expect(client.enable).toHaveBeenCalledWith("minha-senha-1");
    expect(
      await screen.findByRole("img", { name: "QR Code para o app autenticador" }),
    ).toBeInTheDocument();
    expect(screen.getByText(SECRET)).toBeInTheDocument();
    // Os códigos de reserva só aparecem depois do código conferido.
    expect(screen.queryByText(CODES[0] as string)).not.toBeInTheDocument();
    expect(client.verifyTotp).not.toHaveBeenCalled();

    await typeCode(user, "123456");

    expect(client.verifyTotp).toHaveBeenCalledWith("123456");
    for (const code of CODES) expect(await screen.findByText(code)).toBeInTheDocument();
    expect(screen.queryByText(SECRET)).not.toBeInTheDocument();
    expect(screen.queryByRole("img")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Copiar" }));
    expect(write).toHaveBeenCalledWith(CODES.join("\n"));
    expect(await screen.findByRole("status")).toHaveTextContent("Códigos copiados.");

    // Nada do segredo fica fora da memória da tela.
    expect(window.localStorage).toHaveLength(0);
    expect(window.sessionStorage).toHaveLength(0);
    expect(window.location.href).not.toContain(SECRET);
    const cached = JSON.stringify(
      queryClient
        .getQueryCache()
        .getAll()
        .map((q) => [q.queryKey, q.state.data]),
    );
    expect(cached).not.toContain(SECRET);
    expect(queryClient.getMutationCache().getAll()).toHaveLength(0);
    expect(container.innerHTML).not.toContain(SECRET);

    expect(client.signOut).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Sair e entrar de novo" }));
    expect(client.signOut).toHaveBeenCalledTimes(1);
    expect(onSignedOut).toHaveBeenCalledTimes(1);
    expect(queryClient.getQueryCache().getAll()).toHaveLength(0);
  });

  it("exige o código com 6 dígitos antes de conferir", async () => {
    const user = userEvent.setup();
    const client = fakeClient();
    mount(client);
    await submitPassword(user);

    await user.type(await screen.findByLabelText("Código do app autenticador"), "123");
    await user.click(screen.getByRole("button", { name: "Ativar" }));

    expect(client.verifyTotp).not.toHaveBeenCalled();
    expect(screen.queryByText(CODES[0] as string)).not.toBeInTheDocument();
  });

  it("código errado mostra o texto fixo, limpa as caixas e deixa tentar de novo", async () => {
    const user = userEvent.setup();
    const verifyTotp = vi.fn(async () => {});
    verifyTotp.mockRejectedValueOnce(apiError(401, "INVALID_CODE"));
    mount(fakeClient({ verifyTotp }));
    await submitPassword(user);
    await screen.findByRole("img");

    await typeCode(user, "000000");

    expect(await screen.findByRole("alert")).toHaveTextContent("Código incorreto");
    expect(screen.getByLabelText("Código do app autenticador")).toHaveValue("");
    expect(screen.queryByText("Mensagem bruta da API.")).not.toBeInTheDocument();

    await typeCode(user, "123456");
    expect(await screen.findByText(CODES[0] as string)).toBeInTheDocument();
  });

  it("conta que já ativou (403) recebe texto próprio, sem QR", async () => {
    const user = userEvent.setup();
    const client = fakeClient({
      enable: vi.fn(async () => {
        throw apiError(403, "TWO_FACTOR_NOT_ALLOWED");
      }),
    });
    const { onSignedOut } = mount(client);
    await submitPassword(user);

    expect(await screen.findByRole("alert")).toHaveTextContent("já está ativa");
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Sair e entrar de novo" }));
    expect(onSignedOut).toHaveBeenCalledTimes(1);
  });

  it("senha errada mostra o texto e fica no passo da senha", async () => {
    const user = userEvent.setup();
    mount(
      fakeClient({
        enable: vi.fn(async () => {
          throw apiError(400, "INVALID_PASSWORD");
        }),
      }),
    );
    await submitPassword(user);

    expect(await screen.findByRole("alert")).toHaveTextContent("Senha incorreta");
    expect(screen.getByLabelText("Senha")).toBeInTheDocument();
  });

  it("'Começar de novo' esquece o segredo e volta à senha", async () => {
    const user = userEvent.setup();
    mount(fakeClient());
    await submitPassword(user);
    await screen.findByRole("img");

    await user.click(screen.getByRole("button", { name: "Começar de novo" }));

    expect(screen.getByLabelText("Senha")).toHaveValue("");
    expect(screen.queryByText(SECRET)).not.toBeInTheDocument();
  });

  it("duplo envio da senha pede a ativação uma vez só", async () => {
    const user = userEvent.setup();
    const enable = vi.fn(() => new Promise<never>(() => {}));
    mount(fakeClient({ enable }));
    await user.type(screen.getByLabelText("Senha"), "minha-senha-1{Enter}{Enter}");

    expect(enable).toHaveBeenCalledTimes(1);
  });
});
