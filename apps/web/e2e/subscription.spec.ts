import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import AxeBuilder from "@axe-core/playwright";
import { test as base, expect, type Locator, type Page } from "@playwright/test";
import { expectNoHorizontalScroll, smallTouchTargets } from "./helpers/layout";
import { warmRoutes } from "./warm";

// Assinatura do dono (F9, RF37, RF29.Obs3) contra a API falsa (e2e/fake-subscription.mjs), que é
// mantida fiel ao servidor por features/subscription/fake-subscription-contract.test.ts. O que
// acontece fora da tela (a cobrança confirma, D90 passa, o vínculo some) vem de `/__subscription/*`.
const WEB = "http://localhost:3100";
const FAKE_API = "http://localhost:4010";
const T1 = "0190a000-0000-7000-8000-000000000001";
const T2 = "0190a000-0000-7000-8000-000000000002";
const PAGE = "/configuracoes/assinatura";
const OWNED = "/api/restricted/owned";
const ORION = "0190a310-0000-7000-8000-000000000011";
const CEDRO = "0190a310-0000-7000-8000-000000000012";
/** Orion de quem também tem sessão completa por outra empresa. */
const SESSION_ORION = "0190a310-0000-7000-8000-000000000021";
const MOBILE_VIEWPORT = { width: 360, height: 780 };
// O pacote anda um passo por consulta (3 s).
const PACKAGE = { timeout: 25_000 };

type Sent = { method: string; path: string; context: string | null; body: unknown };
interface Watch {
  /** Toda chamada do navegador a /api, na ordem. */
  sent: Sent[];
  /** Erro de console esperado neste teste, com o motivo. O que não tiver explicação falha. */
  explain(pattern: RegExp, reason: string): void;
  /** O token de um link de download, que não pode aparecer na tela nem no console. */
  secret(token: string): void;
}

// Vale para todos os testes: nenhum erro de console sem explicação, a família do vínculo nunca leva
// contexto e o token do link não vaza.
const test = base.extend<{ watch: Watch }>({
  watch: [
    async ({ page }, use) => {
      const sent: Sent[] = [];
      const logged: string[] = [];
      const problems: string[] = [];
      const explained: RegExp[] = [];
      const secrets: string[] = [];
      const context = page.context();
      context.on("console", (message) => {
        const line = `${message.text()} @ ${message.location().url}`;
        logged.push(message.text());
        if (message.type() === "error") problems.push(line);
      });
      context.on("weberror", (error) => problems.push(`${error.error()} @ ${error.page()?.url()}`));
      context.on("request", (request) => {
        const url = new URL(request.url());
        if (!url.pathname.startsWith("/api/")) return;
        sent.push({
          method: request.method(),
          path: url.pathname,
          context: request.headers()["x-context"] ?? null,
          body: request.postDataJSON(),
        });
      });
      await use({
        sent,
        explain: (pattern) => explained.push(pattern),
        secret: (token) => secrets.push(token),
      });
      expect(problems.filter((line) => !explained.some((p) => p.test(line)))).toEqual([]);
      expect(sent.filter((s) => s.path.startsWith(OWNED) && s.context !== null)).toEqual([]);
      for (const secret of secrets) {
        expect(logged.join("\n")).not.toContain(secret);
        for (const open of context.pages()) expect(await open.content()).not.toContain(secret);
      }
    },
    { auto: true },
  ],
});

test.beforeAll(async () => {
  test.setTimeout(120_000);
  await warmRoutes();
});
test.beforeEach(async ({ request }) => {
  await request.post(`${FAKE_API}/__reset`);
});
test.afterEach(async ({ request }) => {
  await request.post(`${FAKE_API}/__reset`);
});

/** Sessão só deste teste. `ctx` só quando a persona tem contexto (o acesso restrito não tem). */
async function signIn(page: Page, persona: string, ctx?: string) {
  await page.context().addCookies([
    {
      name: "better-auth.session_token",
      value: `sessao-falsa-assinatura-${persona}-${randomUUID()}`,
      url: WEB,
    },
    ...(ctx ? [{ name: "fr_ctx", value: ctx, url: WEB }] : []),
  ]);
}
const asOwner = (page: Page, persona: string) => signIn(page, persona, `${T1}.all`);

/** O que acontece fora da tela, na sessão do navegador. */
async function outside(page: Page, action: string, data: Record<string, unknown> = {}) {
  const response = await page.request.post(`${FAKE_API}/__subscription/${action}`, { data });
  expect(response.status(), `${action}: ${await response.text()}`).toBe(204);
}

const banner = (page: Page, text: string | RegExp) =>
  page.getByRole("status").filter({ hasText: text }).filter({ visible: true });
const READ_ONLY = "Conta em modo somente leitura";
const CANCELED = "Você ainda pode consultar e exportar os dados por 90 dias";
const summary = (page: Page) => page.getByRole("heading", { name: "Resumo da assinatura" });
/** Um dado do resumo, pelo rótulo. */
const fact = (page: Page, label: string) =>
  page
    .locator("dl > div")
    .filter({ has: page.locator("dt", { hasText: new RegExp(`^${label}$`) }) })
    .locator("dd");
