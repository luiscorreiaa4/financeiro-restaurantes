import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { expectNoHorizontalScroll } from "./helpers/layout";
import { warmRoutes } from "./warm";

test.beforeAll(async () => {
  test.setTimeout(120_000);
  await warmRoutes();
});

// Dados fixos da API falsa (e2e/fake-reports.mjs, `dreBody`). O mês vai explícito na URL: o
// padrão da tela é o mês corrente do relógio de verdade.
const T1 = "0190a000-0000-7000-8000-000000000001";
const U1 = "0190a000-0000-7000-8000-0000000000a1";
const MONTH = "month=2026-11";

async function signIn(page: Page, persona: string, unit = "all") {
  await page.context().addCookies([
    {
      name: "better-auth.session_token",
      value: `sessao-falsa-${persona}`,
      url: "http://localhost:3100",
    },
    { name: "fr_ctx", value: `${T1}.${unit}`, url: "http://localhost:3100" },
  ]);
}

// A tabela (computador) e os cartões (celular) mostram o mesmo dado: pegue o que está visível.
const visible = (page: Page, text: string | RegExp) =>
  page.getByText(text).filter({ visible: true }).first();

test("o dono vê a DRE com o Resultado do servidor e o aviso", async ({ page }) => {
  await signIn(page, "dono");
  await page.goto(`/dre?${MONTH}`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(/Novembro\/2026/);
  await expect(page.getByText("Relatório gerencial, sem valor fiscal.")).toBeVisible();
  await expect(visible(page, "Resultado operacional")).toBeVisible();
  await expect(visible(page, "R$ 3.000,00")).toBeVisible();
  await expect(visible(page, "Pessoal")).toBeVisible();
  await expect(visible(page, "Energia")).toBeVisible();
});

test("trocar para Categorias abre as sublinhas e escreve na URL", async ({ page }) => {
  await signIn(page, "dono");
  await page.goto(`/dre?${MONTH}`);
  await expect(visible(page, "Resultado operacional")).toBeVisible();
  await expect(page.getByText("Insumos").filter({ visible: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Categorias" }).click();
  await expect(page).toHaveURL(/detail=categories/);
  await expect(visible(page, "Insumos")).toBeVisible();
});

test("o gerente sem VER_FOLHA vê Pessoal (restrito), com valor e sem nome de folha", async ({
  page,
}) => {
  await signIn(page, "manager", U1);
  await page.goto(`/dre?${MONTH}&detail=categories`);
  await expect(visible(page, "Pessoal (restrito)")).toBeVisible();
  await expect(page.getByText("Salários")).toHaveCount(0);
  await expect(page.getByText("R$ 3.000,00").filter({ visible: true }).first()).toBeVisible();
});

test("o lançador não vê o menu DRE e a rota mostra acesso negado", async ({ page, isMobile }) => {
  await signIn(page, "staff");
  await page.goto("/dre");
  await expect(
    page.getByRole("heading", { name: "Você não tem acesso a esta página" }),
  ).toBeVisible();
  if (!isMobile) {
    await expect(page.getByRole("link", { name: "DRE", exact: true })).toHaveCount(0);
  }
});

test("mês sem lançamentos mostra o aviso de vazio", async ({ page }) => {
  await signIn(page, "dono");
  await page.goto("/dre?month=2026-01");
  await expect(page.getByText(/Nenhum lançamento em Janeiro\/2026/)).toBeVisible();
});

test("no celular de 360 px não há rolagem horizontal", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await signIn(page, "dono");
  await page.goto(`/dre?${MONTH}&detail=categories`);
  await expect(visible(page, "Resultado operacional")).toBeVisible();
  await expectNoHorizontalScroll(page);
});

test("o axe não acha violação séria ou crítica", async ({ page }) => {
  await signIn(page, "dono");
  await page.goto(`/dre?${MONTH}`);
  await expect(visible(page, "Resultado operacional")).toBeVisible();
  const { violations } = await new AxeBuilder({ page }).analyze();
  const serious = violations.filter((v) => v.impact === "serious" || v.impact === "critical");
  expect(serious.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
});
