import type { SubscriptionView } from "@app/core/contracts";
import { focusManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Activity, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { meFixture, restrictedMeFixture } from "@/lib/api/me-fixture";
import { tenantKey } from "@/lib/query/keys";
import {
  FULL_EXPORT_EXAMPLES,
  SUBSCRIPTION_EXAMPLE_IDS as IDS,
  SUBSCRIPTION_ERRORS,
  SUBSCRIPTION_INVOICES,
  SUBSCRIPTION_RESULTS,
  SUBSCRIPTION_VIEWS,
} from "../../../api/test/support/subscription-examples";
import { OwnedSubscriptions } from "./owned-subscriptions";
import { SubscriptionScreen } from "./subscription-screen";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn(), replace: vi.fn() }) }));
const session = vi.hoisted(() => ({ me: undefined as unknown }));
vi.mock("@/lib/auth/session", () => ({
  requireCurrentSession: async () => session.me,
  requireRestrictedSession: async () => session.me,
}));

const ORION = IDS.membershipOrionId;
const CEDRO = IDS.membershipCedroId;
const PACKAGE = IDS.exportPackageId;
const LIST = "/api/restricted/owned";
const orionItem = { membershipId: ORION, tenantName: "Orion Alimentos", accountStatus: "active" };
const cedroItem = { membershipId: CEDRO, tenantName: "Cedro Cozinha", accountStatus: "canceled" };

type Reply = { status: number; body: unknown };
type Handler = (call: Call) => Reply | Promise<Reply>;
type Call = { method: string; path: string; headers: Headers; body: unknown; signal?: AbortSignal };

let calls: Call[] = [];
let routes: Map<string, Handler>;

const reply = (body: unknown, status = 200): Reply => ({ status, body });
/** `on("GET", path, a, b)` responde `a`, depois `b`, e repete a última. */
function on(method: string, path: string, ...replies: Array<Reply | Promise<Reply>>) {
  const queue = [...replies];
  routes.set(`${method} ${path}`, () => {
    const answer = queue.length > 1 ? queue.shift() : queue[0];
    return answer as Reply | Promise<Reply>;
  });
}
const paths = (method?: string) =>
  calls.filter((call) => !method || call.method === method).map((call) => call.path);
const base = (membershipId: string) => `${LIST}/${membershipId}`;

function prepare(membershipId: string, view: SubscriptionView) {
  on("GET", `${base(membershipId)}/subscription`, reply(view));
  on("GET", `${base(membershipId)}/subscription/invoices`, reply(SUBSCRIPTION_INVOICES.paginated));
  on("GET", `${base(membershipId)}/exports/${PACKAGE}`, reply(FULL_EXPORT_EXAMPLES.ready));
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

beforeEach(() => {
  calls = [];
  routes = new Map();
  on("GET", LIST, reply({ items: [orionItem, cedroItem] }));
  prepare(ORION, SUBSCRIPTION_VIEWS.contractActive);
  prepare(CEDRO, SUBSCRIPTION_VIEWS.canceledWithinD90);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const call: Call = {
        method: init?.method ?? "GET",
        path: String(input),
        headers: new Headers(init?.headers),
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
        signal: init?.signal ?? undefined,
      };
      calls.push(call);
      const handler = routes.get(`${call.method} ${call.path}`);
      if (!handler) throw new Error(`rota não preparada: ${call.method} ${call.path}`);
      const { status, body } = await handler(call);
      return new Response(JSON.stringify(body), { status });
    }),
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/");
});

function show(ui: ReactNode = <OwnedSubscriptions />) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return { ...render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>), client };
}

const openCompany = async (name: string) =>
  fireEvent.click(await screen.findByRole("button", { name: `Abrir assinatura de ${name}` }));
const panel = (name: string) => screen.findByRole("region", { name: `Assinatura de ${name}` });
const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 30)));

