import type { ImportRowItem } from "@app/core/contracts";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api/client";
import { ImportPreview } from "./import-preview";
import { IMPORT_ACTION_ERROR_TEXTS } from "./import-texts";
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

describe("decisão por linha (RF35.R3)", () => {
  it("ok e duplicada alternam Importar e Não importar por PATCH", async () => {
    const decide = vi.fn<ImportsApi["decide"]>().mockResolvedValue(okResponse);
    const { user } = show(
      [
        importRowFixture({
          position: 0,
          description: "Linha ok",
          status: "ok",
          decision: "import",
        }),
        importRowFixture({
          position: 1,
          description: "Linha repetida",
          status: "duplicate",
          decision: "skip",
        }),
      ],
      { decide },
    );
    const ok = (await screen.findByText("Linha ok")).closest("li") as HTMLElement;
    const duplicate = screen.getByText("Linha repetida").closest("li") as HTMLElement;

    expect(within(ok).getByRole("button", { name: "Importar" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(within(duplicate).getByRole("button", { name: "Não importar" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    await user.click(within(ok).getByRole("button", { name: "Não importar" }));
    await waitFor(() => expect(decide).toHaveBeenCalledWith(ID, 0, { decision: "skip" }));

    await user.click(within(duplicate).getByRole("button", { name: "Importar" }));
    await waitFor(() => expect(decide).toHaveBeenCalledWith(ID, 1, { decision: "import" }));
  });

  it("linha com erro não tem decisão", async () => {
    show([
      importRowFixture({
        position: 3,
        description: "Linha quebrada",
        status: "error",
        errorCode: "empty_amount",
        decision: "skip",
      }),
    ]);
    const item = (await screen.findByText("Linha quebrada")).closest("li") as HTMLElement;
    expect(within(item).queryByRole("button")).not.toBeInTheDocument();
    expect(within(item).getByText("Com erro")).toBeInTheDocument();
    expect(within(item).getByText("Valor em branco")).toBeInTheDocument();
  });

  it("exact mostra 'Já lançado' e não pede decisão", async () => {
    show(
      [
        importRowFixture({
          position: 0,
          description: "Linha do extrato",
          matchKind: "exact",
          matchEntryId: importId(500),
          decision: "skip",
        }),
      ],
      { entrySummary: () => Promise.resolve(entrySummaryFixture()) },
    );
    const item = (await screen.findByText("Linha do extrato")).closest("li") as HTMLElement;
    expect(within(item).getByText("Já lançado")).toBeInTheDocument();
    expect(within(item).queryByRole("button", { name: "Importar" })).not.toBeInTheDocument();
  });

  it.each([
    ["row_has_error", 422],
    ["entry_taken", 409],
    ["invalid_entry", 422],
  ] as const)("recusa %s da API mostra o texto do código", async (code, status) => {
    const decide = vi
      .fn<ImportsApi["decide"]>()
      .mockRejectedValue(new ApiError("x", status, { code }));
    const { user } = show([importRowFixture({ description: "Linha ok" })], { decide });
    const item = (await screen.findByText("Linha ok")).closest("li") as HTMLElement;
    await user.click(within(item).getByRole("button", { name: "Não importar" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(IMPORT_ACTION_ERROR_TEXTS[code]);
  });
});