const button = (page: Page | Locator, name: string) =>
  page.getByRole("button", { name, exact: true });
const processing = (page: Page) =>
  page.getByRole("status").filter({ hasText: "Solicitação registrada e em processamento." });
const dialogOf = (page: Page) => page.getByRole("alertdialog");
const invoiceRows = (page: Page) =>
  page.locator("table tbody tr, ul[aria-label=Faturas] > li").filter({ visible: true });

async function openPage(page: Page) {
  await page.goto(PAGE);
  await expect(summary(page)).toBeVisible();
}
/** Abre a empresa do vínculo e espera a assinatura dela. */
async function openOwned(page: Page, name: string) {
  await button(page, `Abrir assinatura de ${name}`).click();
  await expect(page.getByRole("heading", { name: `Assinatura de ${name}` })).toBeVisible();
}
const statusOf = (page: Page, name: string) =>
  page.locator("main li").filter({ has: button(page, `Abrir assinatura de ${name}`) });

async function openMenu(page: Page, isMobile: boolean) {
  if (!isMobile) return;
  const dialog = page.getByRole("dialog");
  await expect(async () => {
    if (!(await dialog.isVisible())) await button(page, "Abrir menu").click();
    await expect(dialog).toBeVisible({ timeout: 2_000 });
  }).toPass();
}

test.describe("retomada e pagamento", () => {
  test("teste vencido: cota, contrata e segue em somente leitura até a confirmação", async ({
    page,
  }) => {
    await asOwner(page, "vencida");
    await openPage(page);
    await expect(banner(page, READ_ONLY)).toBeVisible();
    await expect(page.getByText("Período de teste encerrado")).toBeVisible();

    await button(page, "Cotar plano Essencial").click();
    await expect(page.getByText("Cotação calculada")).toBeVisible();
    await expect(fact(page, "Valor total")).toHaveText(/R\$\s100,00/);
    await button(page, "Contratar plano").click();

    await expect(processing(page)).toBeVisible();
    for (const reload of [false, true]) {
      if (reload) await openPage(page);
      await expect(banner(page, READ_ONLY)).toBeVisible();
      await expect(fact(page, "Plano atual")).toHaveText("Teste gratuito");
      await expect(fact(page, "Situação do pagamento")).toHaveText("Pendente");
    }

    await outside(page, "confirm");
    await openPage(page);
    await expect(fact(page, "Plano atual")).toHaveText("Essencial");
    await expect(fact(page, "Situação do pagamento")).toHaveText("Em dia");
    await expect(banner(page, READ_ONLY)).toHaveCount(0);
    // O resto do painel acompanha: a conta volta a gravar.
    await page.goto("/importacoes");
    await expect(page.getByRole("link", { name: "Nova importação" })).toBeVisible();
  });

  test("a confirmação chega com a página aberta: a volta à aba tira a faixa, sem recarregar", async ({
    page,
  }) => {
    await asOwner(page, "vencida");
    await openPage(page);
    await button(page, "Cotar plano Essencial").click();
    await button(page, "Contratar plano").click();
    await expect(processing(page)).toBeVisible();
    await expect(banner(page, READ_ONLY)).toBeVisible();
    let loads = 0;
    page.on("load", () => {
      loads += 1;
    });

    await outside(page, "confirm");
    await page.evaluate(() => {
      document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
    });
    await expect(fact(page, "Situação do pagamento")).toHaveText("Em dia");
    await expect(banner(page, READ_ONLY)).toHaveCount(0);
    expect(loads).toBe(0);
  });

  test("pagamento pendente: a conta segue ativa e regulariza pelo resumo", async ({ page }) => {
    await asOwner(page, "pendente");
    await openPage(page);
    await expect(page.getByRole("note").filter({ hasText: "Pagamento pendente" })).toBeVisible();
    await expect(banner(page, READ_ONLY)).toHaveCount(0);

    await button(page, "Regularizar cobrança").click();
    await expect(processing(page)).toBeVisible();
    await expect(button(page, "Regularizar cobrança")).toHaveCount(0);
    await expect(fact(page, "Situação do pagamento")).toHaveText("Pendente");

    await outside(page, "confirm");
    await openPage(page);
    await expect(fact(page, "Situação do pagamento")).toHaveText("Em dia");
  });

  test("em atraso: regulariza pela fatura, ainda em somente leitura", async ({ page }) => {
    await asOwner(page, "atraso");
    await openPage(page);
    await expect(banner(page, READ_ONLY)).toBeVisible();
    await expect(page.getByRole("alert").filter({ hasText: "Pagamento em atraso" })).toBeVisible();

    await button(page, "Regularizar fatura de 08/12/2026").filter({ visible: true }).click();
    await expect(processing(page)).toBeVisible();
    await expect(banner(page, READ_ONLY)).toBeVisible();

    await outside(page, "confirm");
    await openPage(page);
    await expect(fact(page, "Situação do pagamento")).toHaveText("Em dia");
    await expect(banner(page, READ_ONLY)).toHaveCount(0);
  });
});