describe("dono sem unidade: escolha do vínculo", () => {
  it("lista as empresas e, ao escolher Orion, mostra nome, assinatura, faturas e pacote", async () => {
    show();
    await screen.findByText("Orion Alimentos");
    expect(screen.getByText("Cedro Cozinha")).toBeInTheDocument();
    expect(paths()).toEqual([LIST]);

    await openCompany("Orion Alimentos");
    await screen.findByText("Resumo da assinatura");
    const region = await panel("Orion Alimentos");
    expect((await within(region).findAllByText("R$ 260,00")).length).toBeGreaterThan(0);
    expect(
      within(region).getByRole("button", { name: "Pedir pacote completo" }),
    ).toBeInTheDocument();
    expect(window.location.search).toBe(`?vinculo=${ORION}`);
    expect(document.activeElement).toHaveAccessibleName("Orion Alimentos");
    expect(paths().every((path) => path === LIST || path.startsWith(base(ORION)))).toBe(true);
  });

  it("troca para Cedro com a resposta de Orion pendente: nada de Orion aparece depois", async () => {
    const late = deferred<Reply>();
    on("GET", `${base(ORION)}/subscription`, late.promise);
    show();
    await openCompany("Orion Alimentos");
    await waitFor(() => expect(paths()).toContain(`${base(ORION)}/subscription`));
    const orionCall = calls.find((call) => call.path === `${base(ORION)}/subscription`);

    await openCompany("Cedro Cozinha");
    expect(orionCall?.signal?.aborted).toBe(true);
    await screen.findByText("Conta cancelada");
    const region = await panel("Cedro Cozinha");
    late.resolve(reply(SUBSCRIPTION_VIEWS.contractActive));
    await settle();

    expect(screen.queryByRole("region", { name: "Assinatura de Orion Alimentos" })).toBeNull();
    expect(within(region).queryByRole("button", { name: /cotar plano/i })).toBeNull();
    expect(window.location.search).toBe(`?vinculo=${CEDRO}`);
  });

  it("com Orion já na tela, a troca limpa tudo antes de Cedro responder", async () => {
    const slow = deferred<Reply>();
    on("GET", `${base(CEDRO)}/subscription`, slow.promise);
    window.history.replaceState(null, "", `/?vinculo=${ORION}&pacote=${PACKAGE}`);
    show();
    await screen.findByText("Parte 1 de 2");

    await openCompany("Cedro Cozinha");
    // No mesmo instante do clique, sem esperar resposta alguma.
    expect(screen.queryByText("Parte 1 de 2")).toBeNull();
    expect(screen.queryAllByText("R$ 260,00")).toEqual([]);
    expect(screen.queryByRole("button", { name: /cotar plano/i })).toBeNull();
    // O pacote de Orion não acompanha a troca.
    expect(window.location.search).toBe(`?vinculo=${CEDRO}`);
    slow.resolve(reply(SUBSCRIPTION_VIEWS.canceledWithinD90));
    await screen.findByText("Conta cancelada");
    expect(paths()).not.toContain(`${base(CEDRO)}/exports/${PACKAGE}`);
  });

  it("pedido de pacote de Orion que volta depois da troca não entra na URL nem na tela de Cedro", async () => {
    const late = deferred<Reply>();
    on("POST", `${base(ORION)}/exports`, late.promise);
    show();
    await openCompany("Orion Alimentos");
    fireEvent.click(await screen.findByRole("button", { name: "Pedir pacote completo" }));
    await openCompany("Cedro Cozinha");
    late.resolve(reply(FULL_EXPORT_EXAMPLES.created, 202));
    await settle();
    expect(window.location.search).toBe(`?vinculo=${CEDRO}`);
    expect(screen.queryByText(/Parte 1/)).toBeNull();
  });

  it("404 de Orion cujo corpo ainda chegava na hora da troca não fecha Cedro", async () => {
    const lateBody = deferred<unknown>();
    const original = vi.mocked(fetch).getMockImplementation() as typeof fetch;
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      if (String(input) !== `${base(ORION)}/subscription`) return original(input, init);
      return { ok: false, status: 404, json: () => lateBody.promise } as Response;
    });
    show();
    await openCompany("Orion Alimentos");
    await settle();
    await openCompany("Cedro Cozinha");
    lateBody.resolve(SUBSCRIPTION_ERRORS.notFound);
    await settle();

    expect(await screen.findByText("Conta cancelada")).toBeInTheDocument();
    expect(screen.queryByRole("alert", { name: /acesso/i })).toBeNull();
    expect(window.location.search).toBe(`?vinculo=${CEDRO}`);
    expect(paths().filter((path) => path === LIST)).toHaveLength(1);
  });

  it("recarregar com vínculo e pacote na URL retoma os dois", async () => {
    window.history.replaceState(null, "", `/?vinculo=${ORION}&pacote=${PACKAGE}`);
    show();
    await screen.findByText("Parte 1 de 2");
    expect(paths("POST")).toEqual([]);
  });

  it.each([IDS.commandCancelId, "nao-e-uuid"])(
    "vínculo %s na URL, que não é da pessoa: sai da URL sem consulta",
    async (id) => {
      window.history.replaceState(null, "", `/?vinculo=${id}&pacote=${PACKAGE}`);
      show();
      await screen.findByText("Orion Alimentos");
      await waitFor(() => expect(window.location.search).toBe(""));
      expect(paths()).toEqual([LIST]);
    },
  );
});

