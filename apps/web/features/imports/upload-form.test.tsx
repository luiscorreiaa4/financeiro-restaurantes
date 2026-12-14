import type { ImportUploadResponse } from "@app/core/contracts";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api/client";
import type { ImportsApi } from "./imports-api";
import {
  fakeImportsApi,
  importFixture,
  importId,
  renderWithQuery,
  scopeOf,
} from "./imports-test-helpers";
import { UploadForm } from "./upload-form";

const UNITS = [
  { id: importId(900), name: "Unidade Centro" },
  { id: importId(901), name: "Unidade Norte" },
];

const MAX = 10 * 1024 * 1024;

function fileOf(name: string, size?: number): File {
  const file = new File(["conteudo"], name);
  if (size !== undefined) Object.defineProperty(file, "size", { value: size });
  return file;
}

const queued: ImportUploadResponse = {
  item: importFixture({ status: "analyzing" }),
  missingCnpj: false,
};

function show(upload: ImportsApi["upload"], props: Partial<Parameters<typeof UploadForm>[0]> = {}) {
  const user = userEvent.setup();
  const scope = scopeOf(fakeImportsApi({ upload }));
  const view = renderWithQuery(
    <UploadForm
      scope={scope}
      kinds={["spreadsheet_entries", "sales_report", "bank_statement", "nfe_xml"]}
      units={UNITS}
      defaultUnitId={UNITS[0]?.id ?? ""}
      onQueued={() => {}}
      {...props}
    />,
  );
  return { user, ...view };
}

async function sendFile(user: ReturnType<typeof userEvent.setup>, file: File) {
  await user.upload(screen.getByLabelText("Arquivo"), file);
  await user.click(screen.getByRole("button", { name: "Enviar" }));
}