test.describe("redução de plano", () => {
  test("com excedente é recusada só com contagens, e o plano não muda (CA04)", async ({
    page,
    watch,
  }) => {
    watch.explain(/422.*\/api\/subscription$/, "a recusa que este teste pede");
    await asOwner(page, "contrato");
    await openPage(page);
    await page.getByLabel("Unidades contratadas").fill("1");
    await button(page, "Cotar plano Essencial").click();
    await expect(page.getByRole("note").filter({ hasText: "Uso acima do limite" })).toContainText(
      "2 unidades",
    );
    await button(page, "Confirmar redução").click();
    await button(dialogOf(page), "Confirmar alteração").click();

    const refusal = page
      .getByRole("main")
      .getByRole("alert")
      .filter({ hasText: "excede o uso atual" });
    await expect(refusal).toHaveText(
      "O plano selecionado excede o uso atual em 2 unidades. Desative o excedente antes de mudar de plano.",
    );
    await expect(refusal).not.toContainText(/Matriz|Filial|Centro/);
    await expect(dialogOf(page)).toHaveCount(0);
    await openPage(page);
    await expect(fact(page, "Plano atual")).toHaveText("Profissional");
    await expect(page.getByText("Alteração de plano agendada")).toHaveCount(0);
  });

  test("que cabe é confirmada no diálogo e só aparece agendada depois da confirmação", async ({
    page,
  }) => {
    await asOwner(page, "contrato");
    await openPage(page);
    await button(page, "Cotar plano Essencial").click();
    await button(page, "Confirmar redução").click();
    await expect(dialogOf(page)).toContainText("05/01/2027");
    await button(dialogOf(page), "Confirmar alteração").click();
    await expect(processing(page)).toBeVisible();
    await expect(page.getByText("Alteração de plano agendada")).toHaveCount(0);

    await outside(page, "confirm");
    await openPage(page);
    await expect(page.getByRole("note").filter({ hasText: "agendada" })).toContainText(
      "Novo plano: Essencial (Mensal, 3 unidades), previsto para 05/01/2027.",
    );
    await expect(fact(page, "Plano atual")).toHaveText("Profissional");
  });

  test("já agendada: mostra plano e data, cota e não deixa trocar de novo", async ({ page }) => {
    await asOwner(page, "reducao");
    await openPage(page);
    await expect(page.getByRole("note").filter({ hasText: "agendada" })).toContainText(
      "previsto para 05/01/2027",
    );
    await button(page, "Cotar plano Essencial").click();
    await expect(page.getByText("Cotação calculada")).toBeVisible();
    await expect(button(page, "Confirmar redução")).toHaveCount(0);
  });
});

test.describe("cancelar e reverter", () => {
  test("na sessão completa, a casca acompanha", async ({ page, watch }) => {
    await asOwner(page, "contrato");
    await openPage(page);
    await button(page, "Cancelar assinatura").click();
    const dialog = dialogOf(page);
    await dialog.getByLabel("Motivo do cancelamento").selectOption({ label: "Outro motivo" });
    await dialog.getByLabel("Detalhes (opcional)").fill("Pausa no movimento");
    await button(dialog, "Confirmar cancelamento").click();

    await expect(processing(page)).toBeVisible();
    await expect(banner(page, CANCELED)).toBeVisible();
    await expect(fact(page, "Cancelamento registrado")).toContainText("Outro motivo");
    await expect(fact(page, "Dados disponíveis até")).toHaveText("21/03/2027");
    expect(watch.sent.find((s) => s.method === "PATCH")?.body).toMatchObject({
      action: "cancel",
      reason: "other",
      reasonText: "Pausa no movimento",
    });

    await button(page, "Reverter cancelamento").click();
    await button(dialogOf(page), "Confirmar reversão").click();
    await expect(processing(page)).toBeVisible();
    // Pedido não é confirmação: a conta continua cancelada.
    await expect(banner(page, CANCELED)).toBeVisible();
    await expect(button(page, "Reverter cancelamento")).toHaveCount(0);

    await outside(page, "confirm", { action: "reverse" });
    await openPage(page);
    await expect(banner(page, CANCELED)).toHaveCount(0);
    await expect(fact(page, "Plano atual")).toHaveText("Profissional");
    await expect(button(page, "Cancelar assinatura")).toBeVisible();
  });

  test("pelo vínculo, a lista acompanha e a outra empresa não muda", async ({ page, watch }) => {
    await signIn(page, "sem-unidade");
    await page.goto("/acesso-restrito");
    await openOwned(page, "Orion Alimentos");
    await expect(statusOf(page, "Orion Alimentos")).toContainText("Somente leitura");
    await button(page, "Cancelar assinatura").click();
    await button(dialogOf(page), "Confirmar cancelamento").click();
    await expect(processing(page)).toBeVisible();
    await expect(statusOf(page, "Orion Alimentos")).toContainText("Cancelada");

    await button(page, "Reverter cancelamento").click();
    await button(dialogOf(page), "Confirmar reversão").click();
    await expect(processing(page)).toBeVisible();
    await expect(statusOf(page, "Orion Alimentos")).toContainText("Cancelada");

    await outside(page, "confirm", { membershipId: ORION, action: "reverse" });
    await page.reload();
    // Reverter recalcula: a fatura em atraso continua lá.
    await expect(statusOf(page, "Orion Alimentos")).toContainText("Somente leitura");
    await expect(statusOf(page, "Cedro Cozinha")).toContainText("Cancelada");
    expect(watch.sent.filter((s) => s.path === "/api/context")).toEqual([]);
    expect(watch.sent.filter((s) => s.path.includes(CEDRO))).toEqual([]);
  });
});