describe("sessão completa por outra empresa", () => {
  it("opera Orion sem X-Context, sem /api/context e sem tocar no cache da empresa ativa", async () => {
    on("PATCH", `${base(ORION)}/subscription`, reply(SUBSCRIPTION_RESULTS.cancelApplied200));
    on("POST", `${base(ORION)}/exports`, reply(FULL_EXPORT_EXAMPLES.created, 202));
    const { client } = show();
    const ctx = meFixture().context;
    const key = tenantKey(ctx, "subscription", "view");
    const entries = tenantKey(ctx, "entries");
    client.setQueryData(key, SUBSCRIPTION_VIEWS.trialActive);
    client.setQueryData(entries, { total: 1 });

    await openCompany("Orion Alimentos");
    fireEvent.click(await screen.findByRole("button", { name: "Pedir pacote completo" }));
    await screen.findByText("Parte 1 de 2");
    fireEvent.click(screen.getByRole("button", { name: "Cancelar assinatura" }));
    fireEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: "Confirmar cancelamento",
      }),
    );
    await waitFor(() => expect(paths("PATCH")).toHaveLength(1));
    await settle();

    expect(calls.some((call) => call.headers.has("x-context"))).toBe(false);
    expect(paths().every((path) => path.startsWith(LIST))).toBe(true);
    expect(
      client
        .getQueryCache()
        .getAll()
        .map((query) => query.queryKey),
    ).toEqual([key, entries]);
    expect(client.getQueryData(key)).toEqual(SUBSCRIPTION_VIEWS.trialActive);
    expect(client.getQueryState(key)?.isInvalidated).toBe(false);
    expect(client.getQueryState(entries)?.isInvalidated).toBe(false);
  });
});

