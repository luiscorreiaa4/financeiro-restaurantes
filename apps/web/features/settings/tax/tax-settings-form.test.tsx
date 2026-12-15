import { TAX_DISCLAIMER } from "@app/core";
import type { TaxSettingsResponse, TaxSettingsUpdate } from "@app/core/contracts";
import type { QueryClient } from "@tanstack/react-query";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api/client";
import { tenantKey } from "@/lib/query/keys";
import { renderWithQuery, TENANT } from "../shared/settings-test-helpers";
import type { TaxApi } from "./tax-api";
import { TaxSettingsScreen } from "./tax-settings-form";
import type { TaxScope } from "./use-tax-settings";

const TODAY = "2026-12-14";
const CTX = { tenantId: TENANT, unitId: "all" };

const REQUIRED = {
  mei: [],
  simples_nacional: ["rbt12Cents"],
  lucro_presumido: [],
  lucro_real: ["creditsCents"],
} as const;

function settings(overrides: Partial<TaxSettingsResponse> = {}): TaxSettingsResponse {
  return {
    enabled: false,
    current: null,
    periods: [],
    requiredParams: { ...REQUIRED, mei: [], lucro_presumido: [] },
    historyComplete: false,
    ...overrides,
  } as TaxSettingsResponse;
}

function scopeOf(api: Partial<TaxApi>): TaxScope {
  return {
    ctx: CTX,
    api: {
      get: () => Promise.resolve(settings()),
      save: () => Promise.reject(new Error("save não preparado neste teste")),
      ...api,
    },
  };
}

const enableSwitch = () => screen.findByRole("checkbox", { name: /Calcular o imposto estimado/ });

