import type { ImportRowItem } from "@app/core/contracts";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api/client";
import { ImportPreview } from "./import-preview";
import { IMPORT_ACTION_ERROR_TEXTS, IMPORT_ROW_ERROR_TEXTS } from "./import-texts";
import type { ImportsApi } from "./imports-api";
import {
  fakeImportsApi,
  importDetailFixture,
  importFixture,
  importId,
  importRowFixture,
  renderWithQuery,
  scopeOf,
} from "./imports-test-helpers";

const ID = importId(1);

const DETAIL = importDetailFixture({
  item: importFixture({ id: ID, version: 5, rowCount: 3, errorCount: 1 }),
  // Totais que NÃO batem com a soma das linhas: a tela mostra o que o servidor mandou.
  totals: [
    { month: "2026-12", direction: "expense", count: 2, totalCents: 999_999 },
    { month: "2026-12", direction: "revenue", count: 1, totalCents: 150_000 },
    { month: "2027-01", direction: "revenue", count: 4, totalCents: 7_000 },
  ],
  problems: [
    importRowFixture({
      position: 4,
      status: "error",
      errorCode: "invalid_date",
      description: "Compra do mercado",
      decision: "skip",
    }),
  ],
});

function pageOf(rows: ImportRowItem[], nextCursor: number | null = null) {
  return Promise.resolve({ rows, nextCursor });
}

function show(api: Partial<ImportsApi> = {}, detail = DETAIL) {
  const rows = api.rows ?? (() => pageOf([]));
  const user = userEvent.setup();
  const view = renderWithQuery(
    <ImportPreview scope={scopeOf(fakeImportsApi({ ...api, rows }))} detail={detail} />,
  );
  return { user, ...view };
}

describe("prévia da importação (RF35.R3)", () => {
  it("totais por mês e direção são os da API, sem soma na tela", async () => {
    show();
    expect(await screen.findByText("R$ 9.999,99")).toBeInTheDocument();
    expect(screen.getByText("R$ 1.500,00")).toBeInTheDocument();
    expect(screen.getByText("R$ 70,00")).toBeInTheDocument();
    expect(screen.getAllByText("12/2026", { selector: "td" })).toHaveLength(2);
    expect(screen.getByText("01/2027", { selector: "td" })).toBeInTheDocument();
    // 9.999,99 + 1.500,00 = 11.499,99: essa conta a tela não faz.
    expect(screen.queryByText("R$ 11.499,99")).not.toBeInTheDocument();
  });

  it("problemas mostram o texto do código", async () => {
    show();
    const problems = await screen.findByRole("region", { name: "Problemas encontrados" });
    expect(within(problems).getByText(/Linha 5/)).toBeInTheDocument();
    expect(within(problems).getByText(IMPORT_ROW_ERROR_TEXTS.invalid_date)).toBeInTheDocument();
    expect(within(problems).getByText(/Compra do mercado/)).toBeInTheDocument();
  });

  it("sem problemas não mostra a seção", async () => {
    show({}, importDetailFixture({ item: DETAIL.item, totals: DETAIL.totals, problems: [] }));
    await screen.findByText("R$ 9.999,99");
    expect(screen.queryByRole("region", { name: "Problemas encontrados" })).not.toBeInTheDocument();
  });

  it("filtro de situação pede rows com status e pagina com Carregar mais", async () => {
    const rows = vi.fn<ImportsApi["rows"]>((_id, q) => {
      if (q.status === "duplicate") {
        return pageOf([
          importRowFixture({ position: 7, status: "duplicate", description: "Repetida" }),
        ]);
      }
      if (q.cursor === 50) {
        return pageOf([importRowFixture({ position: 50, description: "Segunda página" })]);
      }
      return pageOf([importRowFixture({ position: 0, description: "Primeira página" })], 50);
    });
    const { user } = show({ rows });

    expect(await screen.findByText("Primeira página")).toBeInTheDocument();
    expect(rows).toHaveBeenCalledWith(ID, { status: undefined, cursor: undefined });

    await user.click(screen.getByRole("button", { name: "Carregar mais" }));
    expect(await screen.findByText("Segunda página")).toBeInTheDocument();
    expect(rows).toHaveBeenCalledWith(ID, { status: undefined, cursor: 50 });
    expect(screen.getByText("Primeira página")).toBeInTheDocument();

    await user.selectOptions(screen.getByLabelText("Situação das linhas"), "duplicate");
    expect(await screen.findByText("Repetida")).toBeInTheDocument();
    expect(rows).toHaveBeenCalledWith(ID, { status: "duplicate", cursor: undefined });
  });

  it("a linha mostra data, descrição, valor, direção, categoria, sinais e situação", async () => {
    show({
      rows: () =>
        pageOf([
          importRowFixture({
            position: 2,
            occurredOn: "2026-12-03",
            description: "Compra de hortifruti",
            amountCents: 12_345,
            direction: "expense",
            categoryName: "Insumos",
            flags: ["old_date"],
            status: "ok",
          }),
        ]),
    });
    const item = (await screen.findByText("Compra de hortifruti")).closest("li") as HTMLElement;
    expect(within(item).getByText("03/12/2026")).toBeInTheDocument();
    expect(within(item).getByText("Compra de hortifruti")).toBeInTheDocument();
    expect(within(item).getByText("R$ 123,45")).toBeInTheDocument();
    expect(within(item).getByText("Despesa")).toBeInTheDocument();
    expect(within(item).getByText("Insumos")).toBeInTheDocument();
    expect(within(item).getByText("Data antiga")).toBeInTheDocument();
    expect(within(item).getByText("Ok")).toBeInTheDocument();
  });

  it("Confirmar manda expectedVersion", async () => {
    const confirm = vi
      .fn<ImportsApi["confirm"]>()
      .mockResolvedValue({ item: importFixture({ id: ID, status: "importing" }) });
    const { user } = show({ confirm });
    await user.click(await screen.findByRole("button", { name: "Confirmar importação" }));
    await waitFor(() => expect(confirm).toHaveBeenCalledWith(ID, { expectedVersion: 5 }));
  });

  it("duplo clique em Confirmar envia uma vez", async () => {
    const confirm = vi.fn<ImportsApi["confirm"]>(() => new Promise(() => {}));
    const { user } = show({ confirm });
    await user.dblClick(await screen.findByRole("button", { name: "Confirmar importação" }));
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["invalid_state", 409],
    ["entry_taken", 409],
  ] as const)("409 %s mostra o texto do código", async (code, status) => {
    const confirm = vi
      .fn<ImportsApi["confirm"]>()
      .mockRejectedValue(new ApiError("x", status, { code }));
    const { user } = show({ confirm });
    await user.click(await screen.findByRole("button", { name: "Confirmar importação" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(IMPORT_ACTION_ERROR_TEXTS[code]);
  });
});
