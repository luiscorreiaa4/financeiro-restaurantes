import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api/client";
import { tenantKey } from "@/lib/query/keys";
import type { ImportsApi } from "./imports-api";
import {
  fakeImportsApi,
  fileFixture,
  importDetailFixture,
  importFixture,
  mappingFixture,
  renderWithQuery,
  scopeOf,
  TENANT,
  UNIT,
} from "./imports-test-helpers";
import { MappingEditor } from "./mapping-editor";

const HOSTILE = "<img src=x onerror=alert(1)>";

function detailOf(overrides: Parameters<typeof importFixture>[0] = {}) {
  return importDetailFixture({
    item: importFixture({ version: 3, mapping: mappingFixture(), ...overrides }),
    file: fileFixture(),
  });
}

function show(detail = detailOf(), setMapping?: ImportsApi["setMapping"]) {
  const api = fakeImportsApi(setMapping ? { setMapping } : {});
  const view = renderWithQuery(<MappingEditor scope={scopeOf(api)} detail={detail} />);
  return { user: userEvent.setup(), ...view };
}

describe("mapeamento das colunas (RF35.R2)", () => {
  it("mostra cabeçalho e 5 linhas de amostra como texto, sem interpretar HTML", () => {
    const file = fileFixture();
    file.header[1] = HOSTILE;
    file.sample[0] = ["01/12/2026", HOSTILE, "-1,00"];
    const { container } = show(importDetailFixture({ item: detailOf().item, file }));

    const table = screen.getByRole("table");
    expect(within(table).getAllByText(HOSTILE)).toHaveLength(2);
    expect(within(table).getAllByRole("row")).toHaveLength(1 + 5);
    expect(container.querySelector("img")).toBeNull();
  });

  it("cada campo tem seletor com 'Não existe' e as colunas do arquivo", () => {
    show();
    const select = screen.getByLabelText("Categoria");
    const options = Array.from((select as HTMLSelectElement).options).map((o) => o.text);
    expect(options).toEqual(["Não existe", "1: Data", "2: Histórico", "3: Valor"]);
    expect(screen.getByLabelText("Valor")).toHaveValue("2");
    expect(screen.getByLabelText("Categoria")).toHaveValue("");
  });

  it("aplicar manda mapping e expectedVersion, e kind só se mudou", async () => {
    const setMapping = vi.fn<ImportsApi["setMapping"]>().mockResolvedValue({
      item: importFixture({ status: "analyzing" }),
    });
    const { user } = show(detailOf(), setMapping);
    await user.selectOptions(screen.getByLabelText("Categoria"), "1");
    await user.click(screen.getByRole("button", { name: "Aplicar mapeamento" }));

    await waitFor(() => expect(setMapping).toHaveBeenCalledTimes(1));
    const [, body] = setMapping.mock.calls[0] ?? [];
    expect(body?.expectedVersion).toBe(3);
    expect(body?.mapping.columns.category).toBe(1);
    expect(body && "kind" in body).toBe(false);

    await user.selectOptions(screen.getByLabelText("Tipo do arquivo"), "sales_report");
    await user.click(screen.getByRole("button", { name: "Aplicar mapeamento" }));
    await waitFor(() => expect(setMapping).toHaveBeenCalledTimes(2));
    expect(setMapping.mock.calls[1]?.[1].kind).toBe("sales_report");
  });

  it("mapping_needed abre a seção destacada", () => {
    show(detailOf({ errorCode: "mapping_needed" }));
    const section = screen.getByRole("group", { name: /Mapeamento das colunas/ });
    expect(section).toHaveAttribute("open");
    expect(screen.getByText("Indique as colunas do arquivo para continuar")).toBeInTheDocument();
  });

  it("sem mapping_needed a seção começa fechada", () => {
    show();
    expect(screen.getByRole("group", { name: /Mapeamento das colunas/ })).not.toHaveAttribute(
      "open",
    );
  });

  it("OFX (mapping e file nulos) não mostra o editor", () => {
    renderWithQuery(
      <MappingEditor
        scope={scopeOf(fakeImportsApi())}
        detail={importDetailFixture({
          item: importFixture({ kind: "bank_statement", mapping: null }),
          file: null,
        })}
      />,
    );
    expect(screen.queryByText(/Mapeamento das colunas/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Aplicar mapeamento" })).not.toBeInTheDocument();
  });

  it("quem não vê as linhas não vê o editor, mesmo que o dado chegue", () => {
    renderWithQuery(
      <MappingEditor
        scope={scopeOf(fakeImportsApi())}
        detail={importDetailFixture({
          item: importFixture({ canSeeRows: false, mapping: null }),
          file: fileFixture(),
        })}
      />,
    );
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  it("409 recarrega o lote e avisa que a importação mudou", async () => {
    const setMapping = vi
      .fn<ImportsApi["setMapping"]>()
      .mockRejectedValue(new ApiError("conflito", 409, { code: "invalid_state" }));
    const { user, client } = show(detailOf(), setMapping);
    const invalidate = vi.spyOn(client, "invalidateQueries");
    await user.click(screen.getByRole("button", { name: "Aplicar mapeamento" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "A importação mudou enquanto você olhava; os dados foram recarregados.",
    );
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: tenantKey({ tenantId: TENANT, unitId: UNIT }, "imports", detailOf().item.id),
    });
  });

  it("duplo clique em Aplicar envia uma vez", async () => {
    let resolve: (value: Awaited<ReturnType<ImportsApi["setMapping"]>>) => void = () => {};
    const setMapping = vi.fn<ImportsApi["setMapping"]>(() => new Promise((r) => (resolve = r)));
    const { user } = show(detailOf(), setMapping);
    await user.dblClick(screen.getByRole("button", { name: "Aplicar mapeamento" }));
    expect(setMapping).toHaveBeenCalledTimes(1);
    resolve({ item: importFixture({ status: "analyzing" }) });
  });
});
