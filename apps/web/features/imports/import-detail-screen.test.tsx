import type { ImportDetailResponse, ImportUndoResponse } from "@app/core/contracts";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api/client";
import { meFixture } from "@/lib/api/me-fixture";
import { ImportDetailScreen, ImportDetailView } from "./import-detail-screen";
import { IMPORT_ACTION_ERROR_TEXTS, IMPORT_ERROR_TEXTS } from "./import-texts";
import type { ImportsApi } from "./imports-api";
import {
  entrySummaryFixture,
  fakeImportsApi,
  fileFixture,
  importDetailFixture,
  importFixture,
  importId,
  importRowFixture,
  mappingFixture,
  renderWithQuery,
  scopeOf,
} from "./imports-test-helpers";

const ID = importId(1);

vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/navigation")>()),
  useParams: () => ({ id: "0193a1b2-0000-7000-8000-000000000001" }),
}));

afterEach(() => {
  vi.restoreAllMocks();
});

function detailWith(
  itemOverrides: Parameters<typeof importFixture>[0],
  rest: Partial<ImportDetailResponse> = {},
): ImportDetailResponse {
  return importDetailFixture({ item: importFixture({ id: ID, ...itemOverrides }), ...rest });
}

function renderView(
  detail: ImportDetailResponse | (() => Promise<ImportDetailResponse>),
  api: Partial<ImportsApi> = {},
  readOnly = false,
) {
  const detailFn = typeof detail === "function" ? detail : () => Promise.resolve(detail);
  const view = renderWithQuery(
    <ImportDetailView
      scope={scopeOf(fakeImportsApi({ detail: detailFn, ...api }))}
      id={ID}
      readOnly={readOnly}
    />,
  );
  return { user: userEvent.setup(), ...view };
}

const COMPLETED = {
  status: "completed",
  fileName: "extrato-novembro.ofx",
  kind: "bank_statement",
  unitName: "Unidade Norte",
  rowCount: 128,
  importedCount: 118,
  duplicateCount: 7,
  errorCount: 3,
  createdBy: { id: importId(801), name: "Carlos Gerente" },
  createdAt: "2026-12-10T12:00:00.000Z",
  completedAt: "2026-12-10T12:30:00.000Z",
} as const;

function fieldValue(label: string): string | null {
  return screen.getByText(label).nextElementSibling?.textContent ?? null;
}

describe("página do lote (RF35.Obs1): situações", () => {
  it("enquanto carrega mostra o esqueleto com texto acessível", () => {
    renderView(() => new Promise(() => {}));
    expect(screen.getByRole("status")).toHaveTextContent("Carregando importação…");
  });

  it("analyzing: avisa que analisa o arquivo e mostra o resumo", async () => {
    renderView(
      detailWith({
        status: "analyzing",
        fileName: "vendas.xlsx",
        kind: "sales_report",
        unitName: "Unidade Centro",
      }),
    );
    expect(await screen.findByText("Analisando o arquivo…")).toBeInTheDocument();
    expect(fieldValue("Arquivo")).toBe("vendas.xlsx");
    expect(fieldValue("Tipo")).toBe("Relatório de vendas");
    expect(fieldValue("Unidade")).toBe("Unidade Centro");
    expect(fieldValue("Situação")).toBe("Analisando");
    expect(fieldValue("Enviada por")).toBe("Dona Maria");
    expect(fieldValue("Enviada em")).toBe("10/12/2026 09:00");
  });

  it("importing: avisa que grava os lançamentos", async () => {
    renderView(detailWith({ status: "importing" }));
    expect(await screen.findByText("Gravando os lançamentos…")).toBeInTheDocument();
    expect(fieldValue("Situação")).toBe("Gravando");
  });

  it("failed: mostra o texto do errorCode e o link para enviar outro arquivo", async () => {
    renderView(detailWith({ status: "failed", errorCode: "xlsx_invalid" }));
    expect(await screen.findByText(IMPORT_ERROR_TEXTS.xlsx_invalid)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Enviar outro arquivo" })).toHaveAttribute(
      "href",
      "/importacoes/nova",
    );
  });

  it("failed sem errorCode mostra o texto genérico", async () => {
    renderView(detailWith({ status: "failed", errorCode: null }));
    expect(
      await screen.findByText("Não foi possível concluir. Tente de novo."),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Enviar outro arquivo" })).toBeInTheDocument();
  });

  it("completed: contagens, link dos lançamentos importados e a data-limite do desfazer", async () => {
    renderView(detailWith(COMPLETED));
    expect(await screen.findByText("Concluída")).toBeInTheDocument();
    expect(fieldValue("Importadas")).toBe("118");
    expect(fieldValue("Duplicadas")).toBe("7");
    expect(fieldValue("Com erro")).toBe("3");
    expect(fieldValue("Enviada por")).toBe("Carlos Gerente");
    expect(screen.getByRole("link", { name: "Ver lançamentos importados" })).toHaveAttribute(
      "href",
      "/lancamentos?originChannel=import",
    );
    expect(screen.getByRole("button", { name: "Desfazer importação" })).toBeInTheDocument();
    // 10/12/2026 + 30 dias.
    expect(screen.getByText("Dá para desfazer até 09/01/2027.")).toBeInTheDocument();
  });

  it("undone: mostra a marca e a data, sem ações", async () => {
    renderView(detailWith({ status: "undone", undoneAt: "2026-12-11T13:00:00.000Z" }));
    expect(await screen.findByText("Importação desfeita em 11/12/2026 10:00")).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("link", { name: "Ver lançamentos importados" }),
    ).not.toBeInTheDocument();
  });
});

