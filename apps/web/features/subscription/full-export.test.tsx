import type { FullExportPackage } from "@app/core/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Activity, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { meFixture } from "@/lib/api/me-fixture";
import {
  FULL_EXPORT_EXAMPLES,
  SUBSCRIPTION_EXAMPLE_IDS as IDS,
  SUBSCRIPTION_ERRORS,
} from "../../../api/test/support/subscription-examples";
import { FullExport } from "./full-export";
import { useOwnedSubscriptionScope, useSubscriptionScope } from "./use-subscription";

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const PACKAGE = IDS.exportPackageId;
const REQUEST = "Pedir pacote completo";
const { created, queued, generating, ready, failed, withExpiredPart } = FULL_EXPORT_EXAMPLES;

type Call = { method: string; path: string; headers: Headers; body: unknown };
type Answer = { status?: number; body: unknown } | "offline" | "truncated" | Promise<Answer>;

let calls: Call[] = [];
/** Respostas por operação, consumidas em ordem; a última se repete. */
let answers: { create: Answer[]; get: Answer[]; link: Answer[] };

const ok = (body: unknown, status = 200): Answer => ({ status, body });
const refuse = (status: number, body: unknown): Answer => ({ status, body });
const next = (queue: Answer[]): Answer => {
  const answer = queue.length > 1 ? queue.shift() : queue[0];
  if (answer === undefined) throw new Error("operação não preparada neste teste");
  return answer;
};
const callsTo = (kind: "create" | "get" | "link") =>
  calls.filter(({ method, path }) =>
    kind === "get"
      ? method === "GET"
      : method === "POST" && path.endsWith("/link") === (kind === "link"),
  );
const keysSent = () =>
  callsTo("create").map((call) => (call.body as { clientRequestId: string }).clientRequestId);

beforeEach(() => {
  calls = [];
  answers = { create: [ok(created, 202)], get: [ok(ready)], link: [] };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const call: Call = {
        method: init?.method ?? "GET",
        path: String(input),
        headers: new Headers(init?.headers),
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      };
      calls.push(call);
      const kind = call.method === "GET" ? "get" : call.path.endsWith("/link") ? "link" : "create";
      const answer = await next(answers[kind]);
      if (init?.signal?.aborted) throw new DOMException("abortado", "AbortError");
      if (answer === "offline") throw new TypeError("sem rede");
      if (answer === "truncated") return new Response('{"id":"01', { status: 202 });
      return new Response(JSON.stringify(answer.body), { status: answer.status ?? 200 });
    }),
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/");
});

const onNotFound = vi.fn();
const FAMILIES = [
  {
    family: "sessão completa",
    base: "/api/subscription/exports",
    link: FULL_EXPORT_EXAMPLES.sessionDownloadLink,
    useScope: () => useSubscriptionScope(meFixture()),
  },
  {
    family: "vínculo sem unidade",
    base: `/api/restricted/owned/${IDS.membershipOrionId}/exports`,
    link: FULL_EXPORT_EXAMPLES.restrictedDownloadLink,
    useScope: () => useOwnedSubscriptionScope(IDS.membershipOrionId, onNotFound),
  },
] as const;

type Family = (typeof FAMILIES)[number];

function Harness({
  family,
  ...props
}: {
  family: Family;
  deliveryPackageId?: string;
  navigate: (url: string) => void;
}) {
  return <FullExport scope={family.useScope()} {...props} />;
}

function open(family: Family, deliveryPackageId?: string) {
  const navigate = vi.fn<(url: string) => void>();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const harness = (
    <Harness family={family} deliveryPackageId={deliveryPackageId} navigate={navigate} />
  );
  const ui = (wrap: (node: ReactNode) => ReactNode = (node) => node) => (
    <QueryClientProvider client={client}>{wrap(harness)}</QueryClientProvider>
  );
  const view = render(ui());
  return { ...view, ui, client, navigate };
}

const partItem = (label: string) => screen.getByText(label).closest("li") as HTMLElement;
/** Dois cliques antes de o React redesenhar: só a trava síncrona segura o segundo. */
const doubleClick = (button: HTMLElement) =>
  act(() => {
    button.click();
    button.click();
  });
const poll = () => act(() => vi.advanceTimersByTimeAsync(3_000));