describe("TaxSettingsScreen (RF39)", () => {
  it("o aviso do RF39.R7 está sempre visível, com a opção desligada e ligada", async () => {
    renderWithQuery(<TaxSettingsScreen scope={scopeOf({})} today={TODAY} />);
    expect(await screen.findByText(TAX_DISCLAIMER)).toBeInTheDocument();
    await userEvent.selectOptions(await screen.findByLabelText("Regime tributário"), "mei");
    await userEvent.click(await enableSwitch());
    expect(screen.getByText(TAX_DISCLAIMER)).toBeInTheDocument();
  });

  it("'Não sei' desabilita o interruptor de ligar", async () => {
    renderWithQuery(<TaxSettingsScreen scope={scopeOf({})} today={TODAY} />);
    const regime = await screen.findByLabelText("Regime tributário");
    await userEvent.selectOptions(regime, "not_sure");
    expect(await enableSwitch()).toBeDisabled();
    await userEvent.selectOptions(regime, "lucro_presumido");
    expect(await enableSwitch()).toBeEnabled();
  });

  it("o campo RBT12 só aparece no Simples com o histórico incompleto", async () => {
    const complete = scopeOf({ get: () => Promise.resolve(settings({ historyComplete: true })) });
    const { unmount } = renderWithQuery(<TaxSettingsScreen scope={complete} today={TODAY} />);
    await userEvent.selectOptions(
      await screen.findByLabelText("Regime tributário"),
      "simples_nacional",
    );
    expect(screen.queryByLabelText(/Receita dos últimos 12 meses/)).not.toBeInTheDocument();
    unmount();

    renderWithQuery(<TaxSettingsScreen scope={scopeOf({})} today={TODAY} />);
    const regime = await screen.findByLabelText("Regime tributário");
    await userEvent.selectOptions(regime, "mei");
    expect(screen.queryByLabelText(/Receita dos últimos 12 meses/)).not.toBeInTheDocument();
    await userEvent.selectOptions(regime, "simples_nacional");
    expect(screen.getByLabelText(/Receita dos últimos 12 meses/)).toBeInTheDocument();
  });

  it("o Lucro Real pede os créditos de PIS e COFINS, que podem ser zero", async () => {
    const save = vi.fn().mockResolvedValue(settings());
    renderWithQuery(<TaxSettingsScreen scope={scopeOf({ save })} today={TODAY} />);
    await userEvent.selectOptions(await screen.findByLabelText("Regime tributário"), "lucro_real");
    expect(screen.getByLabelText(/Créditos de PIS e COFINS/)).toBeInTheDocument();
    await userEvent.click(await enableSwitch());
    await userEvent.click(screen.getByRole("button", { name: "Salvar" }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0]?.[0]).toEqual({
      enabled: true,
      regime: "lucro_real",
      validFrom: "2026-12-01",
      params: { creditsCents: 0 },
    });
  });

  it("422 mostra a lista do que falta", async () => {
    const save = vi.fn().mockRejectedValue(
      new ApiError("x", 422, {
        code: "tax_settings_invalid",
        reason: "params_missing",
        missing: ["rbt12Cents"],
      }),
    );
    renderWithQuery(<TaxSettingsScreen scope={scopeOf({ save })} today={TODAY} />);
    await userEvent.selectOptions(
      await screen.findByLabelText("Regime tributário"),
      "simples_nacional",
    );
    await userEvent.click(await enableSwitch());
    await userEvent.click(screen.getByRole("button", { name: "Salvar" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Faltam informações para ligar");
    expect(alert).toHaveTextContent("Receita dos últimos 12 meses (RBT12)");
  });

  it("422 de vigência inválida mostra o texto fixo e nunca a mensagem da API", async () => {
    const save = vi.fn().mockRejectedValue(
      new ApiError("mensagem bruta da API", 422, {
        code: "tax_settings_invalid",
        reason: "valid_from_invalid",
      }),
    );
    renderWithQuery(<TaxSettingsScreen scope={scopeOf({ save })} today={TODAY} />);
    await userEvent.selectOptions(await screen.findByLabelText("Regime tributário"), "mei");
    await userEvent.click(await enableSwitch());
    await userEvent.click(screen.getByRole("button", { name: "Salvar" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("O mês escolhido não vale");
    expect(alert).not.toHaveTextContent("mensagem bruta");
  });

  it("duplo clique envia uma vez só", async () => {
    let resolve: (value: TaxSettingsResponse) => void = () => {};
    const save = vi.fn(
      () =>
        new Promise<TaxSettingsResponse>((r) => {
          resolve = r;
        }),
    );
    renderWithQuery(<TaxSettingsScreen scope={scopeOf({ save })} today={TODAY} />);
    await userEvent.selectOptions(await screen.findByLabelText("Regime tributário"), "mei");
    await userEvent.click(await enableSwitch());
    const button = screen.getByRole("button", { name: "Salvar" });
    await userEvent.dblClick(button);
    expect(save).toHaveBeenCalledTimes(1);
    resolve(settings({ enabled: true }));
    await screen.findByText("Configuração salva.");
  });

  it("ao salvar invalida os relatórios da empresa (o cartão e a DRE mudam)", async () => {
    const save = vi.fn().mockResolvedValue(settings({ enabled: true }));
    const { client } = renderWithQuery(
      <TaxSettingsScreen scope={scopeOf({ save })} today={TODAY} />,
    );
    const invalidate = vi.spyOn(client as QueryClient, "invalidateQueries");
    await userEvent.selectOptions(await screen.findByLabelText("Regime tributário"), "mei");
    await userEvent.click(await enableSwitch());
    await userEvent.click(screen.getByRole("button", { name: "Salvar" }));
    await screen.findByText("Configuração salva.");
    expect(invalidate).toHaveBeenCalledWith({ queryKey: tenantKey(CTX, "reports") });
  });

  it("desligar envia o mês da configuração mais recente, com o mesmo regime e parâmetros", async () => {
    const current = {
      validFrom: "2026-11-14",
      regime: "simples_nacional" as const,
      params: { rbt12Cents: 24_000_000 },
    };
    const save = vi.fn().mockResolvedValue(settings());
    renderWithQuery(
      <TaxSettingsScreen
        scope={scopeOf({
          save,
          get: () =>
            Promise.resolve(
              settings({
                enabled: true,
                current,
                periods: [current],
                historyComplete: false,
              }),
            ),
        })}
        today={TODAY}
      />,
    );
    const toggle = await enableSwitch();
    expect(toggle).toBeChecked();
    await userEvent.click(toggle);
    await userEvent.click(screen.getByRole("button", { name: "Salvar" }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0]?.[0] as TaxSettingsUpdate).toEqual({
      enabled: false,
      regime: "simples_nacional",
      validFrom: "2026-11-01",
      params: { rbt12Cents: 24_000_000 },
    });
  });

  it("o RBT12 informado vai no corpo quando o histórico está incompleto", async () => {
    const save = vi.fn().mockResolvedValue(settings());
    renderWithQuery(<TaxSettingsScreen scope={scopeOf({ save })} today={TODAY} />);
    await userEvent.selectOptions(
      await screen.findByLabelText("Regime tributário"),
      "simples_nacional",
    );
    await userEvent.type(screen.getByLabelText(/Receita dos últimos 12 meses/), "240000,00");
    await userEvent.click(await enableSwitch());
    await userEvent.click(screen.getByRole("button", { name: "Salvar" }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0]?.[0]).toEqual({
      enabled: true,
      regime: "simples_nacional",
      validFrom: "2026-12-01",
      params: { rbt12Cents: 24_000_000 },
    });
  });

  it("quem só consulta (sem permissão de gravar) vê o erro 403 em texto fixo", async () => {
    const save = vi.fn().mockRejectedValue(new ApiError("x", 403, { code: "forbidden" }));
    renderWithQuery(<TaxSettingsScreen scope={scopeOf({ save })} today={TODAY} />);
    await userEvent.selectOptions(await screen.findByLabelText("Regime tributário"), "mei");
    await userEvent.click(await enableSwitch());
    await userEvent.click(screen.getByRole("button", { name: "Salvar" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Você não tem permissão");
  });
});
