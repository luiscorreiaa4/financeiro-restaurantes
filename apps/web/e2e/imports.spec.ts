import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { expectNoHorizontalScroll, smallTouchTargets } from "./helpers/layout";
import { warmRoutes } from "./warm";

test.beforeAll(async () => {
  test.setTimeout(120_000);
  await warmRoutes();
});

// A API falsa (e2e/fake-imports.mjs) guarda os lotes em memória: cada teste começa e termina com
// `POST /__reset`. Por isso a spec roda com um worker só (o CI já usa um).
const FAKE_API = "http://localhost:4010";
const WEB = "http://localhost:3100";
const T1 = "0190a000-0000-7000-8000-000000000001";
const U1 = "0190a000-0000-7000-8000-0000000000a1";
// Lotes de partida da API falsa: extrato OFX aguardando e planilha concluída com folha.
const STATEMENT = "0190a800-0000-7000-8000-000000000002";
const WITH_PAYROLL = "0190a800-0000-7000-8000-000000000003";
// A análise anda um passo a cada consulta (3 s).
const DONE = { timeout: 25_000 };

test.beforeEach(async ({ request }) => {
  await request.post(`${FAKE_API}/__reset`);
});
test.afterEach(async ({ request }) => {
  await request.post(`${FAKE_API}/__reset`);
});

// Sessão e contexto juntos: sem o `fr_ctx`, a primeira visita grava o contexto e recarrega. O
// gerente e o lançador da API falsa não têm "todas as unidades": o contexto deles é a Matriz.
async function signIn(page: Page, persona: "dono" | "manager" | "staff") {
  const unit = persona === "dono" ? "all" : U1;
  await page.context().addCookies([
    {
      name: "better-auth.session_token",
      value: `sessao-falsa-${persona}`,
      url: WEB,
    },
    { name: "fr_ctx", value: `${T1}.${unit}`, url: WEB },
  ]);
}

const file = (name: string, content = "conteudo") => ({
  name,
  mimeType: "application/octet-stream",
  buffer: Buffer.from(content),
});

async function settle(page: Page) {
  await expect(page.getByRole("status").filter({ hasText: "Carregando…" })).toHaveCount(0);
}

function rowOf(page: Page, text: string) {
  return page.locator("main li").filter({ hasText: text }).last();
}

