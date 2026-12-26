import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { meFixture } from "@/lib/api/me-fixture";
import {
  fakeImportsApi,
  importFixture,
  importId,
  renderWithQuery,
  scopeOf,
} from "./imports-test-helpers";
import { NewImportScreen, NewImportView } from "./new-import-screen";

const nav = vi.hoisted(() => ({ push: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: nav.push }) }));

const UNITS = [
  { id: importId(900), name: "Unidade Centro" },
  { id: importId(901), name: "Unidade Norte" },
];

beforeEach(() => nav.push.mockReset());

describe("nova importação (RF35)", () => {
  it("tipo padrão é Planilha de lançamentos e a unidade padrão é a do contexto", () => {
    renderWithQuery(
      <NewImportView
        scope={scopeOf(fakeImportsApi())}
        units={UNITS}
        defaultUnitId={importId(901)}
        canSendXml
      />,
    );
    expect(screen.getByLabelText("Tipo")).toHaveValue("spreadsheet_entries");
    expect(screen.getByLabelText("Unidade")).toHaveValue(importId(901));
    expect(
      Array.from(screen.getByLabelText<HTMLSelectElement>("Tipo").options).map((o) => o.text),
    ).toEqual([
      "Planilha de lançamentos",
      "Relatório de vendas",
      "Extrato bancário (OFX ou CSV)",
      "Nota fiscal (XML)",
    ]);
  });

  it("sem fiscal:send_xml o tipo XML não é oferecido", () => {
    renderWithQuery(
      <NewImportView
        scope={scopeOf(fakeImportsApi())}
        units={UNITS}
        defaultUnitId={importId(900)}
        canSendXml={false}
      />,
    );
    expect(screen.queryByRole("option", { name: "Nota fiscal (XML)" })).not.toBeInTheDocument();
  });

  it("ao enfileirar vai para /importacoes/<id>", async () => {
    const user = userEvent.setup();
    const item = importFixture({ id: importId(77), status: "analyzing" });
    renderWithQuery(
      <NewImportView
        scope={scopeOf(
          fakeImportsApi({ upload: () => Promise.resolve({ item, missingCnpj: false }) }),
        )}
        units={UNITS}
        defaultUnitId={importId(900)}
        canSendXml
      />,
    );
    await user.upload(screen.getByLabelText("Arquivo"), new File(["a,b"], "vendas.csv"));
    await user.click(screen.getByRole("button", { name: "Enviar" }));
    await waitFor(() => expect(nav.push).toHaveBeenCalledWith(`/importacoes/${importId(77)}`));
  });
});

describe("nova importação: conta que não grava (RF37.R3, R6)", () => {
  it.each(["read_only", "canceled"] as const)(
    "conta %s: aviso no lugar do formulário",
    (accountStatus) => {
      const fetchSpy = vi.spyOn(globalThis, "fetch");
      const me = meFixture({ context: { ...meFixture().context, accountStatus } });
      renderWithQuery(<NewImportScreen me={me} />);

      expect(screen.getByRole("alert")).toHaveTextContent(
        "Conta somente leitura: não é possível importar.",
      );
      expect(screen.queryByLabelText("Arquivo")).not.toBeInTheDocument();
      expect(screen.queryByRole("button")).not.toBeInTheDocument();
      expect(fetchSpy).not.toHaveBeenCalled();
      fetchSpy.mockRestore();
    },
  );

  it("conta ativa: o formulário aparece", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(
        async () => new Response(JSON.stringify({ units: UNITS }), { status: 200 }),
      );
    renderWithQuery(<NewImportScreen me={meFixture()} />);
    expect(await screen.findByLabelText("Arquivo")).toBeInTheDocument();
    fetchSpy.mockRestore();
  });
});
