import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { expectNoHorizontalScroll, smallTouchTargets } from "./helpers/layout";

// Acesso do suporte (F10b, RF38.R3) de ponta a ponta contra a API falsa: o dono autoriza, a equipe
// lê com um motivo, o dono vê o acesso na trilha, revoga, e a equipe recebe a recusa. A regra de
// verdade (24 h, folha, banco) é provada nos testes da API e do banco.
const BASE = "http://localhost:3100";
const FAKE_API = "http://localhost:4010";
const T1 = "0190a000-0000-7000-8000-000000000001";
const ACCOUNT_ID = "0190a100-0000-7000-8000-000000000001";
const REASON = "Chamado 123: conferir vendas de segunda";

test.beforeEach(async ({ request }) => {
  await request.post(`${FAKE_API}/__reset`);
});
test.afterEach(async ({ request }) => {
  await request.post(`${FAKE_API}/__reset`);
});

async function signIn(page: Page, persona: "dono" | "gerente" | "equipe") {
  await page.context().clearCookies();
  const session =
    persona === "equipe"
      ? { value: "sessao-falsa-interno-suporte" }
      : { value: `sessao-falsa-${persona === "dono" ? "dono" : "manager"}` };
  await page.context().addCookies([
    { name: "better-auth.session_token", value: session.value, url: BASE },
    { name: "fr_ctx", value: `${T1}.all`, url: BASE },
  ]);
}

const heading = (page: Page, name: string) => page.getByRole("heading", { level: 1, name });

test("o dono autoriza, a equipe lê com motivo, o dono vê o acesso e revoga", async ({ page }) => {
  await signIn(page, "dono");
  await page.goto("/configuracoes/acesso-do-suporte");
  await expect(heading(page, "Acesso do suporte")).toBeVisible();
  await expect(
    page.getByText("O suporte não tem autorização para ler seus lançamentos."),
  ).toBeVisible();
  await page.getByRole("button", { name: "Autorizar por 24 horas" }).click();
  await expect(page.getByText(/Autorizado até/)).toBeVisible();

  await signIn(page, "equipe");
  await page.goto(`/interno/contas/${ACCOUNT_ID}/lancamentos`);
  await expect(heading(page, "Lançamentos da conta")).toBeVisible();
  await page.getByRole("button", { name: "Ver lançamentos" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "motivo" })).toBeVisible();
  await page.getByLabel("Motivo do acesso").fill(REASON);
  await page.getByRole("button", { name: "Ver lançamentos" }).click();
  const totals = page.getByRole("group", { name: "Totais do mês" });
  await expect(totals).toContainText("R$ 1.000,00");
  await expect(totals).toContainText("R$ 9.000,00");
  await expect(page.getByText("Vendas do dia").filter({ visible: true }).first()).toBeVisible();

  await signIn(page, "dono");
  await page.goto("/configuracoes/acesso-do-suporte");
  const accesses = page.getByRole("list", { name: "Acessos da equipe" });
  await expect(accesses).toContainText("Luís da equipe");
  await expect(accesses).toContainText(`Motivo: ${REASON}`);
  await page.getByRole("button", { name: "Revogar" }).click();
  await expect(
    page.getByText("O suporte não tem autorização para ler seus lançamentos."),
  ).toBeVisible();

  await signIn(page, "equipe");
  await page.goto(`/interno/contas/${ACCOUNT_ID}/lancamentos`);
  await page.getByLabel("Motivo do acesso").fill(REASON);
  await page.getByRole("button", { name: "Ver lançamentos" }).click();
  await expect(
    page
      .getByRole("alert")
      .filter({ hasText: "O dono não autorizou o acesso ou a autorização venceu." }),
  ).toBeVisible();
  await expect(page.getByRole("group", { name: "Totais do mês" })).toHaveCount(0);
});

test("sem autorização a equipe não lê nada", async ({ page }) => {
  await signIn(page, "equipe");
  await page.goto(`/interno/contas/${ACCOUNT_ID}/lancamentos`);
  await page.getByLabel("Motivo do acesso").fill(REASON);
  await page.getByRole("button", { name: "Ver lançamentos" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "O dono não autorizou" })).toBeVisible();
  await expect(page.getByText("Vendas do dia")).toHaveCount(0);
});

test("gerente não vê o cartão nem a página do acesso do suporte", async ({ page }) => {
  await signIn(page, "gerente");
  await page.goto("/configuracoes");
  await expect(page.getByRole("heading", { name: "Configurações" })).toBeVisible();
  await expect(page.getByRole("link", { name: /Acesso do suporte/ })).toHaveCount(0);
});

test("o dono vê o cartão no índice de configurações", async ({ page }) => {
  await signIn(page, "dono");
  await page.goto("/configuracoes");
  await page.getByRole("link", { name: /Acesso do suporte/ }).click();
  await expect(page).toHaveURL(/\/configuracoes\/acesso-do-suporte$/);
});

for (const path of [
  "/configuracoes/acesso-do-suporte",
  `/interno/contas/${ACCOUNT_ID}/lancamentos`,
]) {
  test(`${path}: cabe na tela, alvos de toque e axe`, async ({ page, isMobile }) => {
    if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
    await signIn(page, path.startsWith("/interno") ? "equipe" : "dono");
    await page.goto(path);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await expect(page.getByRole("status").filter({ hasText: "Carregando…" })).toHaveCount(0);
    await expectNoHorizontalScroll(page);
    if (isMobile) expect(await smallTouchTargets(page, 44)).toEqual([]);
    const { violations } = await new AxeBuilder({ page }).analyze();
    const serious = violations.filter((v) => v.impact === "serious" || v.impact === "critical");
    expect(serious.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
  });
}