test.describe("faturas", () => {
  test("sem cobrança, o histórico diz que está vazio e não há plano à venda (P03)", async ({
    page,
  }) => {
    await asOwner(page, "teste");
    await openPage(page);
    await expect(page.getByText("Nenhuma fatura registrada")).toBeVisible();
    await expect(page.getByText("Planos disponíveis")).toHaveCount(0);
  });

  test("duas páginas e a volta ao início", async ({ page }) => {
    await asOwner(page, "contrato");
    await openPage(page);
    await expect(invoiceRows(page)).toHaveCount(20);
    const newest = await invoiceRows(page).first().textContent();
    await button(page, "Próxima página de faturas").click();
    await expect(invoiceRows(page)).toHaveCount(3);
    await expect(button(page, "Próxima página de faturas")).toHaveCount(0);
    await button(page, "Voltar ao início").click();
    await expect(invoiceRows(page)).toHaveCount(20);
    expect(await invoiceRows(page).first().textContent()).toBe(newest);
  });
});

/** Baixa a parte e confere o arquivo que o navegador recebeu. */
async function downloadPart(page: Page, watch: Watch, number: number) {
  const linked = page.waitForResponse((r) => /\/parts\/[^/]+\/link$/.test(r.url()));
  const downloading = page.waitForEvent("download");
  await button(page, `Baixar parte ${number}`).click();
  const { url } = (await (await linked).json()) as { url: string };
  watch.secret(url.split("?t=")[1] as string);
  const download = await downloading;
  expect(download.suggestedFilename()).toBe(`exportacao-completa_parte-${number}.zip`);
  const file = await readFile(await download.path());
  expect(file.subarray(0, 2).toString()).toBe("PK");
  expect(file.toString("utf8")).toContain(`Insumo sintético ${number}`);
}

const FAMILIES = [
  {
    name: "sessão completa",
    exports: "/api/subscription/exports",
    target: {},
    open: async (page: Page) => {
      await asOwner(page, "contrato");
      await openPage(page);
    },
  },
  {
    name: "vínculo",
    exports: `${OWNED}/${CEDRO}/exports`,
    target: { membershipId: CEDRO },
    open: async (page: Page) => {
      await signIn(page, "sem-unidade");
      await page.goto("/acesso-restrito");
      await openOwned(page, "Cedro Cozinha");
    },
  },
];

for (const { name, exports, target, open } of FAMILIES) {
  test.describe(`pacote integral, ${name}`, () => {
    test("pede, acompanha, retoma ao recarregar e baixa o arquivo", async ({ page, watch }) => {
      await open(page);
      await button(page, "Pedir pacote completo").click();
      await expect(page.getByText("O pacote está na fila.")).toBeVisible();
      await expect(page).toHaveURL(/[?&]pacote=[0-9a-f-]{36}/);
      await page.reload();
      await expect(page.getByText("O pacote está pronto para baixar.")).toBeVisible(PACKAGE);
      await downloadPart(page, watch, 1);
      await downloadPart(page, watch, 2);
      // Recarregar retomou o mesmo pacote: um pedido só.
      const requests = watch.sent.filter((s) => s.method === "POST" && s.path === exports);
      expect(requests).toHaveLength(1);
      const downloads = watch.sent.filter((s) => s.path.endsWith("/download"));
      expect(downloads.map((s) => s.context)).toEqual([null, null]);
      if (name === "vínculo") {
        expect(watch.sent.filter((s) => s.path === "/api/context")).toEqual([]);
      }
    });

    test("falha na geração avisa e deixa pedir outro", async ({ page }) => {
      await open(page);
      await outside(page, "fail-next", { ...target, operation: "generation" });
      await button(page, "Pedir pacote completo").click();
      await expect(page.getByText("Não foi possível gerar o pacote.")).toBeVisible(PACKAGE);
      await expect(page.getByRole("button", { name: /^Baixar parte/ })).toHaveCount(0);
      await button(page, "Pedir outro pacote").click();
      await expect(page.getByText("O pacote está na fila.")).toBeVisible();
    });

    test("503: a nova tentativa usa a mesma chave e não cria outro pacote", async ({
      page,
      watch,
    }) => {
      watch.explain(/503.*\/exports$/, "a indisponibilidade que este teste pede");
      await open(page);
      await outside(page, "fail-next", { ...target, operation: "create" });
      await button(page, "Pedir pacote completo").click();
      await expect(
        page.getByRole("alert").filter({ hasText: "A geração de pacotes está indisponível" }),
      ).toBeVisible();
      const answer = page.waitForResponse(
        (r) => r.request().method() === "POST" && r.url().endsWith(exports),
      );
      await button(page, "Pedir pacote completo").click();
      // 200 é a repetição do pedido que a API já tinha gravado; um pacote novo seria 202.
      expect((await answer).status()).toBe(200);
      await expect(page.getByText("O pacote está na fila.")).toBeVisible();
      const keys = watch.sent
        .filter((s) => s.method === "POST" && s.path === exports)
        .map((s) => (s.body as { clientRequestId: string }).clientRequestId);
      expect(keys).toHaveLength(2);
      expect(keys[0]).toBe(keys[1]);
    });
  });
}

