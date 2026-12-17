import type { SupportAccessState } from "@app/core/contracts";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api/client";
import { renderWithQuery, TENANT } from "../shared/settings-test-helpers";
import type { SupportAccessApi } from "./support-access-api";
import { SupportAccessScreen } from "./support-access-screen";
import type { SupportAccessScope } from "./use-support-access";

const CTX = { tenantId: TENANT, unitId: "all" };
const EXPIRES = "2026-12-17T15:30:00.000Z";

const none: SupportAccessState = { grant: null, views: [] };
const active: SupportAccessState = {
  grant: { expiresAt: EXPIRES },
  views: [
    {
      staffName: "Luís da equipe",
      reason: "Chamado 123: conferir vendas de segunda",
      month: "2026-12",
      viewedAt: "2026-12-16T15:30:00.000Z",
    },
  ],
};

function scopeOf(api: Partial<SupportAccessApi>): SupportAccessScope {
  const fail = () => Promise.reject(new Error("não preparado neste teste"));
  return {
    ctx: CTX,
    api: { get: () => Promise.resolve(none), authorize: fail, revoke: fail, ...api },
  };
}

function deferred<T>() {
  let release: (value: T) => void = () => {};
  const promise = new Promise<T>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

describe("SupportAccessScreen (RF38.R3)", () => {
  it("explica o que o suporte vê, por quanto tempo e que dá para revogar", async () => {
    renderWithQuery(<SupportAccessScreen scope={scopeOf({})} />);
    const text = (await screen.findByText(/por 24 horas/)).textContent ?? "";
    expect(text).toContain("nunca vê a folha de pagamento");
    expect(text).toContain("revogar");
  });

  it("sem autorização mostra 'Autorizar por 24 horas' e nenhum 'Revogar'", async () => {
    renderWithQuery(<SupportAccessScreen scope={scopeOf({})} />);
    expect(await screen.findByRole("button", { name: "Autorizar por 24 horas" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Revogar" })).toBeNull();
    expect(screen.getByText("Ninguém da equipe leu os lançamentos até agora.")).toBeTruthy();
  });

  it("vigente mostra 'Autorizado até', 'Revogar' e a lista de acessos com nome, mês e motivo", async () => {
    renderWithQuery(
      <SupportAccessScreen scope={scopeOf({ get: () => Promise.resolve(active) })} />,
    );
    expect(await screen.findByText(/Autorizado até/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Revogar" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Renovar por 24 horas" })).toBeTruthy();
    const list = screen.getByRole("list", { name: "Acessos da equipe" });
    expect(within(list).getByText("Luís da equipe")).toBeTruthy();
    expect(list.textContent).toContain("lançamentos de 12/2026");
    expect(list.textContent).toContain("Motivo: Chamado 123: conferir vendas de segunda");
  });

  it("autorizar chama a API uma vez só (clique duplo) e passa a mostrar a autorização", async () => {
    const pending = deferred<SupportAccessState>();
    const authorize = vi.fn(() => pending.promise);
    renderWithQuery(<SupportAccessScreen scope={scopeOf({ authorize })} />);
    await userEvent.dblClick(await screen.findByRole("button", { name: "Autorizar por 24 horas" }));
    expect(authorize).toHaveBeenCalledTimes(1);
    pending.release(active);
    expect(await screen.findByText(/Autorizado até/)).toBeTruthy();
  });

  it("revogar volta ao estado sem autorização", async () => {
    const revoke = vi.fn(async () => none);
    renderWithQuery(
      <SupportAccessScreen scope={scopeOf({ get: () => Promise.resolve(active), revoke })} />,
    );
    await userEvent.click(await screen.findByRole("button", { name: "Revogar" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Revogar" })).toBeNull());
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Autorizar por 24 horas" })).toBeTruthy();
  });

  it("conta somente leitura: autorizar mostra o texto fixo, nunca a mensagem da API", async () => {
    const authorize = vi.fn(async () => {
      throw new ApiError("SELECT segredo", 403, { code: "account_read_only", message: "cru" });
    });
    renderWithQuery(<SupportAccessScreen scope={scopeOf({ authorize })} />);
    await userEvent.click(await screen.findByRole("button", { name: "Autorizar por 24 horas" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Conta somente leitura");
    expect(alert.textContent).not.toContain("segredo");
  });

  it("erro ao carregar oferece tentar de novo", async () => {
    renderWithQuery(
      <SupportAccessScreen
        scope={scopeOf({ get: () => Promise.reject(new ApiError("x", 500)) })}
      />,
    );
    expect((await screen.findByRole("alert")).textContent).toContain("Não foi possível carregar");
    expect(screen.getByRole("button", { name: "Tentar de novo" })).toBeTruthy();
  });
});
