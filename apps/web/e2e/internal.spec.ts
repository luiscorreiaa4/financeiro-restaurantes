import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { expectNoHorizontalScroll, smallTouchTargets } from "./helpers/layout";

// Painel interno (F10a, RF38) contra a API falsa. A autorização e o conteúdo proibido são provados
// nos testes da API e do banco.
const BASE = "http://localhost:3100";
const ACCOUNT_ID = "0190a100-0000-7000-8000-000000000001";

async function signIn(page: Page, persona: "interno" | "equipe-sem2fa") {
  await page.context().addCookies([
    {
      name: "better-auth.session_token",
      value: `sessao-falsa-${persona}-${randomUUID()}`,
      url: BASE,
    },
  ]);
}

const heading = (page: Page, name: string) => page.getByRole("heading", { level: 1, name });
const visibleText = (page: Page, text: string | RegExp) =>
  page.getByText(text).filter({ visible: true }).first();

test("login em dois passos chega às contas", async ({ page }) => {
  await page.goto("/login?next=%2Finterno");
  await page.getByRole("button", { name: "Entrar com senha" }).click();
  await page.getByLabel("E-mail").fill("equipe@exemplo.com");
  await page.getByLabel("Senha").fill("demo12345");
  await page.getByRole("button", { name: "Entrar", exact: true }).click();
  await page.getByLabel("Código do app autenticador").fill("123456");
  await expect(heading(page, "Contas")).toBeVisible();
  await expect(visibleText(page, "Cantina da Praça")).toBeVisible();
});

test("contas: busca pela URL, marcador de alerta e detalhe", async ({ page }) => {
  await signIn(page, "interno");
  await page.goto("/interno");
  await expect(visibleText(page, "Alerta de custo")).toBeVisible();
  await expect(visibleText(page, "Bistrô do Porto")).toBeVisible();

  await page.getByRole("searchbox").fill("cantina");
  await page.getByRole("button", { name: "Buscar" }).click();
  await expect(page).toHaveURL(/\/interno\?q=cantina$/);
  await expect(page.getByText("Bistrô do Porto")).toHaveCount(0);

  await page.getByRole("link", { name: "Cantina da Praça" }).filter({ visible: true }).click();
  await expect(page).toHaveURL(new RegExp(`/interno/contas/${ACCOUNT_ID}$`));
  await expect(heading(page, "Cantina da Praça")).toBeVisible();
  await expect(page.getByText("11.222.333/0001-81")).toBeVisible();
  await expect(page.getByText("ana@exemplo.com")).toBeVisible();
});

test("custos: total do servidor, média sem mensagem é um traço e o mês vai para a URL", async ({
  page,
}) => {
  await signIn(page, "interno");
  await page.goto("/interno/custos?mes=2026-11");
  await expect(page.getByRole("group", { name: "Total geral" })).toContainText("US$ 5,2000");
  await expect(visibleText(page, /—/)).toBeVisible();
  await page.getByLabel("Mês").fill("2026-10");
  await expect(page).toHaveURL(/\/interno\/custos\?mes=2026-10$/);
});

test("saúde: a falha mostra tipo, empresa e código, sem conteúdo", async ({ page, isMobile }) => {
  await signIn(page, "interno");
  await page.goto("/interno/saude");
  // Tabela no computador, cartões no celular: o mesmo nome acessível nos dois.
  const failures = page.getByLabel("Mensagens com falha").filter({ visible: true });
  await expect(failures).toContainText("16/12/2026 12:30");
  await expect(failures).toContainText("Áudio");
  await expect(failures).toContainText("Cantina da Praça");
  await expect(failures).toContainText("Error:ETIMEDOUT");
  await expect(page.getByLabel("Falhas de envio").filter({ visible: true })).toContainText(
    "131047",
  );
  // No celular não há tabela: rolagem lateral sem foco de teclado reprova no axe (fonte do CI).
  if (isMobile) await expect(page.getByRole("table")).toHaveCount(0);
});

test("alertas: valor e limite do mês", async ({ page }) => {
  await signIn(page, "interno");
  await page.goto("/interno/alertas?mes=2026-12");
  await expect(page.getByText("US$ 5,2000")).toBeVisible();
  await expect(page.getByText("US$ 5,0000")).toBeVisible();
});

test("sem o segundo fator: orienta a entrar de novo, sem menu nem dados", async ({ page }) => {
  await signIn(page, "equipe-sem2fa");
  await page.goto("/interno");
  await expect(heading(page, "Entre com senha e app autenticador")).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Painel interno" })).toHaveCount(0);
  await expect(page.getByText("Cantina da Praça")).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Ativar agora" })).toHaveAttribute(
    "href",
    "/interno/ativar",
  );
});

const PAGES = [
  ["/interno", "Contas"],
  [`/interno/contas/${ACCOUNT_ID}`, "Cantina da Praça"],
  ["/interno/custos", "Custos"],
  ["/interno/saude", "Saúde"],
  ["/interno/alertas", "Alertas"],
] as const;

for (const [path, title] of PAGES) {
  test(`${path}: cabe na tela, alvos de toque e axe`, async ({ page, isMobile }) => {
    if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
    await signIn(page, "interno");
    await page.goto(path);
    await expect(heading(page, title)).toBeVisible();
    await expect(page.getByRole("status").filter({ hasText: "Carregando…" })).toHaveCount(0);
    await expectNoHorizontalScroll(page);
    if (isMobile) expect(await smallTouchTargets(page, 44)).toEqual([]);
    const { violations } = await new AxeBuilder({ page }).analyze();
    const serious = violations.filter((v) => v.impact === "serious" || v.impact === "critical");
    expect(serious.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
  });
}
