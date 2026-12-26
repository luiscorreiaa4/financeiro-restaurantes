import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { meFixture } from "@/lib/api/me-fixture";
import { ImportsList, ImportsScreen } from "./imports-list";
import {
  fakeImportsApi,
  importFixture,
  importId,
  renderWithQuery,
  scopeOf,
} from "./imports-test-helpers";

describe("lista de importações (RF35)", () => {
  it("lista tipo, unidade, arquivo, situação, contagens, quem e quando", async () => {
    const item = importFixture({
      kind: "bank_statement",
      status: "completed",
      unitName: "Unidade Norte",
      fileName: "extrato-novembro.ofx",
      importedCount: 118,
      duplicateCount: 7,
      errorCount: 3,
      createdBy: { id: importId(801), name: "Carlos Gerente" },
      createdAt: "2026-12-10T12:00:00.000Z",
    });
    renderWithQuery(
      <ImportsList
        scope={scopeOf(
          fakeImportsApi({ list: () => Promise.resolve({ items: [item], nextCursor: null }) }),
        )}
      />,
    );

    const table = await screen.findByRole("table");
    const row = within(table).getByRole("row", { name: /extrato-novembro\.ofx/ });
    expect(within(row).getByText("Extrato bancário (OFX ou CSV)")).toBeInTheDocument();
    expect(within(row).getByText("Unidade Norte")).toBeInTheDocument();
    expect(within(row).getByText("Concluída")).toBeInTheDocument();
    expect(within(row).getByText("118")).toBeInTheDocument();
    expect(within(row).getByText("7")).toBeInTheDocument();
    expect(within(row).getByText("3")).toBeInTheDocument();
    expect(within(row).getByText("Carlos Gerente")).toBeInTheDocument();
    expect(within(row).getByText("10/12/2026 09:00")).toBeInTheDocument();
    expect(within(row).getByRole("link", { name: "extrato-novembro.ofx" })).toHaveAttribute(
      "href",
      `/importacoes/${item.id}`,
    );
  });

  it("Carregar mais usa nextCursor", async () => {
    const user = userEvent.setup();
    const list = vi
      .fn()
      .mockResolvedValueOnce({
        items: [importFixture({ id: importId(1), fileName: "primeira.xlsx" })],
        nextCursor: importId(1),
      })
      .mockResolvedValueOnce({
        items: [importFixture({ id: importId(2), fileName: "segunda.xlsx" })],
        nextCursor: null,
      });
    renderWithQuery(<ImportsList scope={scopeOf(fakeImportsApi({ list }))} />);

    // No jsdom o CSS não se aplica: tabela e cartões aparecem juntos; o escopo é a tabela.
    await within(await screen.findByRole("table")).findByRole("link", { name: "primeira.xlsx" });
    await user.click(screen.getByRole("button", { name: "Carregar mais" }));

    await within(screen.getByRole("table")).findByRole("link", { name: "segunda.xlsx" });
    expect(list).toHaveBeenNthCalledWith(2, importId(1));
    expect(screen.queryByRole("button", { name: "Carregar mais" })).not.toBeInTheDocument();
  });

  it("lista vazia explica o que dá para importar", async () => {
    renderWithQuery(<ImportsList scope={scopeOf(fakeImportsApi())} />);
    expect(await screen.findByText(/Nenhuma importação ainda/)).toBeInTheDocument();
    expect(screen.getByText(/relatório de vendas/)).toBeInTheDocument();
    expect(screen.getByText(/extrato bancário/)).toBeInTheDocument();
  });

  it("tem o botão Nova importação", async () => {
    renderWithQuery(<ImportsList scope={scopeOf(fakeImportsApi())} />);
    expect(await screen.findByRole("link", { name: "Nova importação" })).toHaveAttribute(
      "href",
      "/importacoes/nova",
    );
  });

  it("falha ao carregar mostra o erro e permite tentar de novo", async () => {
    const user = userEvent.setup();
    const list = vi
      .fn()
      .mockRejectedValueOnce(new Error("fora do ar"))
      .mockResolvedValue({ items: [], nextCursor: null });
    renderWithQuery(<ImportsList scope={scopeOf(fakeImportsApi({ list }))} />);

    expect(await screen.findByRole("alert")).toHaveTextContent("Não foi possível carregar");
    await user.click(screen.getByRole("button", { name: "Tentar de novo" }));
    await waitFor(() => expect(screen.getByText(/Nenhuma importação ainda/)).toBeInTheDocument());
  });
});

describe("lista de importações: conta que não grava (RF37.R3, R6)", () => {
  function openList(accountStatus: "active" | "read_only" | "canceled", items = [importFixture()]) {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(
        async () => new Response(JSON.stringify({ items, nextCursor: null }), { status: 200 }),
      );
    const me = meFixture({ context: { ...meFixture().context, accountStatus } });
    const view = renderWithQuery(<ImportsScreen me={me} />);
    const requests = () => fetchSpy.mock.calls.map(([url]) => String(url));
    return { ...view, requests };
  }

  it("conta ativa: tem Nova importação", async () => {
    openList("active");
    await screen.findByRole("table");
    expect(screen.getByRole("link", { name: "Nova importação" })).toBeInTheDocument();
  });

  it.each(["read_only", "canceled"] as const)(
    "conta %s: a lista continua e Nova importação some",
    async (status) => {
      const { requests } = openList(status);
      const table = await screen.findByRole("table");
      expect(within(table).getByRole("link", { name: "lancamentos.xlsx" })).toBeInTheDocument();
      expect(screen.queryByRole("link", { name: "Nova importação" })).not.toBeInTheDocument();
      expect(requests()).toHaveLength(1);
    },
  );

  it("lista vazia em somente leitura não convida a importar", async () => {
    openList("read_only", []);
    expect(await screen.findByText("Nenhuma importação ainda.")).toBeInTheDocument();
    expect(screen.queryByText(/você pode importar/i)).not.toBeInTheDocument();
  });
});
