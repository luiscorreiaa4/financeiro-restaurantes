import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { ImportsApi } from "./imports-api";
import {
  fakeImportsApi,
  importFixture,
  importId,
  renderWithQuery,
  scopeOf,
} from "./imports-test-helpers";
import { NfeUploadButton } from "./nfe-upload-dialog";

const UNITS = [{ id: importId(900), name: "Unidade Centro" }];

describe("botão Enviar nota (XML)", () => {
  it("abre o diálogo só com o tipo XML e mostra o resultado", async () => {
    const user = userEvent.setup();
    const upload = vi.fn<ImportsApi["upload"]>(() =>
      Promise.resolve({
        item: importFixture({ kind: "nfe_xml", status: "completed", importedCount: 1 }),
        missingCnpj: false,
      }),
    );
    renderWithQuery(
      <NfeUploadButton
        scope={scopeOf(fakeImportsApi({ upload }))}
        units={UNITS}
        defaultUnitId={UNITS[0]?.id ?? ""}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Enviar nota (XML)" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).queryByLabelText("Tipo")).not.toBeInTheDocument();
    await user.upload(within(dialog).getByLabelText("Arquivo"), new File(["<xml/>"], "nota.xml"));
    await user.click(within(dialog).getByRole("button", { name: "Enviar" }));

    expect(await within(dialog).findByText(/1 lançamento criado/)).toBeInTheDocument();
    await waitFor(() => expect(upload).toHaveBeenCalledTimes(1));
    expect(upload.mock.calls[0]?.[0]).toMatchObject({ kind: "nfe_xml", fileName: "nota.xml" });
  });
});