const UNITS_403 = /403.*\/api\/units$/;
const UNITS_REASON = "depois de D90 a API recusa a lista de unidades que o seletor da casca pede";

test.describe("depois de D90 na sessão completa", () => {
  test("/ leva à assinatura, sem nada comercial; a entrega baixa e a reversão traz o painel de volta", async ({
    page,
    watch,
  }) => {
    watch.explain(UNITS_403, UNITS_REASON);
    await asOwner(page, "d91-pronta");
    await page.goto("/");
    await expect(page).toHaveURL(new RegExp(`${PAGE}$`));
    await expect(page.getByRole("heading", { name: "Acesso limitado" })).toBeVisible();
    await expect(
      banner(page, "O prazo para consultar e exportar os dados terminou."),
    ).toBeVisible();
    await expect(page.getByText(/por 90 dias/)).toHaveCount(0);
    for (const text of [
      "Planos disponíveis",
      "Faturas",
      "Pedir pacote completo",
      "R$",
      "Plano atual",
    ])
      await expect(page.getByText(text)).toHaveCount(0);

    await downloadPart(page, watch, 1);
    const paths = watch.sent.map((s) => `${s.method} ${s.path}`);
    expect(
      paths.filter((p) => /invoices|quote|POST \/api\/subscription\/exports$/.test(p)),
    ).toEqual([]);

    await button(page, "Reverter cancelamento").click();
    await button(dialogOf(page), "Confirmar reversão").click();
    await expect(processing(page)).toBeVisible();
    await expect(page.getByRole("heading", { name: "Acesso limitado" })).toBeVisible();

    await outside(page, "confirm");
    await page.goto("/");
    await expect(page).toHaveURL(/\/dashboard$/);
    await expect(banner(page, "Conta cancelada")).toHaveCount(0);
  });

  for (const persona of ["d91-preparo", "d91-reversao"]) {
    test(`${persona}: sem entrega para baixar, só a reversão`, async ({ page, watch }) => {
      watch.explain(UNITS_403, UNITS_REASON);
      await asOwner(page, persona);
      await page.goto(PAGE);
      await expect(page.getByRole("heading", { name: "Acesso limitado" })).toBeVisible();
      await expect(page.getByRole("heading", { name: "Entrega dos dados" })).toHaveCount(0);
      await expect(page.getByRole("button", { name: /^Baixar parte/ })).toHaveCount(0);
      await expect(button(page, "Reverter cancelamento")).toBeVisible();
      expect(watch.sent.filter((s) => s.path.includes("/exports"))).toEqual([]);
    });
  }

  test("D90 passa com a página aberta: a próxima ação fecha o que era comum", async ({
    page,
    watch,
  }) => {
    watch.explain(/403.*\/link$/, "o pacote pedido deixa de valer depois de D90");
    watch.explain(UNITS_403, UNITS_REASON);
    await asOwner(page, "cancelada");
    await openPage(page);
    await expect(banner(page, CANCELED)).toBeVisible();
    await button(page, "Pedir pacote completo").click();
    await expect(page.getByText("O pacote está pronto para baixar.")).toBeVisible(PACKAGE);

    await outside(page, "pass-d90", { delivery: "ready" });
    await button(page, "Baixar parte 1").click();
    await expect(page.getByRole("heading", { name: "Acesso limitado" })).toBeVisible();
    for (const text of ["Planos disponíveis", "Faturas", "Pedir outro pacote", "Plano atual"])
      await expect(page.getByText(text)).toHaveCount(0);
    // A faixa da casca não pode continuar prometendo o que acabou.
    await expect(banner(page, CANCELED)).toHaveCount(0);
    await downloadPart(page, watch, 1);
  });
});

