import { randomUUID } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import { warmRoutes } from "./warm";

test.beforeAll(async () => {
  test.setTimeout(120_000);
  await warmRoutes();
});

// Personas da API falsa (e2e/fake-api.mjs), escolhidas pelo valor do cookie de sessão.
const T1 = "0190a000-0000-7000-8000-000000000001";
const T2 = "0190a000-0000-7000-8000-000000000002";

const U1 = "0190a000-0000-7000-8000-0000000000a1";

// `ctx`: aparelho que já abriu o painel (cookie de contexto gravado). Sem ele, a primeira visita
// grava o contexto e recarrega, o que atrapalha testes que mexem na tela logo ao abrir.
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

const visible = (page: Page, label: string) =>
  page.locator(`select[aria-label="${label}"]:visible`);

async function openNav(page: Page, isMobile: boolean) {
  // Na primeira visita a casca grava o contexto e recarrega; só mexa no menu depois disso.
  await expect(page.getByRole("status").filter({ hasText: "Carregando…" })).toBeHidden();
  // No celular a navegação fica atrás do botão do menu. Decida pelo projeto (`isMobile`), nunca por
  // `toggle.isVisible()`: a casca chega por streaming e, logo depois do `goto`, o botão ainda não
  // existe; a checagem única responde "não" e o menu do celular nunca é aberto (PF2-9).
  if (isMobile) {
    const toggle = page.getByRole("button", { name: "Abrir menu" });
    // Um clique antes da hidratação não abre nada: repete até o menu aparecer, sem fechar o aberto.
    const dialog = page.getByRole("dialog");
    await expect(async () => {
      if (!(await dialog.isVisible())) await toggle.click();
      await expect(dialog).toBeVisible({ timeout: 2_000 });
    }).toPass();
  }
  return page.getByRole("navigation", { name: /^(Principal|Menu)$/ });
}

async function expectNoHorizontalScroll(page: Page) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
}

test("dono com 2 empresas troca sem recarregar a página, fica na rota e voltar não mostra a anterior (RF02.CA05)", async ({
  page,
}) => {
  await signIn(page, "owner2", `${T1}.all`);
  // Uma página anterior no histórico: `replace` na troca não cria entrada nova. Abre `/dashboard`
  // (o destino de `/` para o dono): `/` redireciona pelo cliente depois do `load`, e essa navegação
  // pendente derrubava o `goto` seguinte (ERR_ABORTED).
  await page.goto("/dashboard");
  await expect(page).toHaveURL(/\/dashboard$/);
  await expect(visible(page, "Empresa")).toHaveValue(T1);
  await page.goto("/lancamentos?q=algo");
  await expect(visible(page, "Empresa")).toHaveValue(T1);
  // Marca o documento: se a troca recarregasse a página, a marca sumiria.
  await page.evaluate(() => {
    (window as unknown as { __doc: string }).__doc = "mesmo-documento";
  });

  // Antes da hidratação a troca não dispara o handler: repete a seleção até o valor mudar.
  await expect(async () => {
    if ((await visible(page, "Empresa").inputValue()) !== T2) {
      await visible(page, "Empresa").selectOption(T2);
    }
    await expect(visible(page, "Empresa")).toHaveValue(T2, { timeout: 3_000 });
  }).toPass({ timeout: 25_000 });

  // Mesma rota, sem a query string da empresa anterior, e o documento não foi recarregado.
  await expect(page).toHaveURL(/\/lancamentos$/);
  expect(await page.evaluate(() => (window as unknown as { __doc?: string }).__doc)).toBe(
    "mesmo-documento",
  );

  await page.goBack();
  await expect(page).toHaveURL(/\/dashboard$/);
  await expect(visible(page, "Empresa")).toHaveValue(T2);
});

test("o cookie fr_ctx existe depois de abrir a casca (o rewrite repassa o Set-Cookie)", async ({
  page,
}) => {
  await signIn(page, "owner2");
  await page.goto("/");
  await expect(visible(page, "Empresa")).toBeVisible();

  const cookies = await page.context().cookies();
  expect(cookies.some((c) => c.name === "fr_ctx" && c.value.startsWith(T1))).toBe(true);
});

const MENU = [
  {
    persona: "default",
    links: [
      "Lançamentos",
      "Dashboard",
      "DRE",
      "Exportações",
      "Importações",
      "Configurações",
      "Criar outra empresa",
    ],
  },
  {
    persona: "manager",
    links: [
      "Lançamentos",
      "Dashboard",
      "DRE",
      "Importações",
      "Configurações",
      "Criar outra empresa",
    ],
  },
  { persona: "staff", links: ["Lançamentos", "Criar outra empresa"] },
  // Dono que também é da equipe do produto (C21).
  {
    persona: "equipe",
    links: [
      "Lançamentos",
      "Dashboard",
      "DRE",
      "Exportações",
      "Importações",
      "Configurações",
      "Criar outra empresa",
      "Painel interno",
    ],
  },
  {
    persona: "accountant",
    links: [
      "Lançamentos",
      "Dashboard",
      "DRE",
      "Exportações",
      "Configurações",
      "Criar outra empresa",
    ],
  },
];

