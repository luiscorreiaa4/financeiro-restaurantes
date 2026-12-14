import { expect, type Page, test } from "@playwright/test";
import { expectNoHorizontalScroll } from "./helpers/layout";
import { warmRoutes } from "./warm";

test.beforeAll(async () => {
  test.setTimeout(120_000);
  await warmRoutes();
});

// O teste do convite escreve na API falsa.
test.beforeEach(async ({ request }) => {
  await request.post("http://localhost:4010/__reset");
});
test.afterEach(async ({ request }) => {
  await request.post("http://localhost:4010/__reset");
});

const T1 = "0190a000-0000-7000-8000-000000000001";

async function signIn(page: Page, persona: string, ctx?: string) {
  await page.context().addCookies([
    {
      name: "better-auth.session_token",
      value: `sessao-falsa-${persona}`,
      url: "http://localhost:3100",
    },
    ...(ctx ? [{ name: "fr_ctx", value: ctx, url: "http://localhost:3100" }] : []),
  ]);
}

const loading = (page: Page) => page.getByRole("status").filter({ hasText: "Carregando…" });

async function openCompanies(page: Page) {
  await signIn(page, "accountant", `${T1}.all`);
  await page.goto("/empresas");
  await expect(page.getByRole("heading", { name: "Empresas" })).toBeVisible();
}

const companyButtons = (page: Page) => page.getByRole("button", { name: /^Entrar em / });

test("contador sem empresa escolhida começa na lista de empresas (RF36.R4)", async ({ page }) => {
  await signIn(page, "accountant");
  await page.goto("/");

  await expect(page).toHaveURL(/\/empresas$/);
  await expect(page.getByRole("heading", { name: "Empresas" })).toBeVisible();
  await expect(loading(page)).toBeHidden();
  // Sem laço: continua na lista depois de a casca gravar o contexto.
  await page.waitForTimeout(1_000);
  await expect(page).toHaveURL(/\/empresas$/);
});

test("CA01: vê as duas empresas e nenhuma outra", async ({ page }) => {
  await openCompanies(page);

  await expect(companyButtons(page)).toHaveCount(2);
  await expect(page.getByRole("button", { name: "Entrar em Bistrô Demo" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Entrar em Pizzaria Sul" })).toBeVisible();
});

test("busca por CNPJ", async ({ page }) => {
  await openCompanies(page);

  await expect(async () => {
    await page.getByLabel("Buscar por nome ou CNPJ").fill("98.765.432/0001-10");
    await expect(companyButtons(page)).toHaveCount(1, { timeout: 2_000 });
  }).toPass();
  await expect(page.getByRole("button", { name: "Entrar em Pizzaria Sul" })).toBeVisible();
});

test("entra numa empresa e não vê Novo lançamento, Lixeira nem Importações", async ({ page }) => {
  await openCompanies(page);

  await expect(async () => {
    await page.getByRole("button", { name: "Entrar em Pizzaria Sul" }).click({ timeout: 2_000 });
    await expect(page).toHaveURL(/\/dashboard/, { timeout: 5_000 });
  }).toPass();
  await page.goto("/lancamentos");
  await expect(page.getByRole("heading", { name: "Lançamentos" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Exportar" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Novo lançamento" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Lixeira" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Importações" })).toHaveCount(0);
});

test("360 px sem rolagem horizontal em /empresas", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await openCompanies(page);

  await expectNoHorizontalScroll(page);
});

test("o dono só envia o convite do contador depois de aceitar o aviso de folha (RF36.CA03)", async ({
  page,
}) => {
  await signIn(page, "owner", `${T1}.all`);
  await page.goto("/configuracoes/colaboradores");
  await expect(page.getByRole("heading", { name: "Contador" })).toBeVisible();
  const dialog = page.getByRole("dialog");
  await expect(async () => {
    if (!(await dialog.isVisible())) {
      await page.getByRole("button", { name: "Convidar contador" }).click();
    }
    await expect(dialog).toBeVisible({ timeout: 2_000 });
  }).toPass();
  await dialog.getByLabel("Nome do contador").fill("Elisa Nova");
  await dialog.getByLabel("E-mail do contador").fill("elisa@escritorio.dev");
  await expect(dialog.getByText(/Este acesso inclui folha de pagamento/)).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Enviar convite" })).toBeDisabled();
  await dialog.getByLabel("Entendi e quero convidar").check();
  await dialog.getByRole("button", { name: "Enviar convite" }).click();

  await expect(dialog).toBeHidden();
  await expect(page.getByText("Elisa Nova")).toBeVisible();
  await expectNoHorizontalScroll(page);
});