describe.each(FAMILIES)("pacote integral: $family", (family) => {
  it("duplo clique gera um pedido, com UUID v4, e o id vai para a URL", async () => {
    open(family);
    const button = screen.getByRole("button", { name: REQUEST });
    doubleClick(button);

    await screen.findByText("Parte 1 de 2");
    expect(callsTo("create")).toHaveLength(1);
    expect(callsTo("create")[0]?.path).toBe(family.base);
    expect(keysSent()[0]).toMatch(UUID_V4);
    expect(window.location.search).toBe(`?pacote=${PACKAGE}`);
  });

  it("acompanha enquanto está na fila ou gerando e para quando fica pronto", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    answers.get = [ok(queued), ok(generating), ok(ready)];
    open(family);
    fireEvent.click(screen.getByRole("button", { name: REQUEST }));

    await screen.findByText("O pacote está na fila.");
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    await poll();
    await screen.findByText("O pacote está sendo gerado.");
    await poll();
    await screen.findByText("O pacote está pronto para baixar.");
    await poll();
    await poll();
    expect(callsTo("get")).toHaveLength(3);
  });

  it("para quando falha, com texto fixo, e deixa pedir outro com chave nova", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    answers.get = [ok(failed)];
    open(family);
    fireEvent.click(screen.getByRole("button", { name: REQUEST }));

    await screen.findByText(/Não foi possível gerar o pacote/);
    await poll();
    await poll();
    expect(callsTo("get")).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "Pedir outro pacote" }));
    await waitFor(() => expect(callsTo("create")).toHaveLength(2));
    expect(new Set(keysSent()).size).toBe(2);
  });

  it("para ao desmontar e em erro 4xx", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    window.history.replaceState(null, "", `/?pacote=${PACKAGE}`);
    answers.get = [ok(generating), refuse(403, SUBSCRIPTION_ERRORS.accountCanceled)];
    const first = open(family);
    await screen.findByText("O pacote está sendo gerado.");
    await poll();
    expect(await screen.findByRole("alert")).toHaveTextContent(/prazo .* terminou/i);
    // Sem acesso, nada do pacote continua na tela.
    expect(screen.queryByText(/Parte 1/)).not.toBeInTheDocument();
    await poll();
    await poll();
    expect(callsTo("get")).toHaveLength(2);
    first.unmount();

    calls = [];
    answers.get = [ok(generating)];
    const second = open(family);
    await screen.findByText("O pacote está sendo gerado.");
    second.unmount();
    await poll();
    await poll();
    expect(callsTo("get")).toHaveLength(1);
  });

  it.each([
    ["sem rede", "offline" as Answer, true],
    ["resposta cortada no meio", "truncated" as Answer, true],
    ["503", refuse(503, SUBSCRIPTION_ERRORS.serviceUnavailable), true],
    ["409 já enviado", refuse(409, SUBSCRIPTION_ERRORS.alreadySubmitted), true],
    ["429", refuse(429, SUBSCRIPTION_ERRORS.rateLimited), false],
    ["400", refuse(400, SUBSCRIPTION_ERRORS.invalidRequest), false],
  ])(
    "falha no pedido (%s): a chave se repete em rede, 5xx e já enviado, e só neles",
    async (_name, failure, sameKey) => {
      answers.create = [failure, ok(created, sameKey ? 200 : 202)];
      open(family);
      fireEvent.click(screen.getByRole("button", { name: REQUEST }));
      await screen.findByRole("alert");
      fireEvent.click(screen.getByRole("button", { name: REQUEST }));

      await screen.findByText("Parte 1 de 2");
      expect(new Set(keysSent()).size).toBe(sameKey ? 1 : 2);
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    },
  );

  it.each([
    [429, SUBSCRIPTION_ERRORS.rateLimited, /já há 3 pacotes em preparo/i],
    [503, SUBSCRIPTION_ERRORS.serviceUnavailable, /tente de novo/i],
    [403, SUBSCRIPTION_ERRORS.accountCanceled, /prazo .* terminou/i],
  ])("erro %s no pedido tem texto próprio do pacote", async (status, body, text) => {
    answers.create = [refuse(status, body)];
    open(family);
    fireEvent.click(screen.getByRole("button", { name: REQUEST }));
    expect(await screen.findByRole("alert")).toHaveTextContent(text);
  });

  it("recarregar com ?pacote= retoma sem pedir de novo", async () => {
    window.history.replaceState(null, "", `/?pacote=${PACKAGE}`);
    open(family);
    await screen.findByText("Parte 2 de 2");
    expect(callsTo("create")).toHaveLength(0);
    expect(callsTo("get").map((call) => call.path)).toEqual([`${family.base}/${PACKAGE}`]);
  });

  it("id que não é UUID sai da URL sem consulta, e o resto da URL fica", async () => {
    window.history.replaceState(null, "", "/?outro=1&pacote=../x");
    open(family);
    await waitFor(() => expect(window.location.search).toBe("?outro=1"));
    expect(screen.getByRole("button", { name: REQUEST })).toBeEnabled();
    expect(calls).toHaveLength(0);
  });

  it("mostra as partes na ordem do servidor, com linhas e validade, e botão só na disponível", async () => {
    window.history.replaceState(null, "", `/?pacote=${PACKAGE}`);
    answers.get = [ok(withExpiredPart)];
    open(family);
    await screen.findByText("Parte 1 de 2");
    const [first, second] = screen.getAllByRole("listitem") as [HTMLElement, HTMLElement];
    expect(first).toHaveTextContent("Parte 1 de 2");
    expect(first).toHaveTextContent("100.000 linhas");
    expect(first).toHaveTextContent("Indisponível");
    expect(within(first).queryByRole("button")).not.toBeInTheDocument();
    expect(second).toHaveTextContent("420 linhas");
    expect(second).toHaveTextContent("Disponível até 30/12/2026 09:00");
    expect(within(second).getByRole("button", { name: "Baixar parte 2" })).toBeEnabled();
  });

  it("duplo clique emite um link; o botão da parte fica travado e a outra parte é independente", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    window.history.replaceState(null, "", `/?pacote=${PACKAGE}`);
    let release!: (answer: Answer) => void;
    answers.link = [new Promise<Answer>((resolve) => (release = resolve)), ok(family.link)];
    const { navigate } = open(family);
    const first = await screen.findByRole("button", { name: "Baixar parte 1" });
    doubleClick(first);
    expect(first).toBeDisabled();
    const second = screen.getByRole("button", { name: "Baixar parte 2" });
    expect(second).toBeEnabled();
    fireEvent.click(second);
    await waitFor(() => expect(navigate).toHaveBeenCalledTimes(1));

    release(ok(family.link));
    await waitFor(() => expect(navigate).toHaveBeenCalledTimes(2));
    expect(navigate).toHaveBeenLastCalledWith(family.link.url);
    expect(callsTo("link").map((call) => call.path)).toEqual([
      `${family.base}/${PACKAGE}/parts/${IDS.exportPart1Id}/link`,
      `${family.base}/${PACKAGE}/parts/${IDS.exportPart2Id}/link`,
    ]);
    // Outro link derrubaria o download que está começando: a parte só libera depois de um tempo.
    expect(first).toBeDisabled();
    fireEvent.click(first);
    expect(callsTo("link")).toHaveLength(2);
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(first).toBeEnabled();
  });

  it("a URL do link não fica no DOM, no armazenamento, no histórico, no cache nem no console", async () => {
    const logs = (["log", "info", "warn", "error", "debug"] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(() => {}),
    );
    window.history.replaceState(null, "", `/?pacote=${PACKAGE}`);
    answers.link = [ok(family.link)];
    const { navigate, client, container } = open(family);
    fireEvent.click(await screen.findByRole("button", { name: "Baixar parte 1" }));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith(family.link.url));

    const token = new URL(family.link.url, "http://x").searchParams.get("t") as string;
    const places = [
      container.ownerDocument.documentElement.outerHTML,
      JSON.stringify({ ...localStorage }),
      JSON.stringify({ ...sessionStorage }),
      window.location.href + JSON.stringify(window.history.state),
      JSON.stringify(
        client
          .getQueryCache()
          .getAll()
          .map((query) => query.state),
      ),
      JSON.stringify(
        client
          .getMutationCache()
          .getAll()
          .map((mutation) => mutation.state),
      ),
      JSON.stringify(logs.map((log) => log.mock.calls)),
    ];
    for (const place of places) expect(place).not.toContain(token);
  });

  it("410 na emissão relê o pacote, avisa e deixa pedir de novo", async () => {
    window.history.replaceState(null, "", `/?pacote=${PACKAGE}`);
    answers.get = [ok(ready), ok(withExpiredPart)];
    answers.link = [refuse(410, SUBSCRIPTION_ERRORS.linkExpired)];
    const { navigate } = open(family);
    fireEvent.click(await screen.findByRole("button", { name: "Baixar parte 1" }));

    await waitFor(() => expect(callsTo("get")).toHaveLength(2));
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Baixar parte 1" })).not.toBeInTheDocument(),
    );
    expect(within(partItem("Parte 1 de 2")).getByRole("alert")).toHaveTextContent(/não está mais/i);
    expect(screen.getByRole("button", { name: "Pedir outro pacote" })).toBeEnabled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it("entrega automática: mostra as partes, sem pedir pacote, e ignora o ?pacote= da URL", async () => {
    window.history.replaceState(null, "", `/?pacote=${IDS.commandCancelId}`);
    open(family, PACKAGE);
    await screen.findByText("Parte 1 de 2");
    expect(screen.queryByRole("button", { name: /pedir/i })).not.toBeInTheDocument();
    expect(calls.map((call) => call.path)).toEqual([`${family.base}/${PACKAGE}`]);
  });

  it("resposta fora do contrato vira erro, nunca dado", async () => {
    window.history.replaceState(null, "", `/?pacote=${PACKAGE}`);
    answers.get = [ok({ ...ready, fileKey: "segredo" } as FullExportPackage)];
    open(family);
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.queryByText(/Parte 1/)).not.toBeInTheDocument();
  });

  it.each([
    { name: "sem resposta ainda", late: "response" },
    { name: "com o corpo chegando", late: "body" },
  ] as const)(
    "desmontar com o pedido no ar ($name) não grava o pacote na URL",
    async ({ late }) => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      vi.mocked(fetch).mockImplementation(async (_input, init) => {
        calls.push({ method: "POST", path: family.base, headers: new Headers(), body: undefined });
        if (late === "response") await gate;
        if (init?.signal?.aborted) throw new DOMException("abortado", "AbortError");
        const json = () => gate.then(() => created);
        return { ok: true, status: 202, json } as unknown as Response;
      });
      const { unmount } = open(family);
      fireEvent.click(screen.getByRole("button", { name: REQUEST }));
      await waitFor(() => expect(callsTo("create")).toHaveLength(1));
      unmount();
      release();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(window.location.search).toBe("");
    },
  );

  it("continua funcionando depois de o Next esconder e mostrar a página (Activity)", async () => {
    const { rerender, ui } = open(family);
    rerender(ui((node) => <Activity mode="visible">{node}</Activity>));
    rerender(ui((node) => <Activity mode="hidden">{node}</Activity>));
    rerender(ui((node) => <Activity mode="visible">{node}</Activity>));
    fireEvent.click(await screen.findByRole("button", { name: REQUEST }));
    await screen.findByText("Parte 1 de 2");
  });

  it("só a sessão completa leva X-Context", async () => {
    window.history.replaceState(null, "", `/?pacote=${PACKAGE}`);
    open(family);
    await screen.findByText("Parte 1 de 2");
    expect(calls.every((call) => call.headers.has("x-context"))).toBe(
      family.family === "sessão completa",
    );
  });
});

describe("pacote que não é da pessoa", () => {
  it("sessão completa: 404 limpa a URL, volta ao pedido e não consulta em laço", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    window.history.replaceState(null, "", `/?pacote=${PACKAGE}`);
    answers.get = [refuse(404, SUBSCRIPTION_ERRORS.notFound)];
    open(FAMILIES[0]);
    expect(await screen.findByRole("button", { name: REQUEST })).toBeEnabled();
    expect(screen.getByRole("alert")).toHaveTextContent(/pacote não está mais disponível/i);
    expect(window.location.search).toBe("");
    await poll();
    await poll();
    expect(callsTo("get")).toHaveLength(1);
  });

  it("vínculo sem unidade: 404 em qualquer operação avisa quem escolheu o vínculo", async () => {
    onNotFound.mockClear();
    answers.create = [refuse(404, SUBSCRIPTION_ERRORS.notFound)];
    open(FAMILIES[1]);
    fireEvent.click(screen.getByRole("button", { name: REQUEST }));
    await waitFor(() => expect(onNotFound).toHaveBeenCalledTimes(1));
  });
});
