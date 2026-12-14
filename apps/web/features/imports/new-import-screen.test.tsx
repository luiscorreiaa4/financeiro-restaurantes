import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  fakeImportsApi,
  importFixture,
  importId,
  renderWithQuery,
  scopeOf,
} from "./imports-test-helpers";
import { NewImportView } from "./new-import-screen";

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