describe("envio de arquivo (RF35, RF31)", () => {
  it("arquivo de 10485761 bytes é recusado sem chamar a API", async () => {
    const upload = vi.fn(() => Promise.resolve(queued));
    const { user } = show(upload);
    await sendFile(user, fileOf("grande.xlsx", MAX + 1));
    expect(await screen.findByRole("alert")).toHaveTextContent("O arquivo passa de 10 MB.");
    expect(upload).not.toHaveBeenCalled();
  });

  it("10485760 bytes é enviado", async () => {
    const upload = vi.fn<ImportsApi["upload"]>(() => Promise.resolve(queued));
    const { user } = show(upload);
    await sendFile(user, fileOf("limite.xlsx", MAX));
    await waitFor(() => expect(upload).toHaveBeenCalledTimes(1));
    expect(upload.mock.calls[0]?.[0]).toEqual({
      kind: "spreadsheet_entries",
      unitId: UNITS[0]?.id,
      fileName: "limite.xlsx",
    });
  });

  it("arquivo vazio é recusado sem chamar a API", async () => {
    const upload = vi.fn(() => Promise.resolve(queued));
    const { user } = show(upload);
    await sendFile(user, fileOf("vazio.xlsx", 0));
    expect(await screen.findByRole("alert")).toHaveTextContent("O arquivo está vazio.");
    expect(upload).not.toHaveBeenCalled();
  });

  it("duplo clique envia uma vez", async () => {
    let resolve: (value: ImportUploadResponse) => void = () => {};
    const upload = vi.fn(() => new Promise<ImportUploadResponse>((r) => (resolve = r)));
    const { user } = show(upload);
    await user.upload(screen.getByLabelText("Arquivo"), fileOf("a.xlsx"));
    await user.dblClick(screen.getByRole("button", { name: "Enviar" }));
    expect(upload).toHaveBeenCalledTimes(1);
    resolve(queued);
    await waitFor(() => expect(screen.getByRole("button", { name: "Enviar" })).toBeEnabled());
  });

  it("erro de rede e novo clique reenviam a mesma chave", async () => {
    const upload = vi
      .fn<ImportsApi["upload"]>()
      .mockRejectedValueOnce(new ApiError("fora do ar", 0))
      .mockResolvedValue(queued);
    const { user } = show(upload);
    await sendFile(user, fileOf("a.xlsx"));
    expect(await screen.findByRole("alert")).toHaveTextContent("Não foi possível enviar");
    await user.click(screen.getByRole("button", { name: "Enviar" }));
    await waitFor(() => expect(upload).toHaveBeenCalledTimes(2));
    expect(upload.mock.calls[1]?.[2]).toBe(upload.mock.calls[0]?.[2]);
  });

  it("depois de sucesso a próxima tentativa usa chave nova", async () => {
    const upload = vi.fn<ImportsApi["upload"]>().mockResolvedValue(queued);
    const { user } = show(upload);
    await sendFile(user, fileOf("a.xlsx"));
    await waitFor(() => expect(upload).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByRole("button", { name: "Enviar" })).toBeEnabled());
    await user.click(screen.getByRole("button", { name: "Enviar" }));
    await waitFor(() => expect(upload).toHaveBeenCalledTimes(2));
    expect(upload.mock.calls[1]?.[2]).not.toBe(upload.mock.calls[0]?.[2]);
  });

  it("outro arquivo depois de um erro usa chave nova", async () => {
    const upload = vi
      .fn<ImportsApi["upload"]>()
      .mockRejectedValueOnce(new ApiError("fora do ar", 0))
      .mockResolvedValue(queued);
    const { user } = show(upload);
    await sendFile(user, fileOf("a.xlsx"));
    await screen.findByRole("alert");
    await user.upload(screen.getByLabelText("Arquivo"), fileOf("b.xlsx"));
    await user.click(screen.getByRole("button", { name: "Enviar" }));
    await waitFor(() => expect(upload).toHaveBeenCalledTimes(2));
    expect(upload.mock.calls[1]?.[2]).not.toBe(upload.mock.calls[0]?.[2]);
  });

  it("409 already_submitted mostra o texto e mantém a chave", async () => {
    const upload = vi
      .fn<ImportsApi["upload"]>()
      .mockRejectedValueOnce(new ApiError("conflito", 409, { code: "already_submitted" }))
      .mockResolvedValue(queued);
    const { user } = show(upload);
    await sendFile(user, fileOf("a.xlsx"));
    expect(await screen.findByRole("alert")).toHaveTextContent("Este arquivo já foi enviado.");
    await user.click(screen.getByRole("button", { name: "Enviar" }));
    await waitFor(() => expect(upload).toHaveBeenCalledTimes(2));
    expect(upload.mock.calls[1]?.[2]).toBe(upload.mock.calls[0]?.[2]);
  });

  it("planilha enfileirada chama onQueued com o lote", async () => {
    const onQueued = vi.fn();
    const { user } = show(() => Promise.resolve(queued), { onQueued });
    await sendFile(user, fileOf("a.xlsx"));
    await waitFor(() => expect(onQueued).toHaveBeenCalledWith(queued.item));
  });

  it("planilha mostra o aviso de folha", () => {
    show(() => Promise.resolve(queued));
    expect(
      screen.getByText(
        "Sem coluna de categoria, salários entram como despesa comum e ficam visíveis a quem não vê a folha.",
      ),
    ).toBeInTheDocument();
  });

  it("cada tipo aceita as extensões dele", async () => {
    const { user } = show(() => Promise.resolve(queued));
    expect(screen.getByLabelText("Arquivo")).toHaveAttribute("accept", ".xlsx,.csv");
    await user.selectOptions(screen.getByLabelText("Tipo"), "bank_statement");
    expect(screen.getByLabelText("Arquivo")).toHaveAttribute("accept", ".ofx,.csv");
    await user.selectOptions(screen.getByLabelText("Tipo"), "nfe_xml");
    expect(screen.getByLabelText("Arquivo")).toHaveAttribute("accept", ".xml");
    expect(screen.queryByText(/salários entram como despesa comum/)).not.toBeInTheDocument();
  });

  it("com um tipo só não mostra o seletor de tipo", () => {
    show(() => Promise.resolve(queued), { kinds: ["nfe_xml"] });
    expect(screen.queryByLabelText("Tipo")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Arquivo")).toHaveAttribute("accept", ".xml");
  });

  it("XML ok mostra a quantidade e o aviso de CNPJ", async () => {
    const { user } = show(
      () =>
        Promise.resolve({
          item: importFixture({ kind: "nfe_xml", status: "completed", importedCount: 3 }),
          missingCnpj: true,
        }),
      { kinds: ["nfe_xml"] },
    );
    await sendFile(user, fileOf("nota-ok.xml"));
    expect(await screen.findByText(/3 lançamentos criados/)).toBeInTheDocument();
    expect(screen.getByText(/cadastre o CNPJ da empresa/)).toBeInTheDocument();
  });

  it("nfe_duplicate mostra quando e por quem foi registrada", async () => {
    const { user } = show(
      () =>
        Promise.reject(
          new ApiError("duplicada", 409, {
            code: "nfe_duplicate",
            item: importFixture({ kind: "nfe_xml", status: "failed", errorCode: "nfe_duplicate" }),
            registeredAt: "2026-12-09T15:30:00.000Z",
            registeredBy: "Joana",
          }),
        ),
      { kinds: ["nfe_xml"] },
    );
    await sendFile(user, fileOf("nota-repetida.xml"));
    expect(
      await screen.findByText(/Esta nota já foi registrada em 09\/12\/2026 12:30 por Joana/),
    ).toBeInTheDocument();
  });

  it("recusa do XML usa chave nova na próxima tentativa", async () => {
    const refusal = new ApiError("recusada", 422, {
      code: "recipient_mismatch",
      item: importFixture({ kind: "nfe_xml", status: "failed", errorCode: "recipient_mismatch" }),
    });
    const upload = vi
      .fn<ImportsApi["upload"]>()
      .mockRejectedValueOnce(refusal)
      .mockRejectedValueOnce(refusal);
    const { user } = show(upload, { kinds: ["nfe_xml"] });
    await sendFile(user, fileOf("nota.xml"));
    expect(await screen.findByText(/A nota é para outro CNPJ/)).toBeInTheDocument();
    await sendFile(user, fileOf("nota.xml"));
    await waitFor(() => expect(upload).toHaveBeenCalledTimes(2));
    expect(upload.mock.calls[1]?.[2]).not.toBe(upload.mock.calls[0]?.[2]);
  });
});
