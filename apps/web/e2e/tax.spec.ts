import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { expectNoHorizontalScroll } from "./helpers/layout";
import { warmRoutes } from "./warm";

test.beforeAll(async () => {
  test.setTimeout(120_000);
  await warmRoutes();
});

// A API falsa guarda a configuração do imposto em memória (e2e/fake-settings.mjs) e as respostas de
// relatórios dependem dela: cada teste começa e termina com `POST /__reset`.
const FAKE_API = "http://localhost:4010";
const T1 = "0190a000-0000-7000-8000-000000000001";
const U1 = "0190a000-0000-7000-8000-0000000000a1";
const PERIOD = "from=2026-11-01&to=2026-11-17";
const DISCLAIMER = "Estimativa gerencial. Não substitui a apuração do contador.";

test.beforeEach(async ({ request }) => {
  await request.post(`${FAKE_API}/__reset`);
});
test.afterEach(async ({ request }) => {
  await request.post(`${FAKE_API}/__reset`);
});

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

const card = (page: Page, name: string) => page.getByRole("group", { name, exact: true });
const visible = (page: Page, text: string | RegExp) =>
  page.getByText(text).filter({ visible: true }).first();

/** O dono liga o Simples Nacional pela tela, informando o RBT12 (o histórico da API falsa é curto). */
async function enableSimples(page: Page) {
  await page.goto("/configuracoes/imposto");
  await expect(page.getByRole("heading", { name: "Imposto estimado" })).toBeVisible();
  await page.getByLabel("Regime tributário").selectOption("simples_nacional");
  await page.getByLabel(/Receita dos últimos 12 meses/).fill("240000,00");
  await page.getByRole("checkbox", { name: /Calcular o imposto estimado/ }).check();
  await page.getByRole("button", { name: "Salvar" }).click();
  await expect(page.getByText("Configuração salva.")).toBeVisible();
}

test("o dono liga o Simples, informa o RBT12 e vê o cartão e a linha na DRE, com o aviso", async ({
  page,
}) => {
  await signIn(page, "dono");
  await page.goto(`/dashboard?${PERIOD}`);
  // Antes de ligar, a chave não existe: nenhum cartão (RF27.CA08).
  await expect(card(page, "Receita bruta")).toBeVisible();
  await expect(card(page, "Imposto estimado")).toHaveCount(0);

  await enableSimples(page);

  await page.goto(`/dashboard?${PERIOD}`);
  await expect(card(page, "Imposto estimado")).toContainText("R$ 482,50");
  await expect(card(page, "Imposto estimado")).toContainText("4,8% da receita");
  await expect(card(page, "Imposto estimado")).toContainText(DISCLAIMER);
  await expect(card(page, "Imposto estimado")).toContainText("RBT12 informado pelo dono");

  await page.goto("/dre?month=2026-11");
  await expect(visible(page, "Impostos sobre faturamento (estimado)")).toBeVisible();
  await expect(visible(page, "Simples Nacional (Anexo I)")).toBeVisible();
  await expect(visible(page, DISCLAIMER)).toBeVisible();
});

test("desligar a opção faz o cartão sumir", async ({ page }) => {
  await signIn(page, "dono");
  await enableSimples(page);
  await page.goto(`/dashboard?${PERIOD}`);
  await expect(card(page, "Imposto estimado")).toBeVisible();

  await page.goto("/configuracoes/imposto");
  const toggle = page.getByRole("checkbox", { name: /Calcular o imposto estimado/ });
  await expect(toggle).toBeChecked();
  await toggle.uncheck();
  await page.getByRole("button", { name: "Salvar" }).click();
  await expect(page.getByText("Configuração salva.")).toBeVisible();

  await page.goto(`/dashboard?${PERIOD}`);
  await expect(card(page, "Receita bruta")).toBeVisible();
  await expect(card(page, "Imposto estimado")).toHaveCount(0);
  await page.goto("/dre?month=2026-11");
  await expect(visible(page, "Resultado operacional")).toBeVisible();
  await expect(page.getByText(/Impostos sobre faturamento \(estimado\)/)).toHaveCount(0);
});

test("ligar sem o parâmetro exigido mostra o que falta e não grava", async ({ page }) => {
  await signIn(page, "dono");
  await page.goto("/configuracoes/imposto");
  await page.getByLabel("Regime tributário").selectOption("simples_nacional");
  await page.getByRole("checkbox", { name: /Calcular o imposto estimado/ }).check();
  await page.getByRole("button", { name: "Salvar" }).click();
  // O anunciador de rota do Next também é role=alert: filtre pelo texto.
  const alert = page.getByRole("alert").filter({ hasText: "Faltam informações para ligar" });
  await expect(alert).toContainText("Receita dos últimos 12 meses (RBT12)");
  await page.goto(`/dashboard?${PERIOD}`);
  await expect(card(page, "Imposto estimado")).toHaveCount(0);
});

test("o gerente não vê Configurações > Imposto e a rota mostra acesso negado", async ({ page }) => {
  await signIn(page, "manager", U1);
  await page.goto("/configuracoes");
  await expect(page.getByRole("heading", { name: "Configurações" })).toBeVisible();
  await expect(page.getByRole("link", { name: /Imposto estimado/ })).toHaveCount(0);
  await page.goto("/configuracoes/imposto");
  await expect(
    page.getByRole("heading", { name: "Você não tem acesso a esta página" }),
  ).toBeVisible();
});

test("o dono vê o cartão de Imposto estimado em Configurações", async ({ page }) => {
  await signIn(page, "dono");
  await page.goto("/configuracoes");
  await expect(page.getByRole("link", { name: /Imposto estimado/ })).toBeVisible();
});

test("no celular de 360 px a configuração e o cartão não rolam na horizontal", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await signIn(page, "dono");
  await enableSimples(page);
  await expectNoHorizontalScroll(page);
  await page.goto(`/dashboard?${PERIOD}`);
  await expect(card(page, "Imposto estimado")).toBeVisible();
  await expectNoHorizontalScroll(page);
  await page.goto("/dre?month=2026-11");
  await expect(visible(page, "Impostos sobre faturamento (estimado)")).toBeVisible();
  await expectNoHorizontalScroll(page);
});

test("o axe não acha violação séria ou crítica na configuração e na DRE", async ({ page }) => {
  await signIn(page, "dono");
  await enableSimples(page);
  const configuration = await new AxeBuilder({ page }).analyze();
  await page.goto("/dre?month=2026-11");
  await expect(visible(page, "Impostos sobre faturamento (estimado)")).toBeVisible();
  const dre = await new AxeBuilder({ page }).analyze();
  for (const { violations } of [configuration, dre]) {
    const serious = violations.filter((v) => v.impact === "serious" || v.impact === "critical");
    expect(
      serious.map(
        (v) => `${v.id}: ${v.help} ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`,
      ),
    ).toEqual([]);
  }
});
