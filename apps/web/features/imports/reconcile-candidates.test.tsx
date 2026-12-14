import type { ImportRowItem } from "@app/core/contracts";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ImportPreview } from "./import-preview";
import type { ImportsApi } from "./imports-api";
import {
  entrySummaryFixture,
  fakeImportsApi,
  importDetailFixture,
  importFixture,
  importId,
  importRowFixture,
  renderWithQuery,
  scopeOf,
} from "./imports-test-helpers";

const ID = importId(1);
const E1 = importId(501);
const E2 = importId(502);
const DETAIL = importDetailFixture({ item: importFixture({ id: ID, version: 2 }) });

function show(rows: ImportRowItem[], api: Partial<ImportsApi> = {}) {
  const user = userEvent.setup();
  const view = renderWithQuery(
    <ImportPreview
      scope={scopeOf(
        fakeImportsApi({ rows: () => Promise.resolve({ rows, nextCursor: null }), ...api }),
      )}
      detail={DETAIL}
    />,
  );
  return { user, ...view };
}

const okResponse = { item: importFixture({ id: ID }) };

describe("conciliação do extrato (RF35.Obs5)", () => {
  it("near mostra 'Conciliar com' e os dados do lançamento", async () => {
    const entrySummary = vi.fn<ImportsApi["entrySummary"]>().mockResolvedValue(
      entrySummaryFixture({
        id: E1,
        description: "Gás de cozinha",
        amountCents: 45_000,
        occurredOn: "2026-12-01",
      }),
    );
    show(
      [
        importRowFixture({
          position: 0,
          description: "GAS COZ",
          matchKind: "near",
          matchEntryId: E1,
          decision: "reconcile",
        }),
      ],
      { entrySummary },
    );
    const item = (await screen.findByText("GAS COZ")).closest("li") as HTMLElement;
    expect(await within(item).findByText("Conciliar com")).toBeInTheDocument();
    expect(await within(item).findByText("Gás de cozinha")).toBeInTheDocument();
    expect(within(item).getByText("R$ 450,00 em 01/12/2026", { exact: false })).toBeInTheDocument();
    expect(entrySummary).toHaveBeenCalledWith(E1);
  });

  it("near: Conciliar manda decision reconcile com o entryId casado", async () => {
    const decide = vi.fn<ImportsApi["decide"]>().mockResolvedValue(okResponse);
    const { user } = show(
      [
        importRowFixture({
          position: 4,
          description: "GAS COZ",
          matchKind: "near",
          matchEntryId: E1,
          decision: "skip",
        }),
      ],
      { entrySummary: () => Promise.resolve(entrySummaryFixture({ id: E1 })), decide },
    );
    const item = (await screen.findByText("GAS COZ")).closest("li") as HTMLElement;
    await user.click(await within(item).findByRole("button", { name: "Conciliar" }));
    await waitFor(() =>
      expect(decide).toHaveBeenCalledWith(ID, 4, { decision: "reconcile", entryId: E1 }),
    );
  });

  it("candidatos: escolher um manda decision reconcile com entryId", async () => {
    const decide = vi.fn<ImportsApi["decide"]>().mockResolvedValue(okResponse);
    const { user } = show(
      [
        importRowFixture({
          position: 6,
          description: "PIX MERCADO",
          candidateEntryIds: [E1, E2],
          decision: "skip",
        }),
      ],
      {
        entrySummary: (id) =>
          Promise.resolve(
            entrySummaryFixture({ id, description: id === E1 ? "Mercado A" : "Mercado B" }),
          ),
        decide,
      },
    );
    const item = (await screen.findByText("PIX MERCADO")).closest("li") as HTMLElement;
    expect(await within(item).findByText("Mercado A")).toBeInTheDocument();
    expect(within(item).getByText("Mercado B")).toBeInTheDocument();

    const second = within(item).getByText("Mercado B").closest("li") as HTMLElement;
    await user.click(within(second).getByRole("button", { name: "Conciliar com este" }));
    await waitFor(() =>
      expect(decide).toHaveBeenCalledWith(ID, 6, { decision: "reconcile", entryId: E2 }),
    );
  });

  it("candidato 404 mostra 'Lançamento indisponível' e os outros continuam", async () => {
    show(
      [
        importRowFixture({
          position: 6,
          description: "PIX MERCADO",
          candidateEntryIds: [E1, E2],
        }),
      ],
      {
        entrySummary: (id) =>
          Promise.resolve(id === E1 ? null : entrySummaryFixture({ id, description: "Mercado B" })),
      },
    );
    const item = (await screen.findByText("PIX MERCADO")).closest("li") as HTMLElement;
    expect(await within(item).findByText("Lançamento indisponível")).toBeInTheDocument();
    expect(await within(item).findByText("Mercado B")).toBeInTheDocument();
  });

  it("falha ao ler o candidato também vira 'Lançamento indisponível'", async () => {
    show(
      [importRowFixture({ position: 1, description: "PIX", matchKind: "near", matchEntryId: E1 })],
      { entrySummary: () => Promise.reject(new Error("fora do ar")) },
    );
    const item = (await screen.findByText("PIX")).closest("li") as HTMLElement;
    expect(await within(item).findByText("Lançamento indisponível")).toBeInTheDocument();
  });
});