describe("página do lote: aviso do mesmo arquivo", () => {
  it("lote concluído: diz quando e leva ao outro lote", async () => {
    const other = importId(2);
    renderView(
      detailWith(
        { status: "awaiting_confirmation" },
        {
          previousSameFile: {
            importId: other,
            status: "completed",
            completedAt: "2026-12-05T12:00:00.000Z",
          },
        },
      ),
    );
    expect(
      await screen.findByText("Este mesmo arquivo já foi importado em 05/12/2026 09:00"),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Ver" })).toHaveAttribute(
      "href",
      `/importacoes/${other}`,
    );
  });

  it("outro lote aguardando confirmação ou sendo gravado", async () => {
    const first = renderView(
      detailWith(
        { status: "awaiting_confirmation" },
        {
          previousSameFile: {
            importId: importId(2),
            status: "awaiting_confirmation",
            completedAt: null,
          },
        },
      ),
    );
    expect(
      await screen.findByText("Há outro lote deste mesmo arquivo aguardando confirmação"),
    ).toBeInTheDocument();
    first.unmount();

    renderView(
      detailWith(
        { status: "awaiting_confirmation" },
        { previousSameFile: { importId: importId(3), status: "importing", completedAt: null } },
      ),
    );
    expect(
      await screen.findByText("Há outro lote deste mesmo arquivo sendo gravado"),
    ).toBeInTheDocument();
  });

  it("lote fora do acesso (importId nulo) não tem link", async () => {
    renderView(
      detailWith(
        { status: "awaiting_confirmation" },
        { previousSameFile: { importId: null, status: "importing", completedAt: null } },
      ),
    );
    expect(
      await screen.findByText("Há outro lote deste mesmo arquivo sendo gravado"),
    ).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Ver" })).not.toBeInTheDocument();
  });

  it("sem previousSameFile não mostra aviso", async () => {
    renderView(detailWith({ status: "awaiting_confirmation" }));
    expect(await screen.findByText("Aguardando confirmação")).toBeInTheDocument();
    expect(screen.queryByText(/mesmo arquivo/)).not.toBeInTheDocument();
  });
});