test.describe("conta sem unidade", () => {
  test("/acesso-restrito mostra Orion e Cedro, cada uma com a própria assinatura", async ({
    page,
    watch,
  }) => {
    await signIn(page, "sem-unidade");
    await page.goto("/acesso-restrito");
    await expect(statusOf(page, "Cedro Cozinha")).toContainText("Cancelada");
    await openOwned(page, "Orion Alimentos");
    await expect(page.getByRole("alert").filter({ hasText: "Pagamento em atraso" })).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`vinculo=${ORION}`));
    await openOwned(page, "Cedro Cozinha");
    await expect(page.getByText("Pagamento em atraso")).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Assinatura de Orion Alimentos" })).toHaveCount(
      0,
    );
    await expect(page).toHaveURL(new RegExp(`vinculo=${CEDRO}`));
    // Recarregar volta à mesma empresa.
    await page.reload();
    await expect(page.getByRole("heading", { name: "Assinatura de Cedro Cozinha" })).toBeVisible();
    expect(watch.sent.filter((s) => s.path === "/api/context")).toEqual([]);
  });

  test("/empresas mostra só a que está sem unidade, e a empresa da sessão não muda", async ({
    page,
    watch,
    isMobile,
  }) => {
    await asOwner(page, "com-orion");
    await page.goto("/empresas");
    await openOwned(page, "Orion Alimentos");
    await expect(summary(page)).toBeVisible();
    await button(page, "Cancelar assinatura").click();
    await button(dialogOf(page), "Confirmar cancelamento").click();
    await expect(processing(page)).toBeVisible();
    await expect(statusOf(page, "Orion Alimentos")).toContainText("Cancelada");
    await expect(banner(page, "Conta cancelada")).toHaveCount(0);

    // Sai e volta pelo menu: o Next só esconde a página, e ela precisa continuar respondendo.
    await openMenu(page, isMobile);
    await page.getByRole("link", { name: "Exportações" }).filter({ visible: true }).click();
    await expect(page).toHaveURL(/\/exportacoes$/);
    await page.getByRole("link", { name: "Todas as empresas" }).filter({ visible: true }).click();
    await expect(page).toHaveURL(/\/empresas/);
    await button(page, "Abrir assinatura de Orion Alimentos").filter({ visible: true }).click();
    await button(page, "Reverter cancelamento").filter({ visible: true }).click();
    await button(dialogOf(page), "Confirmar reversão").click();
    await expect(processing(page).filter({ visible: true })).toBeVisible();
    expect(watch.sent.filter((s) => s.path === "/api/context")).toEqual([]);
    expect(watch.sent.some((s) => s.path.startsWith(`${OWNED}/${SESSION_ORION}/`))).toBe(true);
    await page.goto(PAGE);
    await expect(fact(page, "Plano atual")).toHaveText("Profissional");
  });

  test("a resposta atrasada de Orion não aparece em Cedro", async ({ page }) => {
    await signIn(page, "sem-unidade");
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let arrived = () => {};
    const reached = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    await page.route(`**${OWNED}/${ORION}/subscription`, async (route) => {
      const response = await route.fetch();
      arrived();
      await held;
      // A tela já abortou a chamada: entregar a resposta não pode ter efeito nem derrubar o teste.
      await route.fulfill({ response }).catch(() => undefined);
    });
    await page.goto("/acesso-restrito");
    await button(page, "Abrir assinatura de Orion Alimentos").click();
    await reached;
    await openOwned(page, "Cedro Cozinha");
    await expect(summary(page)).toBeVisible();
    const before = await page.locator("main").textContent();
    release();
    await page.unrouteAll({ behavior: "wait" });
    await expect(page.getByRole("heading", { name: "Assinatura de Orion Alimentos" })).toHaveCount(
      0,
    );
    expect(await page.locator("main").textContent()).toBe(before);
  });

  test("vínculo perdido no meio: some tudo da empresa, com aviso, e a outra continua", async ({
    page,
    watch,
  }) => {
    watch.explain(new RegExp(`404.*${ORION}`), "o vínculo deixou de servir");
    await signIn(page, "sem-unidade");
    await page.goto("/acesso-restrito");
    await openOwned(page, "Orion Alimentos");
    await expect(summary(page)).toBeVisible();
    await outside(page, "drop", { membershipId: ORION });
    await button(page, "Pedir pacote completo").click();
    const notice = page.getByRole("alert").filter({ hasText: "Você não tem mais acesso" });
    await expect(notice).toBeVisible();
    await expect(notice).toBeFocused();
    await expect(page.getByText("Orion")).toHaveCount(0);
    await expect(summary(page)).toHaveCount(0);
    await expect(page).toHaveURL(/\/acesso-restrito$/);
    await openOwned(page, "Cedro Cozinha");
    await expect(summary(page)).toBeVisible();
  });
});

test.describe("quem não é o dono", () => {
  for (const [persona, ctx] of [
    ["gerente", `${T1}.0190a000-0000-7000-8000-0000000000a1`],
    ["lancador", `${T1}.0190a000-0000-7000-8000-0000000000a1`],
    ["contador", `${T1}.all`],
  ] as const) {
    test(`${persona}: página recusada, sem cartão e sem chamada à assinatura`, async ({
      page,
      watch,
    }) => {
      await signIn(page, persona, ctx);
      await page.goto(PAGE);
      await expect(
        page.getByRole("heading", { name: "Você não tem acesso a esta página" }),
      ).toBeVisible();
      await page.goto("/configuracoes");
      await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();
      await expect(page.locator(`a[href="${PAGE}"]`)).toHaveCount(0);
      expect(watch.sent.filter((s) => s.path.startsWith("/api/subscription"))).toEqual([]);
    });
  }

  test("o dono vê o cartão em Configurações", async ({ page }) => {
    await asOwner(page, "contrato");
    await page.goto("/configuracoes");
    await page.locator(`main a[href="${PAGE}"]`).click();
    await expect(summary(page)).toBeVisible();
  });

  test("dono em uma, gerente na outra: nada da primeira aparece na segunda", async ({
    page,
    watch,
  }) => {
    await asOwner(page, "dono-gerente");
    await openPage(page);
    await expect(page.getByText(/R\$/).first()).toBeVisible();
    const select = page.locator('select[aria-label="Empresa"]:visible');
    await select.selectOption(T2);
    await expect(
      page.getByRole("heading", { name: "Você não tem acesso a esta página" }),
    ).toBeVisible();
    await expect(summary(page)).toHaveCount(0);
    await expect(page.locator("main").getByText(/R\$|Profissional|Faturas/)).toHaveCount(0);
    const inSecond = watch.sent.filter((s) => s.context?.startsWith(T2));
    expect(inSecond.filter((s) => s.path.startsWith("/api/subscription"))).toEqual([]);
  });
});