for (const { persona, links } of MENU) {
  test(`menu por papel: ${persona}`, async ({ page, isMobile }) => {
    const unit = persona === "manager" || persona === "staff" ? U1 : "all";
    await signIn(page, persona, `${T1}.${unit}`);
    await page.goto("/");

    const nav = await openNav(page, isMobile);

    await expect(nav.getByRole("link")).toHaveText(links);
  });
}

// Persona da assinatura (F9): o UUID é obrigatório e isola o estado da conta.
const subscriber = (persona: string) => `assinatura-${persona}-${randomUUID()}`;

test("menu do dono depois de D90: só criar outra empresa, e a faixa leva à assinatura", async ({
  page,
  isMobile,
}) => {
  await signIn(page, subscriber("d91-pronta"), `${T1}.all`);
  await page.goto("/configuracoes/assinatura");
  await expect(page.getByRole("link", { name: "Ver assinatura" })).toHaveAttribute(
    "href",
    "/configuracoes/assinatura",
  );
  const nav = await openNav(page, isMobile);
  await expect(nav.getByRole("link")).toHaveText(["Criar outra empresa"]);
});

test("dono de uma empresa e gerente de outra: o menu e a situação são os da empresa aberta", async ({
  page,
  isMobile,
}) => {
  await signIn(page, subscriber("dono-gerente"), `${T1}.all`);
  await page.goto("/configuracoes");
  await expect(page.locator('main a[href="/configuracoes/assinatura"]')).toBeVisible();
  await expect(async () => {
    if ((await visible(page, "Empresa").inputValue()) !== T2) {
      await visible(page, "Empresa").selectOption(T2);
    }
    await expect(visible(page, "Empresa")).toHaveValue(T2, { timeout: 3_000 });
  }).toPass({ timeout: 25_000 });
  await expect(page.locator('main a[href="/configuracoes/assinatura"]')).toHaveCount(0);
  const nav = await openNav(page, isMobile);
  await expect(nav.getByRole("link", { name: "Exportações" })).toHaveCount(0);
  await expect(nav.getByRole("link", { name: "Importações" })).toBeVisible();
});

test("gerente não vê 'Todas as unidades'", async ({ page }) => {
  await signIn(page, "manager");
  await page.goto("/");

  const units = visible(page, "Unidade");
  await expect(units).toBeVisible();
  await expect(units.locator("option")).toHaveText(["Matriz", "Filial"]);
});

test("dono vê 'Todas as unidades' quando há mais de uma unidade", async ({ page }) => {
  await signIn(page, "owner2");
  await page.goto("/");

  await expect(visible(page, "Unidade").locator("option")).toHaveText([
    "Todas as unidades",
    "Matriz",
    "Filial",
  ]);
});

test("conta em somente leitura mostra a faixa", async ({ page }) => {
  await signIn(page, "readonly");
  await page.goto("/");

  await expect(page.getByRole("status").filter({ hasText: "somente leitura" })).toBeVisible();
});

test("401 numa chamada do painel leva a /login?next=", async ({ page }) => {
  await signIn(page, `expira-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await page.goto("/lancamentos");

  await expect(page).toHaveURL(/\/login\?next=%2Flancamentos$/);
});

test("duas abas: a aba esquecida recarrega ao receber 409", async ({ page }) => {
  await signIn(page, "owner2");
  await page.goto("/");
  await expect(visible(page, "Empresa")).toHaveValue(T1);

  const other = await page.context().newPage();
  await other.goto("/");
  await expect(visible(other, "Empresa")).toHaveValue(T1);

  await visible(page, "Empresa").selectOption(T2);
  await expect(visible(page, "Empresa")).toHaveValue(T2);

  // A aba 2 ainda mostra a empresa antiga: ao voltar o foco ou abrir o seletor, a consulta de
  // unidades sai com o X-Context velho, a API responde 409 e a aba recarrega na empresa nova.
  await visible(other, "Empresa").focus();

  await expect(visible(other, "Empresa")).toHaveValue(T2);
});

test("sem rolagem horizontal com o seletor de empresa e de unidade", async ({ page }) => {
  // Contexto gravado e página final aberta: sem a recarga da primeira visita (já coberta pelo teste
  // do cookie `fr_ctx`) e sem o redirecionamento de `/`, que derrubava o `evaluate` ("Execution
  // context was destroyed").
  await signIn(page, "owner2", `${T1}.all`);
  await page.goto("/dashboard");
  await expect(page.getByRole("status").filter({ hasText: "Carregando…" })).toBeHidden();
  await expect(visible(page, "Empresa")).toBeVisible();
  await expect(visible(page, "Unidade")).toBeVisible();

  await expectNoHorizontalScroll(page);
});
