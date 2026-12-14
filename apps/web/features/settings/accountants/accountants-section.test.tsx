import type { AccountantItem } from "@app/core/contracts";
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { renderWithQuery, TENANT, uuid } from "../shared/settings-test-helpers";
import type { AccountantsApi } from "./accountants-api";
import { AccountantsSection } from "./accountants-section";
import type { AccountantsScope } from "./use-accountants";

function accountantFixture(overrides: Partial<AccountantItem> = {}): AccountantItem {
  return {
    membershipId: uuid(40),
    name: "Carla Contadora",
    email: "carla@escritorio.dev",
    office: "Escritório Central",
    crc: "SP-123456",
    status: "active",
    invitedAt: "2026-12-01T15:00:00.000Z",
    payrollNoticeAcceptedAt: "2026-12-01T15:00:00.000Z",
    ...overrides,
  };
}

const reject = () => Promise.reject(new Error("rota não preparada neste teste"));

function scopeOf(api: Partial<AccountantsApi> = {}, canManage = true): AccountantsScope {
  return {
    ctx: { tenantId: TENANT, unitId: "all" },
    api: {
      list: () => Promise.resolve([accountantFixture()]),
      invite: reject,
      revoke: reject,
      reactivate: reject,
      ...api,
    },
    canManage,
  };
}

describe("AccountantsSection", () => {
  it("lista o contador com e-mail, escritório, CRC, situação e datas", async () => {
    renderWithQuery(<AccountantsSection scope={scopeOf()} />);
    expect(await screen.findByText("Carla Contadora")).toBeInTheDocument();
    expect(screen.getByText("carla@escritorio.dev")).toBeInTheDocument();
    expect(screen.getByText("Escritório: Escritório Central · CRC: SP-123456")).toBeInTheDocument();
    expect(screen.getByText("Ativo")).toBeInTheDocument();
    expect(screen.getByText("Convidado em 01/12/2026")).toBeInTheDocument();
    expect(screen.getByText("Aviso de folha: 01/12/2026")).toBeInTheDocument();
  });

  it("aviso de folha sem data mostra —", async () => {
    const list = () =>
      Promise.resolve([
        accountantFixture({
          status: "invited",
          email: null,
          office: null,
          crc: null,
          invitedAt: null,
          payrollNoticeAcceptedAt: null,
        }),
      ]);
    renderWithQuery(<AccountantsSection scope={scopeOf({ list })} />);
    expect(await screen.findByText("Aviso de folha: —")).toBeInTheDocument();
    expect(screen.getByText("Convidado em —")).toBeInTheDocument();
    expect(screen.getByText("Escritório: — · CRC: —")).toBeInTheDocument();
    expect(screen.getByText("Convidado")).toBeInTheDocument();
  });

  it("sem user:manage, só lista (sem botões)", async () => {
    renderWithQuery(<AccountantsSection scope={scopeOf({}, false)} />);
    expect(await screen.findByText("Carla Contadora")).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("sem contador nenhum, explica o que ele pode fazer", async () => {
    renderWithQuery(<AccountantsSection scope={scopeOf({ list: () => Promise.resolve([]) })} />);
    expect(await screen.findByText(/Nenhum contador com acesso/)).toBeInTheDocument();
  });

  it("revogar pede confirmação e chama revoke", async () => {
    const revoke = vi.fn().mockResolvedValue(accountantFixture({ status: "deactivated" }));
    renderWithQuery(<AccountantsSection scope={scopeOf({ revoke })} />);
    await userEvent.click(
      await screen.findByRole("button", { name: "Revogar acesso de Carla Contadora" }),
    );
    expect(revoke).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Revogar acesso" }));
    expect(revoke).toHaveBeenCalledWith(uuid(40));
  });

  it("reativar abre o aviso de novo e só envia com a caixa marcada", async () => {
    const reactivate = vi.fn().mockResolvedValue(accountantFixture({ status: "invited" }));
    const list = () => Promise.resolve([accountantFixture({ status: "deactivated" })]);
    renderWithQuery(<AccountantsSection scope={scopeOf({ list, reactivate })} />);
    expect(await screen.findByText("Revogado")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Reativar Carla Contadora" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/Este acesso inclui folha de pagamento/)).toBeInTheDocument();
    const send = within(dialog).getByRole("button", { name: "Reativar acesso" });
    expect(send).toBeDisabled();
    await userEvent.click(within(dialog).getByLabelText("Entendi e quero convidar"));
    await userEvent.click(send);
    expect(reactivate).toHaveBeenCalledWith(uuid(40), { acceptedPayrollNotice: true });
  });
});