describe("cancelar e reverter pelo vínculo", () => {
  it("relê a lista e a visão da empresa, e a outra não muda", async () => {
    const canceled = SUBSCRIPTION_VIEWS.canceledWithinD90;
    on(
      "GET",
      LIST,
      reply({ items: [orionItem, cedroItem] }),
      reply({ items: [{ ...orionItem, accountStatus: "canceled" }, cedroItem] }),
      reply({ items: [orionItem, cedroItem] }),
    );
    on(
      "GET",
      `${base(ORION)}/subscription`,
      reply(SUBSCRIPTION_VIEWS.contractActive),
      reply(canceled),
      reply(SUBSCRIPTION_RESULTS.reverseApplied200.subscription),
    );
    on(
      "PATCH",
      `${base(ORION)}/subscription`,
      reply(SUBSCRIPTION_RESULTS.cancelApplied200),
      reply(SUBSCRIPTION_RESULTS.reverseApplied200),
    );
    show();
    const badge = () =>
      screen.getByRole("button", { name: /Orion Alimentos/ }).closest("li") as HTMLElement;
    const cedro = () => screen.getByText("Cedro Cozinha").closest("li")?.textContent;
    await screen.findByText("Cedro Cozinha");
    const before = cedro();
    expect(badge()).toHaveTextContent("Ativa");

    await openCompany("Orion Alimentos");
    fireEvent.click(await screen.findByRole("button", { name: "Cancelar assinatura" }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirmar cancelamento" }));
    await waitFor(() => expect(badge()).toHaveTextContent("Cancelada"));
    expect(await screen.findByText("Conta cancelada")).toBeInTheDocument();
    expect(cedro()).toBe(before);

    const reverse = await screen.findByRole("button", { name: "Reverter cancelamento" });
    await waitFor(() => expect(reverse).toBeEnabled());
    fireEvent.click(reverse);
    fireEvent.click(await screen.findByRole("button", { name: "Confirmar reversão" }));
    await waitFor(() => expect(badge()).toHaveTextContent("Ativa"));
    await waitFor(() => expect(screen.queryByText("Conta cancelada")).toBeNull());

    expect(cedro()).toBe(before);
    expect(paths().filter((path) => path === LIST)).toHaveLength(3);
    expect(paths().some((path) => path.startsWith(base(CEDRO)))).toBe(false);
  });
});

describe("reverter depois de D90, com a entrega na tela", () => {
  it("a reversão aplicada mostra a assinatura, sem reler a entrega nem falar em acesso perdido", async () => {
    const reversed = SUBSCRIPTION_RESULTS.reverseApplied200;
    prepare(CEDRO, SUBSCRIPTION_VIEWS.canceledPostD90Limited);
    on(
      "GET",
      `${base(CEDRO)}/subscription`,
      reply(SUBSCRIPTION_VIEWS.canceledPostD90Limited),
      reply(reversed.subscription),
    );
    on(
      "GET",
      `${base(CEDRO)}/exports/${PACKAGE}`,
      reply(FULL_EXPORT_EXAMPLES.ready),
      reply(SUBSCRIPTION_ERRORS.notFound, 404),
    );
    on("PATCH", `${base(CEDRO)}/subscription`, reply(reversed));
    window.history.replaceState(null, "", `/?vinculo=${CEDRO}`);
    show();
    await screen.findByRole("button", { name: "Baixar parte 1" });
    fireEvent.click(screen.getByRole("button", { name: "Reverter cancelamento" }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirmar reversão" }));

    expect(await screen.findByText("Resumo da assinatura")).toBeInTheDocument();
    await settle();
    expect(screen.getByText("Resumo da assinatura")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(paths().filter((path) => path.endsWith(PACKAGE))).toHaveLength(1);
  });
});

describe("situação mudada em outra aba, com a entrega na tela", () => {
  it("409 na reversão relê a assinatura sem reler a entrega nem fechar o vínculo (rodada 2, N2)", async () => {
    prepare(CEDRO, SUBSCRIPTION_VIEWS.canceledPostD90Limited);
    on(
      "GET",
      `${base(CEDRO)}/subscription`,
      reply(SUBSCRIPTION_VIEWS.canceledPostD90Limited),
      reply(SUBSCRIPTION_RESULTS.reverseApplied200.subscription),
    );
    on(
      "GET",
      `${base(CEDRO)}/exports/${PACKAGE}`,
      reply(FULL_EXPORT_EXAMPLES.ready),
      reply(SUBSCRIPTION_ERRORS.notFound, 404),
    );
    on("PATCH", `${base(CEDRO)}/subscription`, reply(SUBSCRIPTION_ERRORS.subscriptionStale, 409));
    window.history.replaceState(null, "", `/?vinculo=${CEDRO}`);
    show();
    await screen.findByRole("button", { name: "Baixar parte 1" });
    fireEvent.click(screen.getByRole("button", { name: "Reverter cancelamento" }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirmar reversão" }));

    await settle();
    expect(paths().filter((path) => path.endsWith(PACKAGE))).toHaveLength(1);
    expect(screen.queryByText(/situação dessa empresa mudou/i)).toBeNull();
    // O vínculo não fechou: segue na URL e na tela, já com a visão nova.
    expect(window.location.search).toBe(`?vinculo=${CEDRO}`);
    expect(screen.getByText("Resumo da assinatura")).toBeInTheDocument();
    // A segunda leitura da lista é a da visão que mudou (D4): a situação ao lado do nome acompanha.
    expect(paths().filter((path) => path === LIST)).toHaveLength(2);
  });
});

describe("chave do pedido entre vínculos", () => {
  it("falha em Orion e pedido em Cedro usam chaves diferentes", async () => {
    for (const id of [ORION, CEDRO]) {
      on("POST", `${base(id)}/exports`, reply(SUBSCRIPTION_ERRORS.serviceUnavailable, 503));
    }
    show();
    for (const name of ["Orion Alimentos", "Cedro Cozinha"]) {
      await openCompany(name);
      fireEvent.click(await screen.findByRole("button", { name: "Pedir pacote completo" }));
      await screen.findByText(/geração de pacotes está indisponível/i);
    }
    const keys = calls
      .filter((call) => call.method === "POST")
      .map((call) => (call.body as { clientRequestId: string }).clientRequestId);
    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(2);
  });
});

describe("404 no meio: o vínculo não serve mais", () => {
  const gone = reply(SUBSCRIPTION_ERRORS.notFound, 404);
  const withoutOrion = () =>
    on("GET", LIST, reply({ items: [orionItem, cedroItem] }), reply({ items: [cedroItem] }));

  async function expectGone() {
    expect(await screen.findByRole("alert")).toHaveTextContent(/não tem mais acesso/i);
    expect(screen.queryByText("Orion Alimentos")).toBeNull();
    expect(screen.queryByRole("region", { name: /Assinatura de/ })).toBeNull();
    expect(screen.queryAllByText("R$ 260,00")).toEqual([]);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(screen.getByText("Cedro Cozinha")).toBeInTheDocument();
    // A URL é limpa num efeito, logo depois de o aviso aparecer.
    await waitFor(() => expect(window.location.search).toBe(""));
    const total = calls.length;
    await settle();
    expect(calls).toHaveLength(total);
    expect(paths().filter((path) => path === LIST)).toHaveLength(2);
  }

  it("na consulta da assinatura", async () => {
    withoutOrion();
    on("GET", `${base(ORION)}/subscription`, gone);
    show();
    await openCompany("Orion Alimentos");
    await expectGone();
  });

  it("nas faturas", async () => {
    withoutOrion();
    on("GET", `${base(ORION)}/subscription/invoices`, gone);
    show();
    await openCompany("Orion Alimentos");
    await expectGone();
  });

  it("na cotação", async () => {
    withoutOrion();
    on("POST", `${base(ORION)}/subscription/quote`, gone);
    show();
    await openCompany("Orion Alimentos");
    const quote = await screen.findByRole("button", { name: "Cotar plano Profissional" });
    await waitFor(() => expect(quote).toBeEnabled());
    fireEvent.click(quote);
    await expectGone();
  });

  it("no comando, com o diálogo aberto", async () => {
    withoutOrion();
    on("PATCH", `${base(ORION)}/subscription`, gone);
    show();
    await openCompany("Orion Alimentos");
    fireEvent.click(await screen.findByRole("button", { name: "Cancelar assinatura" }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirmar cancelamento" }));
    await expectGone();
  });

  it("no pedido do pacote", async () => {
    withoutOrion();
    on("POST", `${base(ORION)}/exports`, gone);
    show();
    await openCompany("Orion Alimentos");
    fireEvent.click(await screen.findByRole("button", { name: "Pedir pacote completo" }));
    await expectGone();
  });

  it("no link de uma parte", async () => {
    withoutOrion();
    on("POST", `${base(ORION)}/exports/${PACKAGE}/parts/${IDS.exportPart1Id}/link`, gone);
    window.history.replaceState(null, "", `/?vinculo=${ORION}&pacote=${PACKAGE}`);
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Baixar parte 1" }));
    await expectGone();
  });

  it("pacote alheio com o vínculo ainda válido: limpa a URL e volta ao botão de pedir, sem laço", async () => {
    on("GET", `${base(ORION)}/exports/${PACKAGE}`, gone);
    window.history.replaceState(null, "", `/?vinculo=${ORION}&pacote=${PACKAGE}`);
    show();
    expect(await screen.findByRole("alert")).toHaveTextContent(/pacote não está mais disponível/i);
    expect(await screen.findByRole("button", { name: "Pedir pacote completo" })).toBeEnabled();
    expect(window.location.search).toBe(`?vinculo=${ORION}`);
    await settle();
    expect(paths().filter((path) => path.endsWith(PACKAGE))).toHaveLength(1);
    expect(paths().filter((path) => path === LIST)).toHaveLength(2);
  });

  it("entrega automática que some com o vínculo ainda válido não entra em laço", async () => {
    prepare(CEDRO, SUBSCRIPTION_VIEWS.canceledPostD90Limited);
    on("GET", `${base(CEDRO)}/exports/${PACKAGE}`, gone);
    window.history.replaceState(null, "", `/?vinculo=${CEDRO}&pacote=${IDS.commandCancelId}`);
    show();
    // A empresa segue na lista: o aviso não pode dizer que a pessoa perdeu o acesso (rodada 1, P1).
    await screen.findByText(/situação dessa empresa mudou/i);
    expect(screen.queryByText(/não tem mais acesso/i)).toBeNull();
    await settle();
    await settle();
    expect(paths().filter((path) => path.endsWith(PACKAGE)).length).toBeLessThanOrEqual(2);
    expect(screen.queryByText("Acesso limitado")).toBeNull();
    expect(screen.getByRole("button", { name: /Cedro Cozinha/ })).toBeEnabled();
  });
});

describe("quem não tem vínculo elegível não vê o bloco", () => {
  it.each([
    ["lista vazia", reply({ items: [] })],
    ["403", reply(SUBSCRIPTION_ERRORS.forbidden, 403)],
  ])("%s", async (_name, answer) => {
    on("GET", LIST, answer);
    window.history.replaceState(null, "", `/?vinculo=${ORION}`);
    const { container } = show();
    await settle();
    expect(container).toBeEmptyDOMElement();
    expect(paths()).toEqual([LIST]);
  });

  it("API fora do ar: avisa sem dado nenhum e deixa tentar de novo", async () => {
    on("GET", LIST, reply({}, 503), reply({ items: [orionItem] }));
    show();
    expect(await screen.findByRole("alert")).toHaveTextContent(/não foi possível verificar/i);
    fireEvent.click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByText("Orion Alimentos")).toBeInTheDocument();
  });
});

describe("variante limitada, depois de D90", () => {
  const COMMERCIAL = /plano|preço|fatura|consultas no mês|usuários ativos|R\$|pedir/i;

  const FAMILIES = [
    {
      family: "sessão completa",
      root: "/api/subscription",
      exportsRoot: "/api/subscription/exports",
      start: () => {
        const base = meFixture().context;
        const allowedActions = ["panel:access", "subscription:manage", "support:grant"];
        const me = meFixture({
          context: { ...base, accountStatus: "canceled", allowedActions },
        });
        return show(<SubscriptionScreen me={me} />);
      },
    },
    {
      family: "vínculo sem unidade",
      root: `${base(CEDRO)}/subscription`,
      exportsRoot: `${base(CEDRO)}/exports`,
      start: () => {
        window.history.replaceState(null, "", `/?vinculo=${CEDRO}`);
        return show();
      },
    },
  ] as const;

  const reversalOnly: SubscriptionView = {
    ...SUBSCRIPTION_VIEWS.canceledPostD90Limited,
    actions: { canAccessDelivery: false, canReverse: true },
  };

  describe.each(FAMILIES)("$family", ({ root, exportsRoot, start }) => {
    it.each([
      { name: "entrega disponível", view: SUBSCRIPTION_VIEWS.canceledPostD90Limited, parts: true },
      { name: "em preparo", view: SUBSCRIPTION_VIEWS.canceledPostD90PendingPackage, parts: false },
      { name: "só reversão", view: reversalOnly, parts: false },
    ])(
      "$name: sem plano, preço, fatura, uso nem pedido, e sem as chamadas",
      async ({ view, parts }) => {
        on("GET", root, reply(view));
        on("GET", `${exportsRoot}/${PACKAGE}`, reply(FULL_EXPORT_EXAMPLES.ready));
        const { container } = start();

        await screen.findByRole("heading", { name: "Acesso limitado" });
        if (parts) await screen.findByRole("button", { name: "Baixar parte 1" });
        await settle();
        expect(container.textContent).not.toMatch(COMMERCIAL);
        expect(screen.queryByText(/Parte 1/) !== null).toBe(parts);
        expect(screen.getByRole("button", { name: "Reverter cancelamento" })).toBeEnabled();
        expect(paths().filter((path) => path !== LIST)).toEqual(
          parts ? [root, `${exportsRoot}/${PACKAGE}`] : [root],
        );
      },
    );
  });

  it("D90 passa com a página aberta: o pedido recusado troca a tela para a limitada", async () => {
    on(
      "GET",
      `${base(CEDRO)}/subscription`,
      reply(SUBSCRIPTION_VIEWS.canceledWithinD90),
      reply(SUBSCRIPTION_VIEWS.canceledPostD90PendingPackage),
    );
    on("POST", `${base(CEDRO)}/exports`, reply(SUBSCRIPTION_ERRORS.accountCanceled, 403));
    window.history.replaceState(null, "", `/?vinculo=${CEDRO}`);
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Pedir pacote completo" }));
    await screen.findByRole("heading", { name: "Acesso limitado" });
    expect(screen.queryAllByText("R$ 260,00")).toEqual([]);
  });
});

describe("pacote na tela da sessão completa", () => {
  it("a chave do pedido sobrevive à tela de erro da assinatura (rodada 1, B1)", async () => {
    const unavailable = reply(SUBSCRIPTION_ERRORS.serviceUnavailable, 503);
    const view = reply(SUBSCRIPTION_VIEWS.contractActive);
    on("GET", "/api/subscription", view, unavailable, view);
    on("GET", "/api/subscription/invoices", reply(SUBSCRIPTION_INVOICES.empty));
    on("GET", `/api/subscription/exports/${PACKAGE}`, reply(FULL_EXPORT_EXAMPLES.ready));
    on("POST", "/api/subscription/exports", unavailable, reply(FULL_EXPORT_EXAMPLES.created, 200));
    show(<SubscriptionScreen me={meFixture()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Pedir pacote completo" }));
    await screen.findByRole("alert");

    // A pessoa sai da aba e volta: a visão é relida e também falha.
    act(() => focusManager.setFocused(false));
    act(() => focusManager.setFocused(true));
    fireEvent.click(await screen.findByRole("button", { name: "Tentar novamente" }));
    focusManager.setFocused(undefined);
    fireEvent.click(await screen.findByRole("button", { name: "Pedir pacote completo" }));
    await screen.findByText("Parte 1 de 2");

    const keys = calls
      .filter((call) => call.method === "POST")
      .map((call) => (call.body as { clientRequestId: string }).clientRequestId);
    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(1);
  });

  it("pedido ainda no ar quando a tela de erro aparece: o bloco remontado o adota (rodada 2, N1)", async () => {
    const late = deferred<Reply>();
    const view = reply(SUBSCRIPTION_VIEWS.contractActive);
    on("GET", "/api/subscription", view, reply(SUBSCRIPTION_ERRORS.serviceUnavailable, 503), view);
    on("GET", "/api/subscription/invoices", reply(SUBSCRIPTION_INVOICES.empty));
    on("GET", `/api/subscription/exports/${PACKAGE}`, reply(FULL_EXPORT_EXAMPLES.ready));
    on("POST", "/api/subscription/exports", late.promise);
    show(<SubscriptionScreen me={meFixture()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Pedir pacote completo" }));

    act(() => focusManager.setFocused(false));
    act(() => focusManager.setFocused(true));
    fireEvent.click(await screen.findByRole("button", { name: "Tentar novamente" }));
    focusManager.setFocused(undefined);
    const waiting = await screen.findByRole("button", { name: "Pedindo…" });
    expect(waiting).toBeDisabled();
    fireEvent.click(waiting);
    late.resolve(reply(FULL_EXPORT_EXAMPLES.created, 202));

    await screen.findByText("Parte 1 de 2");
    expect(paths("POST")).toHaveLength(1);
    expect(window.location.search).toBe(`?pacote=${PACKAGE}`);
  });

  it("quem pode exportar vê o pedido abaixo das faturas; quem não pode, não", async () => {
    const view = SUBSCRIPTION_VIEWS.contractActive;
    on("GET", "/api/subscription", reply(view));
    on("GET", "/api/subscription/invoices", reply(SUBSCRIPTION_INVOICES.empty));
    const first = show(<SubscriptionScreen me={meFixture()} />);
    expect(await screen.findByRole("button", { name: "Pedir pacote completo" })).toBeEnabled();
    first.unmount();

    on(
      "GET",
      "/api/subscription",
      reply({ ...view, actions: { ...view.actions, canExportFull: false } }),
    );
    window.history.replaceState(null, "", `/?pacote=${PACKAGE}`);
    show(<SubscriptionScreen me={meFixture()} />);
    await screen.findByText("Nenhuma fatura registrada");
    expect(screen.queryByRole("button", { name: "Pedir pacote completo" })).toBeNull();
    expect(paths().some((path) => path.includes("/exports"))).toBe(false);
  });
});

describe("página escondida e mostrada de novo pelo Next (Activity)", () => {
  it("a assinatura volta a responder, inclusive com uma cotação interrompida no meio", async () => {
    on("POST", `${base(ORION)}/subscription/quote`, deferred<Reply>().promise);
    window.history.replaceState(null, "", `/?vinculo=${ORION}`);
    const client = new QueryClient();
    const page = (mode: "visible" | "hidden") => (
      <QueryClientProvider client={client}>
        <Activity mode={mode}>
          <OwnedSubscriptions />
        </Activity>
      </QueryClientProvider>
    );
    const { rerender } = render(page("visible"));
    const quote = () => screen.findByRole("button", { name: "Cotar plano Profissional" });
    const button = await quote();
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    await waitFor(() => expect(button).toBeDisabled());

    rerender(page("hidden"));
    rerender(page("visible"));
    await waitFor(async () => expect(await quote()).toBeEnabled());
    // A volta relê a lista e a assinatura, e as duas chamadas funcionam.
    expect(paths().filter((path) => path === LIST)).toHaveLength(2);
    expect(paths().filter((path) => path === `${base(ORION)}/subscription`)).toHaveLength(2);
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("composição das páginas", () => {
  /** Roda o componente de servidor que lê a sessão, dentro do `<Suspense>` da página. */
  async function renderPage(load: () => Promise<{ default: () => ReactNode }>, me: unknown) {
    session.me = me;
    const { default: Page } = await load();
    const boundary = Page() as { props: { children: { type: () => Promise<ReactNode> } } };
    return show(await boundary.props.children.type());
  }
  const restrictedPage = () => import("@/app/(restricted)/acesso-restrito/page");
  const companiesPage = () => import("@/app/(app)/empresas/page");

  it("/acesso-restrito: owner_no_unit vê unidades e assinaturas", async () => {
    on("GET", "/api/restricted/units", reply({ units: [] }));
    await renderPage(restrictedPage, restrictedMeFixture());
    expect(await screen.findByText("Orion Alimentos")).toBeInTheDocument();
    expect(paths().sort()).toEqual([LIST, "/api/restricted/units"].sort());
  });

  it("/acesso-restrito: no_membership não chama a lista nem mostra o bloco", async () => {
    await renderPage(restrictedPage, restrictedMeFixture({ reason: "no_membership" }));
    await settle();
    expect(screen.getByText(/não tem acesso ativo/)).toBeInTheDocument();
    expect(calls).toHaveLength(0);
  });

  it("/empresas: abaixo da lista de empresas, com uma só empresa no seletor", async () => {
    await renderPage(companiesPage, meFixture());
    expect(screen.getByRole("heading", { name: "Empresas" })).toBeInTheDocument();
    const block = await screen.findByRole("heading", { name: "Suas empresas sem unidade ativa" });
    const list = screen.getByRole("button", { name: "Entrar em Bistrô Demo" });
    expect(list.compareDocumentPosition(block) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it.each(["manager", "accountant"] as const)(
    "/empresas: %s sem vínculo elegível não vê bloco comercial",
    async (role) => {
      on("GET", LIST, reply({ items: [] }));
      await renderPage(companiesPage, meFixture({ context: { ...meFixture().context, role } }));
      await settle();
      expect(screen.queryByText(/sem unidade ativa|assinatura/i)).toBeNull();
    },
  );
});