test("dono: envia planilha, espera análise, ajusta mapeamento, marca duplicada como Importar, confirma e vê Concluída", async ({
  page,
}) => {
  await signIn(page, "dono");
  await page.goto("/importacoes/nova");
  await expect(page.getByRole("heading", { name: "Nova importação" })).toBeVisible();
  await page.getByLabel("Arquivo").setInputFiles(file("vendas.xlsx"));
  await page.getByRole("button", { name: "Enviar" }).click();

  await expect(page).toHaveURL(/\/importacoes\/[0-9a-f-]{36}$/);
  await expect(page.getByText("Analisando o arquivo…")).toBeVisible();
  await expect(page.getByText("Mapeamento das colunas")).toBeVisible(DONE);

  // Ajusta o mapeamento: o lote volta à análise e depois ao mesmo ponto.
  await page.getByText("Mapeamento das colunas").click();
  await page.getByLabel("Categoria").selectOption({ label: "2: Histórico" });
  await page.getByRole("button", { name: "Aplicar mapeamento" }).click();
  await expect(page.getByText("Analisando o arquivo…")).toBeVisible();
  await expect(page.getByRole("button", { name: "Confirmar importação" })).toBeVisible(DONE);

  // A linha duplicada vem como "Não importar"; o dono a marca como "Importar".
  const duplicate = rowOf(page, "Mercadoria repetida");
  await expect(duplicate.getByRole("button", { name: "Não importar" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await duplicate.getByRole("button", { name: "Importar", exact: true }).click();
  await expect(duplicate.getByRole("button", { name: "Importar", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );

  await page.getByRole("button", { name: "Confirmar importação" }).click();
  await expect(page.getByText("Gravando os lançamentos…")).toBeVisible();
  await expect(page.getByRole("link", { name: "Ver lançamentos importados" })).toBeVisible(DONE);
  await expect(page.getByText("Concluída")).toBeVisible();
});

test("extrato: concilia a próxima e escolhe um candidato", async ({ page }) => {
  await signIn(page, "dono");
  await page.goto(`/importacoes/${STATEMENT}`);
  await expect(page.getByRole("button", { name: "Confirmar importação" })).toBeVisible(DONE);
  await expect(page.getByText("Mapeamento das colunas")).toHaveCount(0);

  // "near": o lançamento casado aparece, e a decisão alterna entre conciliar e não importar.
  const near = rowOf(page, "GAS COZ");
  await expect(near.getByText("Conciliar com", { exact: true })).toBeVisible();
  await expect(near.getByText("Energia #59")).toBeVisible();
  await near.getByRole("button", { name: "Não importar" }).click();
  await expect(near.getByRole("button", { name: "Não importar" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await near.getByRole("button", { name: "Conciliar", exact: true }).click();
  await expect(near.getByRole("button", { name: "Conciliar", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );

  // "exact": já lançado, sem decisão.
  const exact = rowOf(page, "MERCEARIA 53");
  await expect(exact.getByText("Já lançado")).toBeVisible();
  await expect(exact.getByRole("button")).toHaveCount(0);

  // Dois candidatos: a pessoa escolhe o segundo.
  const candidates = rowOf(page, "PIX MERCADO");
  await expect(candidates.getByText("Mercearia #57")).toBeVisible();
  const second = candidates.locator("li").filter({ hasText: "Energia #55" });
  await second.getByRole("button", { name: "Conciliar com este" }).click();
  await expect(second.getByRole("button", { name: "Conciliar com este" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
});

test("desfazer pede confirmação e mostra Desfeita", async ({ page }) => {
  await signIn(page, "dono");
  await page.goto(`/importacoes/${WITH_PAYROLL}`);
  await expect(page.getByRole("link", { name: "Ver lançamentos importados" })).toBeVisible();
  await expect(page.getByText(/Dá para desfazer até 09\/01\/2027/)).toBeVisible();

  await page.getByRole("button", { name: "Desfazer importação" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText(/Os 12 lançamentos importados vão para a lixeira/)).toBeVisible();
  await dialog.getByRole("button", { name: "Desfazer", exact: true }).click();

  await expect(page.getByText(/Importação desfeita em/)).toBeVisible();
  await expect(page.getByText("Desfeita", { exact: true })).toBeVisible();
});

test("gerente vê o lote restrito sem linhas", async ({ page }) => {
  await signIn(page, "manager");
  await page.goto(`/importacoes/${WITH_PAYROLL}`);
  await expect(page.getByRole("heading", { name: "Importação", exact: true })).toBeVisible();
  await expect(page.getByText("folha-de-novembro.xlsx")).toBeVisible();
  await expect(page.getByText("Concluída")).toBeVisible();
  await expect(page.getByText("Mapeamento das colunas")).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Ver lançamentos importados" })).toHaveCount(0);
  await expect(page.locator("main li")).toHaveCount(0);

  await page.getByRole("button", { name: "Desfazer importação" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Desfazer", exact: true }).click();
  await expect(page.getByRole("dialog").getByRole("alert")).toContainText(
    "só quem pode ver a folha desfaz",
  );
});

// Teste vencido (RF37.R3): o dono confere tudo e não grava. A sessão é da assinatura, com UUID.
test.describe("conta em somente leitura", () => {
  const WRITES =
    /^(Enviar|Aplicar mapeamento|Confirmar importação|Desfazer importação|Importar|Não importar|Conciliar|Conciliar com este)$/;

  test.beforeEach(async ({ page }) => {
    await page.context().addCookies([
      {
        name: "better-auth.session_token",
        value: `sessao-falsa-assinatura-vencida-${randomUUID()}`,
        url: WEB,
      },
      { name: "fr_ctx", value: `${T1}.all`, url: WEB },
    ]);
  });

  test("lista, lote e linhas aparecem, sem nenhum botão que grave", async ({ page }) => {
    await page.goto("/importacoes");
    await expect(page.getByText("extrato-novembro.ofx").filter({ visible: true })).toBeVisible();
    await expect(page.getByRole("link", { name: "Nova importação" })).toHaveCount(0);

    await page.goto(`/importacoes/${STATEMENT}`);
    const near = rowOf(page, "GAS COZ");
    await expect(near.getByText("Energia #59")).toBeVisible();
    await expect(rowOf(page, "TARIFA BANCARIA")).toBeVisible();
    await expect(page.getByRole("button", { name: WRITES })).toHaveCount(0);

    await page.goto(`/importacoes/${WITH_PAYROLL}`);
    await expect(page.getByRole("link", { name: "Ver lançamentos importados" })).toBeVisible();
    await expect(page.getByRole("button", { name: WRITES })).toHaveCount(0);
  });

  test("/importacoes/nova só avisa", async ({ page }) => {
    await page.goto("/importacoes/nova");
    await expect(page.getByText("Conta somente leitura: não é possível importar.")).toBeVisible();
    await expect(page.getByLabel("Arquivo")).toHaveCount(0);
    await expect(page.getByRole("button", { name: WRITES })).toHaveCount(0);
  });

  test("a chamada direta é recusada em toda escrita, e a leitura continua", async ({ page }) => {
    const headers = { "x-context": `${T1}.all`, origin: WEB };
    const batch = `${WEB}/api/imports/${STATEMENT}`;
    const before = await (await page.request.get(batch, { headers })).json();
    const { version } = before.item;
    for (const [method, url, data] of [
      ["POST", `${WEB}/api/imports?kind=spreadsheet_entries&unitId=${U1}&fileName=a.xlsx`, {}],
      ["PATCH", `${batch}/mapping`, { expectedVersion: version, mapping: {} }],
      ["PATCH", `${batch}/rows/0`, { decision: "skip" }],
      ["POST", `${batch}/confirm`, { expectedVersion: version }],
      ["POST", `${WEB}/api/imports/${WITH_PAYROLL}/undo`, {}],
    ] as const) {
      const response = await page.request.fetch(url, { method, headers, data });
      expect(response.status(), url).toBe(403);
      expect(await response.json(), url).toEqual({ code: "account_read_only" });
    }
    expect(await (await page.request.get(batch, { headers })).json()).toEqual(before);
  });
});

test("lançador envia XML por Lançamentos e vê o resultado", async ({ page }) => {
  await signIn(page, "staff");
  await page.goto("/lancamentos?from=2026-10-01&to=2026-11-30");
  await expect(page.getByRole("heading", { name: "Lançamentos" })).toBeVisible();
  await settle(page);
  await expect(page.getByRole("link", { name: "Importações" })).toHaveCount(0);

  await page.getByRole("button", { name: "Enviar nota (XML)" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Arquivo").setInputFiles(file("nota-ok.xml", "<NFe/>"));
  await dialog.getByRole("button", { name: "Enviar" }).click();
  await expect(dialog.getByText(/2 lançamentos criados/)).toBeVisible();
  await expect(dialog.getByText(/cadastre o CNPJ da empresa/)).toBeVisible();

  await dialog.getByLabel("Arquivo").setInputFiles(file("nota-repetida.xml", "<NFe/>"));
  await dialog.getByRole("button", { name: "Enviar" }).click();
  await expect(
    dialog.getByText("Esta nota já foi registrada em 09/12/2026 12:30 por Joana."),
  ).toBeVisible();
});

test("arquivo de 10 MiB + 1 contornando a tela chega inteiro e volta 413", async ({
  page,
  request,
}) => {
  await signIn(page, "dono");
  const response = await page.request.post(
    `${WEB}/api/imports?kind=spreadsheet_entries&unitId=${U1}&fileName=grande.xlsx`,
    {
      headers: {
        "content-type": "application/octet-stream",
        "x-client-request-id": randomUUID(),
        "x-context": `${T1}.all`,
        origin: WEB,
      },
      data: Buffer.alloc(10 * 1024 * 1024 + 1),
    },
  );
  expect(response.status()).toBe(413);
  expect(await response.json()).toEqual({ code: "file_too_large" });

  // O proxy do Next não pode ter cortado o corpo em 10 MiB: a API recebeu o byte a mais.
  const seen = await request.get(`${FAKE_API}/__imports/last-upload-bytes`);
  expect(await seen.json()).toEqual({ bytes: 10 * 1024 * 1024 + 1 });
});

test("a tela recusa arquivo de 10 MB + 1 antes de enviar", async ({ page, request }) => {
  await signIn(page, "dono");
  await page.goto("/importacoes/nova");
  await page.getByLabel("Arquivo").setInputFiles({
    name: "grande.xlsx",
    mimeType: "application/octet-stream",
    buffer: Buffer.alloc(10 * 1024 * 1024 + 1),
  });
  await page.getByRole("button", { name: "Enviar" }).click();
  await expect(
    page.getByRole("alert").filter({ hasText: "O arquivo passa de 10 MB." }),
  ).toHaveCount(1);
  const seen = await request.get(`${FAKE_API}/__imports/last-upload-bytes`);
  expect(await seen.json()).toEqual({ bytes: null });
});

test("360 px sem rolagem horizontal e, no celular, alvos de 44 px nas três telas e no lote", async ({
  page,
  isMobile,
}) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await signIn(page, "dono");
  for (const route of [
    "/importacoes",
    "/importacoes/nova",
    "/importacoes/exemplo",
    `/importacoes/${STATEMENT}`,
  ]) {
    await page.goto(route);
    await settle(page);
    await page.waitForLoadState("networkidle");
    await expectNoHorizontalScroll(page);
    if (isMobile) expect(await smallTouchTargets(page, 44), route).toEqual([]);
  }
});

test("o axe não acha violação séria ou crítica nas três telas e no lote", async ({ page }) => {
  await signIn(page, "dono");
  const results = [];
  for (const [route, heading] of [
    ["/importacoes", "Importações"],
    ["/importacoes/nova", "Nova importação"],
    ["/importacoes/exemplo", "Importação"],
    [`/importacoes/${STATEMENT}`, "Importação"],
  ] as const) {
    await page.goto(route);
    await expect(page.getByRole("heading", { name: heading, exact: true })).toBeVisible();
    await settle(page);
    results.push(await new AxeBuilder({ page }).analyze());
  }
  for (const { violations } of results) {
    const serious = violations.filter((v) => v.impact === "serious" || v.impact === "critical");
    expect(serious.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
  }
});