describe("página do lote: desfazer", () => {
  it("desfazer pede confirmação e mostra import_has_restricted com texto", async () => {
    const undo = vi.fn(() =>
      Promise.reject(new ApiError("recusado", 403, { code: "import_has_restricted" })),
    );
    const { user } = renderView(detailWith(COMPLETED), { undo });
    await user.click(await screen.findByRole("button", { name: "Desfazer importação" }));

    const dialog = await screen.findByRole("dialog");
    expect(undo).not.toHaveBeenCalled();
    expect(dialog).toHaveTextContent("Os 118 lançamentos importados vão para a lixeira.");
    expect(dialog).toHaveTextContent("09/01/2027");

    await user.click(within(dialog).getByRole("button", { name: "Desfazer" }));
    const alert = await within(dialog).findByRole("alert");
    expect(alert).toHaveTextContent(IMPORT_ACTION_ERROR_TEXTS.import_has_restricted);
    expect(undo).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["undo_window_closed", 409],
    ["conflict", 409],
    ["forbidden", 403],
    ["invalid_state", 409],
    ["not_found", 404],
  ] as const)("mostra o texto do código %s", async (code, status) => {
    const undo = vi.fn(() => Promise.reject(new ApiError("recusado", status, { code })));
    const { user } = renderView(detailWith(COMPLETED), { undo });
    await user.click(await screen.findByRole("button", { name: "Desfazer importação" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Desfazer" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      IMPORT_ACTION_ERROR_TEXTS[code],
    );
  });

  it("código desconhecido e erro de rede mostram o texto genérico", async () => {
    const undo = vi
      .fn()
      .mockRejectedValueOnce(new ApiError("estranho", 500, { code: "boom" }))
      .mockRejectedValueOnce(new ApiError("API indisponível", 0));
    const { user } = renderView(detailWith(COMPLETED), { undo });
    await user.click(await screen.findByRole("button", { name: "Desfazer importação" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Desfazer" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "Não foi possível concluir. Tente de novo.",
    );
    await user.click(within(dialog).getByRole("button", { name: "Desfazer" }));
    await waitFor(() => expect(undo).toHaveBeenCalledTimes(2));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "Não foi possível concluir. Tente de novo.",
    );
  });

  it("Cancelar fecha o diálogo sem chamar a API", async () => {
    const undo = vi.fn();
    const { user } = renderView(detailWith(COMPLETED), { undo });
    await user.click(await screen.findByRole("button", { name: "Desfazer importação" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Cancelar" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(undo).not.toHaveBeenCalled();
  });

  it("duplo clique em Desfazer chama a API uma vez e a página passa a desfeita", async () => {
    let release: (value: ImportUndoResponse) => void = () => {};
    const undone = importFixture({ ...COMPLETED, id: ID, status: "undone" });
    let done = false;
    const undo = vi.fn(() => {
      return new Promise<ImportUndoResponse>((resolve) => {
        release = (value) => {
          done = true;
          resolve(value);
        };
      });
    });
    const detail = vi.fn(() =>
      Promise.resolve(
        done
          ? importDetailFixture({ item: { ...undone, undoneAt: "2026-12-11T13:00:00.000Z" } })
          : detailWith(COMPLETED),
      ),
    );
    const { user } = renderView(detail, { undo });
    await user.click(await screen.findByRole("button", { name: "Desfazer importação" }));
    const dialog = await screen.findByRole("dialog");
    const confirm = within(dialog).getByRole("button", { name: "Desfazer" });
    await user.dblClick(confirm);
    expect(undo).toHaveBeenCalledTimes(1);

    release({ item: undone, removed: 118 });
    expect(await screen.findByText("Importação desfeita em 11/12/2026 10:00")).toBeInTheDocument();
    expect(undo).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "Desfazer importação" })).not.toBeInTheDocument();
  });
});

describe("página do lote: quem não vê as linhas (RF35.Obs8, DD-49)", () => {
  it("canSeeRows false: só situação e contagens, sem mapeamento, prévia nem Confirmar, e nenhuma chamada a rows nem a entries", async () => {
    const rows = vi.fn();
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const restricted = detailWith(
      {
        status: "awaiting_confirmation",
        canSeeRows: false,
        rowCount: 40,
        duplicateCount: 2,
        errorCount: 1,
        fileName: "folha-novembro.xlsx",
      },
      {
        // O contrato já zera isto; a tela não pode depender disso.
        rows: [importRowFixture({ description: "SALARIO SECRETO" })],
        problems: [importRowFixture({ description: "ERRO SECRETO", status: "error" })],
        file: { headerRow: 0, header: ["COLUNA SECRETA"], sample: [["CELULA SECRETA"]] },
        totals: [{ month: "2026-11", direction: "expense", count: 1, totalCents: 987_654 }],
      },
    );
    renderView(restricted, { rows });

    expect(await screen.findByText("Aguardando confirmação")).toBeInTheDocument();
    expect(fieldValue("Arquivo")).toBe("folha-novembro.xlsx");
    expect(fieldValue("Duplicadas")).toBe("2");
    expect(fieldValue("Com erro")).toBe("1");
    expect(fieldValue("Enviada por")).toBe("Dona Maria");

    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    expect(screen.queryByText(/confirmar/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/mapeamento|mapear|colunas/i)).not.toBeInTheDocument();
    for (const secret of [
      "SALARIO SECRETO",
      "ERRO SECRETO",
      "COLUNA SECRETA",
      "CELULA SECRETA",
      /9\.876,54/,
    ]) {
      expect(screen.queryByText(secret)).not.toBeInTheDocument();
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(rows).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("canSeeRows false e concluída: só o Desfazer, e a API decide (import_has_restricted)", async () => {
    const rows = vi.fn();
    const undo = vi.fn(() =>
      Promise.reject(new ApiError("recusado", 403, { code: "import_has_restricted" })),
    );
    const { user } = renderView(detailWith({ ...COMPLETED, canSeeRows: false }), { rows, undo });
    const buttons = await screen.findAllByRole("button");
    expect(buttons.map((button) => button.textContent)).toEqual(["Desfazer importação"]);
    expect(
      screen.queryByRole("link", { name: "Ver lançamentos importados" }),
    ).not.toBeInTheDocument();

    await user.click(buttons[0] as HTMLElement);
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Desfazer" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      IMPORT_ACTION_ERROR_TEXTS.import_has_restricted,
    );
    expect(rows).not.toHaveBeenCalled();
  });

  it("canSeeRows true deixa a área de conferência para o mapeamento e a prévia", async () => {
    renderView(detailWith({ status: "awaiting_confirmation", canSeeRows: true }));
    expect(await screen.findByText("Aguardando confirmação")).toBeInTheDocument();
    expect(screen.queryByText(/não pode conferir/i)).not.toBeInTheDocument();
  });
});

describe("página do lote: mapeamento (RF35.R2)", () => {
  it("aguardando confirmação com mapeamento e amostra mostra o editor", async () => {
    renderView(
      detailWith(
        { status: "awaiting_confirmation", mapping: mappingFixture() },
        { file: fileFixture() },
      ),
    );
    expect(await screen.findByText("Mapeamento das colunas")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Aplicar mapeamento" })).toBeInTheDocument();
  });

  it("extrato OFX (sem mapeamento nem amostra) não mostra o editor", async () => {
    renderView(detailWith({ status: "awaiting_confirmation", kind: "bank_statement" }));
    await screen.findByText("Aguardando confirmação");
    expect(screen.queryByText("Mapeamento das colunas")).not.toBeInTheDocument();
  });

  it("restrito não mostra o editor, mesmo que a amostra chegue", async () => {
    renderView(
      detailWith({ status: "awaiting_confirmation", canSeeRows: false }, { file: fileFixture() }),
    );
    await screen.findByText("Aguardando confirmação");
    expect(screen.queryByText("Mapeamento das colunas")).not.toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });
});

describe("página do lote: prévia e confirmação (RF35.R3)", () => {
  it("Confirmar manda expectedVersion e a página passa a Gravando", async () => {
    let confirmed = false;
    const confirm = vi.fn<ImportsApi["confirm"]>(() => {
      confirmed = true;
      return Promise.resolve({ item: importFixture({ id: ID, status: "importing" }) });
    });
    const { user } = renderView(
      () =>
        Promise.resolve(
          detailWith({ status: confirmed ? "importing" : "awaiting_confirmation", version: 8 }),
        ),
      {
        confirm,
        rows: () =>
          Promise.resolve({
            rows: [importRowFixture({ description: "Linha da prévia" })],
            nextCursor: null,
          }),
      },
    );
    expect(await screen.findByText("Linha da prévia")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Confirmar importação" }));

    await waitFor(() => expect(confirm).toHaveBeenCalledWith(ID, { expectedVersion: 8 }));
    expect(await screen.findByText("Gravando os lançamentos…")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Confirmar importação" })).not.toBeInTheDocument();
  });

  it("restrito não vê Confirmar nem linhas", async () => {
    renderView(detailWith({ status: "awaiting_confirmation", canSeeRows: false }));
    await screen.findByText("Aguardando confirmação");
    expect(screen.queryByRole("button", { name: "Confirmar importação" })).not.toBeInTheDocument();
  });
});

describe("página do lote: erros de leitura", () => {
  it("404 mostra 'Importação não encontrada nesta empresa…'", async () => {
    renderView(() => Promise.reject(new ApiError("nada", 404, { code: "not_found" })));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Importação não encontrada nesta empresa. Troque de empresa no seletor e tente de novo.",
    );
  });

  it("outro erro mostra o alerta e Tentar de novo lê outra vez", async () => {
    const detail = vi
      .fn()
      .mockRejectedValueOnce(new ApiError("API caiu", 500))
      .mockResolvedValueOnce(detailWith({ status: "importing" }));
    const { user } = renderView(detail);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Não foi possível carregar a importação.",
    );
    await user.click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByText("Gravando os lançamentos…")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});

describe("página do lote: conta que não grava (RF37.R3, R6)", () => {
  const WRITE_CONTROLS =
    /aplicar mapeamento|confirmar importação|desfazer|importar|pular|conciliar$|conciliar com este/i;
  const NEAR = importId(501);
  const CANDIDATE = importId(502);
  const ROWS = [
    importRowFixture({ position: 0, description: "Compra de hortifruti" }),
    importRowFixture({
      position: 1,
      description: "Gás do mês",
      matchKind: "near",
      matchEntryId: NEAR,
      decision: "reconcile",
    }),
    importRowFixture({
      position: 2,
      description: "Aluguel",
      candidateEntryIds: [CANDIDATE],
      decision: "skip",
    }),
  ];

  /** A tela inteira, com a sessão e a API HTTP: devolve o que ela pediu, em ordem alfabética. */
  function openScreen(
    account: Partial<ReturnType<typeof meFixture>["context"]>,
    detail: ImportDetailResponse,
  ) {
    const requests: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      requests.push(`${init?.method ?? "GET"} ${url}`);
      const body = url.includes("/rows")
        ? { rows: ROWS, nextCursor: null }
        : url.includes("/api/entries/")
          ? entrySummaryFixture({ description: `Lançamento ${url.slice(-3)}` })
          : detail;
      return new Response(JSON.stringify(body), { status: 200 });
    });
    const me = meFixture({ context: { ...meFixture().context, ...account } });
    const view = renderWithQuery(<ImportDetailScreen me={me} />);
    return { ...view, requests };
  }

  const STATUSES = [
    "analyzing",
    "importing",
    "failed",
    "awaiting_confirmation",
    "completed",
    "undone",
  ] as const;
  const ACCOUNTS = [
    { name: "ativa", account: { accountStatus: "active" }, writes: true },
    { name: "somente leitura", account: { accountStatus: "read_only" }, writes: false },
    { name: "cancelada (dono)", account: { accountStatus: "canceled" }, writes: false },
  ] as const;

  const cases = STATUSES.flatMap((status) =>
    ACCOUNTS.flatMap((entry) =>
      [true, false].map((canSeeRows) => ({ status, canSeeRows, ...entry })),
    ),
  );

  it.each(cases)("$status, conta $name, canSeeRows $canSeeRows", async (testCase) => {
    const { status, account, writes, canSeeRows } = testCase;
    openScreen(
      account,
      detailWith(
        {
          ...COMPLETED,
          status,
          canSeeRows,
          mapping: canSeeRows ? mappingFixture() : null,
          errorCode: status === "failed" ? "mapping_needed" : null,
        },
        canSeeRows && status === "awaiting_confirmation" ? { file: fileFixture() } : {},
      ),
    );
    // O resumo continua igual em qualquer conta.
    await waitFor(() => expect(fieldValue("Arquivo")).toBe("extrato-novembro.ofx"));
    expect(fieldValue("Enviada por")).toBe("Carlos Gerente");
    if (status === "awaiting_confirmation" && canSeeRows) {
      await screen.findByText("Compra de hortifruti");
    }

    const controls = [...screen.queryAllByRole("button"), ...screen.queryAllByRole("link")]
      .map((element) => element.textContent ?? "")
      .filter((text) => WRITE_CONTROLS.test(text) || text === "Enviar outro arquivo");
    const expectsControls =
      writes &&
      (status === "failed" ||
        status === "completed" ||
        (status === "awaiting_confirmation" && canSeeRows));
    if (expectsControls) expect(controls.length).toBeGreaterThan(0);
    else expect(controls).toEqual([]);
    if (!writes) expect(screen.queryByText("Mapeamento das colunas")).not.toBeInTheDocument();
    expect(screen.queryAllByRole("link", { name: "Ver lançamentos importados" })).toHaveLength(
      status === "completed" && canSeeRows ? 1 : 0,
    );
  });

  it("a leitura da prévia é a mesma nas duas contas: totais, problemas, linhas, conciliação e pedidos à API", async () => {
    const detail = detailWith(
      { status: "awaiting_confirmation", kind: "bank_statement" },
      {
        totals: [{ month: "2026-12", direction: "expense", count: 3, totalCents: 777_700 }],
        problems: [importRowFixture({ position: 9, status: "error", errorCode: "invalid_date" })],
      },
    );

    async function readings(accountStatus: "active" | "read_only") {
      const { requests, unmount } = openScreen({ accountStatus }, detail);
      expect(await screen.findByText("Compra de hortifruti")).toBeInTheDocument();
      expect(await screen.findByText("Lançamento 501")).toBeInTheDocument();
      expect(await screen.findByText("Lançamento 502")).toBeInTheDocument();
      expect(screen.getByText("R$ 7.777,00")).toBeInTheDocument();
      expect(screen.getByText(/Linha 10/)).toBeInTheDocument();
      expect(screen.getByLabelText("Situação das linhas")).toBeEnabled();
      unmount();
      vi.restoreAllMocks();
      return [...requests].sort();
    }

    expect(await readings("read_only")).toEqual(await readings("active"));
  });

  it("em somente leitura a decisão de cada linha aparece como texto", async () => {
    openScreen({ accountStatus: "read_only" }, detailWith({ status: "awaiting_confirmation" }));
    const rowOf = async (text: string) =>
      (await screen.findByText(text)).closest("li") as HTMLElement;
    expect(await rowOf("Compra de hortifruti")).toHaveTextContent("Decisão: Importar");
    expect(await rowOf("Gás do mês")).toHaveTextContent("Decisão: Conciliar");
    expect(await rowOf("Aluguel")).toHaveTextContent("Decisão: Não importar");
  });

  it("em somente leitura o candidato já escolhido fica identificado", async () => {
    const chosen = importRowFixture({
      candidateEntryIds: [NEAR, CANDIDATE],
      matchEntryId: CANDIDATE,
      decision: "reconcile",
    });
    renderView(
      detailWith({ status: "awaiting_confirmation" }),
      {
        rows: () => Promise.resolve({ rows: [chosen], nextCursor: null }),
        entrySummary: (id) =>
          Promise.resolve(entrySummaryFixture({ description: `Lançamento ${id.slice(-3)}` })),
      },
      true,
    );
    const option = (text: string) => screen.findByText(text).then((el) => el.closest("li"));
    expect(await option("Lançamento 502")).toHaveTextContent("Escolhido");
    expect(await option("Lançamento 501")).not.toHaveTextContent("Escolhido");
  });

  it("gerente sem VER_FOLHA continua sem as linhas nas duas contas", async () => {
    for (const accountStatus of ["active", "read_only"] as const) {
      const { requests, unmount } = openScreen(
        { role: "manager", accountStatus },
        detailWith({ status: "awaiting_confirmation", canSeeRows: false }),
      );
      expect(await screen.findByText(/não pode conferir as linhas/)).toBeInTheDocument();
      expect(screen.queryByText("Linhas")).not.toBeInTheDocument();
      expect(requests.filter((r) => /rows|entries/.test(r))).toEqual([]);
      unmount();
      vi.restoreAllMocks();
    }
  });
});
