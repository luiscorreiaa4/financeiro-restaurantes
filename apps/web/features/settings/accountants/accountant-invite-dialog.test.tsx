import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api/client";
import { renderWithQuery } from "../shared/settings-test-helpers";
import { AccountantInviteDialog } from "./accountant-invite-dialog";

async function fill() {
  await userEvent.type(screen.getByLabelText("Nome do contador"), "Carla");
  await userEvent.type(screen.getByLabelText("E-mail do contador"), "carla@escritorio.dev");
}

describe("AccountantInviteDialog", () => {
  it("mostra o texto do aviso de folha", () => {
    renderWithQuery(<AccountantInviteDialog onClose={vi.fn()} onInvite={vi.fn()} />);
    expect(
      screen.getByText(
        "Este acesso inclui folha de pagamento: o contador verá salários e encargos de todas as unidades.",
      ),
    ).toBeInTheDocument();
  });

  it("Enviar convite fica desabilitado até marcar 'Entendi e quero convidar'", async () => {
    const onInvite = vi.fn().mockResolvedValue(undefined);
    renderWithQuery(<AccountantInviteDialog onClose={vi.fn()} onInvite={onInvite} />);
    await fill();
    const send = screen.getByRole("button", { name: "Enviar convite" });
    expect(send).toBeDisabled();
    await userEvent.click(screen.getByLabelText("Entendi e quero convidar"));
    expect(send).toBeEnabled();
    await userEvent.click(send);
    expect(onInvite).toHaveBeenCalledWith({
      name: "Carla",
      email: "carla@escritorio.dev",
      acceptedPayrollNotice: true,
    });
  });

  it("409 already_member mostra 'Este e-mail já tem acesso a esta empresa'", async () => {
    const onClose = vi.fn();
    const onInvite = vi.fn().mockRejectedValue(new ApiError("x", 409, { code: "already_member" }));
    renderWithQuery(<AccountantInviteDialog onClose={onClose} onInvite={onInvite} />);
    await fill();
    await userEvent.click(screen.getByLabelText("Entendi e quero convidar"));
    await userEvent.click(screen.getByRole("button", { name: "Enviar convite" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Este e-mail já tem acesso a esta empresa",
    );
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Nome do contador")).toHaveValue("Carla");
  });

  it("422 validation aponta o nome", async () => {
    const onInvite = vi.fn().mockRejectedValue(new ApiError("x", 422, { code: "validation" }));
    renderWithQuery(<AccountantInviteDialog onClose={vi.fn()} onInvite={onInvite} />);
    await fill();
    await userEvent.click(screen.getByLabelText("Entendi e quero convidar"));
    await userEvent.click(screen.getByRole("button", { name: "Enviar convite" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/nome/i);
  });

  it("e-mail incompleto não é enviado", async () => {
    const onInvite = vi.fn();
    renderWithQuery(<AccountantInviteDialog onClose={vi.fn()} onInvite={onInvite} />);
    await userEvent.type(screen.getByLabelText("Nome do contador"), "Carla");
    await userEvent.type(screen.getByLabelText("E-mail do contador"), "carla");
    await userEvent.click(screen.getByLabelText("Entendi e quero convidar"));
    await userEvent.click(screen.getByRole("button", { name: "Enviar convite" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/e-mail/i);
    expect(onInvite).not.toHaveBeenCalled();
  });

  it("dois envios seguidos mandam um convite só", async () => {
    const onInvite = vi.fn(() => new Promise<void>(() => {}));
    renderWithQuery(<AccountantInviteDialog onClose={vi.fn()} onInvite={onInvite} />);
    await fill();
    await userEvent.click(screen.getByLabelText("Entendi e quero convidar"));
    await userEvent.type(screen.getByLabelText("E-mail do contador"), "{Enter}{Enter}");
    expect(onInvite).toHaveBeenCalledTimes(1);
  });
});