test.describe("duas abas", () => {
  test("versão velha avisa, relê e não repete o comando sozinha", async ({ page, watch }) => {
    watch.explain(/409.*\/api\/subscription$/, "a versão velha que este teste pede");
    await asOwner(page, "contrato");
    await openPage(page);
    await button(page, "Cancelar assinatura").click();
    const dialog = dialogOf(page);
    await dialog.getByLabel("Detalhes (opcional)").fill("Pausa no movimento");
    await outside(page, "bump");
    const reread = page.waitForResponse(
      (r) => r.request().method() === "GET" && r.url().endsWith("/api/subscription"),
    );
    await button(dialog, "Confirmar cancelamento").click();
    await expect(dialog.getByRole("alert")).toContainText("foram atualizados por outra ação");
    await reread;
    const commands = () => watch.sent.filter((s) => s.method === "PATCH");
    expect(commands()).toHaveLength(1);
    await expect(dialog.getByLabel("Detalhes (opcional)")).toHaveValue("Pausa no movimento");

    // A pessoa decide de novo, agora com a versão nova e outra chave.
    await button(dialog, "Confirmar cancelamento").click();
    await expect(processing(page)).toBeVisible();
    const [first, second] = commands().map(
      (s) => s.body as { expectedVersion: number; clientRequestId: string },
    );
    expect(second?.expectedVersion).toBe((first?.expectedVersion as number) + 1);
    expect(second?.clientRequestId).not.toBe(first?.clientRequestId);
  });

  test("empresa trocada em outra aba: o comando não vai e o motivo digitado fica", async ({
    page,
    watch,
  }) => {
    watch.explain(/409.*\/api\//, "o contexto trocado que este teste pede");
    await asOwner(page, "dono-gerente");
    await openPage(page);
    await button(page, "Cancelar assinatura").click();
    const dialog = dialogOf(page);
    await dialog.getByLabel("Motivo do cancelamento").selectOption({ label: "Troquei de sistema" });
    await dialog.getByLabel("Detalhes (opcional)").fill("Texto que não pode sumir");

    const other = await page.context().newPage();
    await other.goto("/dashboard");
    await other.locator('select[aria-label="Empresa"]:visible').selectOption(T2);
    await expect(other.locator('select[aria-label="Empresa"]:visible')).toHaveValue(T2);

    await button(dialog, "Confirmar cancelamento").click();
    await expect(dialog.getByRole("alert")).toContainText("A empresa foi trocada em outra aba");
    await expect(dialog.getByLabel("Motivo do cancelamento")).toHaveValue("switched");
    await expect(dialog.getByLabel("Detalhes (opcional)")).toHaveValue("Texto que não pode sumir");
    await button(dialog, "Recarregar página").click();
    await expect(
      page.getByRole("heading", { name: "Você não tem acesso a esta página" }),
    ).toBeVisible();
  });

  test("voltar para a aba depois da troca também não perde o motivo digitado", async ({
    page,
    watch,
  }) => {
    watch.explain(/409.*\/api\//, "o contexto trocado que este teste pede");
    await asOwner(page, "dono-gerente");
    await openPage(page);
    await button(page, "Cancelar assinatura").click();
    const dialog = dialogOf(page);
    await dialog.getByLabel("Detalhes (opcional)").fill("Texto que não pode sumir");
    const switched = await page.request.post(`${WEB}/api/context`, {
      data: { tenantId: T2, unitId: "all" },
      headers: { origin: WEB },
    });
    expect(switched.status()).toBe(204);
    let navigations = 0;
    page.on("framenavigated", () => {
      navigations += 1;
    });
    const refusedRead = page.waitForResponse(
      (r) => r.request().method() === "GET" && r.status() === 409,
    );
    // O Playwright não esconde a aba de trás: este é o evento que o navegador emite na volta.
    await page.evaluate(() => {
      document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
    });
    // A casca relê as exportações na volta: sem a proteção, este 409 recarregaria a página.
    await refusedRead;
    await expect(dialog.getByLabel("Detalhes (opcional)")).toHaveValue("Texto que não pode sumir");
    await button(dialog, "Confirmar cancelamento").click();
    await expect(dialog.getByRole("alert")).toContainText("A empresa foi trocada em outra aba");
    expect(navigations).toBe(0);
  });
});

/** Links do conteúdo e da faixa com menos de 44 px. Link no meio de uma frase é exceção (2.5.8). */
async function smallLinks(page: Page) {
  return page.evaluate(() =>
    [...document.querySelectorAll('main a, [role="status"] a')]
      .filter((el) => el.getClientRects().length > 0 && !el.matches('[href^="mailto:"]'))
      .map((el) => ({ text: el.textContent, box: el.getBoundingClientRect() }))
      .filter(({ box }) => box.width < 43.5 || box.height < 43.5)
      .map(({ text, box }) => `${text} (${Math.round(box.width)}x${Math.round(box.height)})`),
  );
}
async function expectFits(page: Page, isMobile: boolean) {
  await expectNoHorizontalScroll(page);
  if (!isMobile) return;
  expect(await smallTouchTargets(page, 44)).toEqual([]);
  expect(await smallLinks(page)).toEqual([]);
}
async function expectAccessible(page: Page) {
  const { violations } = await new AxeBuilder({ page }).analyze();
  const serious = violations.filter((v) => v.impact === "serious" || v.impact === "critical");
  const where = serious.flatMap((v) => v.nodes.map((n) => `${v.id}: ${n.target} ${n.html}`));
  expect(where).toEqual([]);
}
/** Abre pelo botão, mede, fecha pelo "Voltar" e confere a volta do foco. */
async function checkDialog(page: Page, isMobile: boolean, trigger: string) {
  await button(page, trigger).click();
  const dialog = dialogOf(page);
  await expect(dialog).toBeVisible();
  await dialog.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
  // O foco entra no diálogo e não sai dele.
  expect(await dialog.evaluate((el) => el.contains(document.activeElement))).toBe(true);
  expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
  await expectFits(page, isMobile);
  await button(dialog, "Voltar").click();
  await expect(dialog).toHaveCount(0);
  await expect(button(page, trigger)).toBeFocused();
}

test.describe("forma: 360 px, toque e foco", () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize(MOBILE_VIEWPORT);
  });

  test("visão completa, com cotação, redução e cancelamento", async ({ page, isMobile }) => {
    await asOwner(page, "contrato");
    await openPage(page);
    await expect(invoiceRows(page)).toHaveCount(20);
    await expectFits(page, isMobile);
    await checkDialog(page, isMobile, "Cancelar assinatura");
    await button(page, "Cotar plano Essencial").click();
    await expect(page.getByText("Cotação calculada")).toBeVisible();
    await expectFits(page, isMobile);
    await checkDialog(page, isMobile, "Confirmar redução");
  });

  test("em atraso, com a faixa e o link dela", async ({ page, isMobile }) => {
    await asOwner(page, "atraso");
    await openPage(page);
    await expect(page.getByRole("link", { name: "Ver assinatura" })).toBeVisible();
    await expectFits(page, isMobile);
  });

  test("visão limitada, com entrega e reversão", async ({ page, isMobile, watch }) => {
    watch.explain(UNITS_403, UNITS_REASON);
    await asOwner(page, "d91-pronta");
    await page.goto(PAGE);
    await expect(button(page, "Baixar parte 1")).toBeVisible();
    await expectFits(page, isMobile);
    await checkDialog(page, isMobile, "Reverter cancelamento");
  });

  for (const [persona, route, ctx] of [
    ["sem-unidade", "/acesso-restrito", undefined],
    ["com-orion", "/empresas", `${T1}.all`],
  ] as const) {
    test(`vínculo em ${route}: o foco vai para a empresa aberta`, async ({ page, isMobile }) => {
      await signIn(page, persona, ctx);
      await page.goto(route);
      await openOwned(page, "Orion Alimentos");
      await expect(page.getByRole("group", { name: "Orion Alimentos" })).toBeFocused();
      await expect(invoiceRows(page)).toHaveCount(3);
      await expectFits(page, isMobile);
      await checkDialog(page, isMobile, "Cancelar assinatura");
      if (persona === "sem-unidade") {
        await openOwned(page, "Cedro Cozinha");
        await expect(page.getByRole("group", { name: "Cedro Cozinha" })).toBeFocused();
        await expect(summary(page)).toBeVisible();
        await expectFits(page, isMobile);
        await checkDialog(page, isMobile, "Reverter cancelamento");
      }
    });
  }
});

test.describe("axe sem violação séria", () => {
  /** A tela e, aberto, o diálogo do botão. */
  async function check(page: Page, trigger: string) {
    await expectAccessible(page);
    await button(page, trigger).click();
    const dialog = dialogOf(page);
    await expect(dialog).toBeVisible();
    await dialog.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
    await expectAccessible(page);
  }

  for (const persona of ["contrato", "atraso", "cancelada"]) {
    test(`visão completa, ${persona}`, async ({ page }) => {
      await asOwner(page, persona);
      await openPage(page);
      await expect(invoiceRows(page).first()).toBeVisible();
      await check(page, persona === "cancelada" ? "Reverter cancelamento" : "Cancelar assinatura");
    });
  }

  test("visão limitada", async ({ page, watch }) => {
    watch.explain(UNITS_403, UNITS_REASON);
    await asOwner(page, "d91-pronta");
    await page.goto(PAGE);
    await expect(button(page, "Baixar parte 1")).toBeVisible();
    await check(page, "Reverter cancelamento");
  });

  for (const [persona, route, ctx] of [
    ["sem-unidade", "/acesso-restrito", undefined],
    ["com-orion", "/empresas", `${T1}.all`],
  ] as const) {
    test(`vínculo em ${route}`, async ({ page }) => {
      await signIn(page, persona, ctx);
      await page.goto(route);
      await openOwned(page, "Orion Alimentos");
      await expect(invoiceRows(page)).toHaveCount(3);
      await check(page, "Cancelar assinatura");
    });
  }
});
