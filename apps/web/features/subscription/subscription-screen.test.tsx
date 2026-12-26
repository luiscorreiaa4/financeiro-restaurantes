import type {
  FullSubscriptionView,
  InvoicePage,
  LimitedSubscriptionView,
  QuoteResponse,
  SubscriptionCommand,
  SubscriptionResult,
  SubscriptionView,
} from "@app/core/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, createApiClient } from "@/lib/api/client";
import type { FullMe } from "@/lib/api/me-contract";
import { meFixture } from "@/lib/api/me-fixture";
import { tenantKey } from "@/lib/query/keys";
import {
  mapSubscriptionError,
  type SubscriptionApi,
  shouldPreserveClientRequestId,
  subscriptionApi,
} from "./subscription-api";
import { SubscriptionScreen } from "./subscription-screen";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const IDS = {
  tenantA: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a01",
  unitA: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a02",
  tenantB: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4b01",
  unitB: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4b02",
  ownerId: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a10",
  quote1: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a21",
  quote2: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a22",
  command1: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a31",
  command2: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a32",
  invoicePending: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a42",
  invoiceOverdue: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a43",
  invoicePaid: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a41",
  cancellationId: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a51",
  packageId: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a61",
} as const;

const CATALOG: FullSubscriptionView["catalog"] = [
  {
    plan: "essential",
    maxUnits: 3,
    maxUsers: 10,
    queriesPerMonth: 300,
    prices: {
      monthly: { firstUnitCents: 10_000, additionalUnitCents: 8_000 },
      annual: { firstUnitCents: 100_000, additionalUnitCents: 75_000 },
    },
  },
  {
    plan: "professional",
    maxUnits: 10,
    maxUsers: 40,
    queriesPerMonth: 1000,
    prices: {
      monthly: { firstUnitCents: 19_900, additionalUnitCents: 14_900 },
      annual: { firstUnitCents: 199_000, additionalUnitCents: 149_000 },
    },
  },
];

function ownerMe(
  tenantId: string,
  unitId: string,
  accountStatus: FullMe["context"]["accountStatus"] = "active",
): FullMe {
  return meFixture({
    context: {
      tenantId,
      unitId,
      role: "owner",
      permissions: [],
      allUnits: true,
      unitIds: [unitId],
      accountStatus,
      allowedActions: [
        "entry:view",
        "entry:create",
        "report:view",
        "export:data",
        "subscription:manage",
        "panel:access",
      ],
    },
  });
}

function makeFullView(overrides: Partial<FullSubscriptionView> = {}): FullSubscriptionView {
  return {
    mode: "full",
    version: 4,
    catalogVersion: "sim-v1",
    accountStatus: "active",
    restrictionReason: null,
    plan: "essential",
    billingCycle: "monthly",
    contractedUnits: 3,
    trialEndsAt: null,
    paymentStatus: "up_to_date",
    nextBillingOn: "2027-01-23",
    paymentMethodLabel: "pix",
    usage: { activeUnits: 3, countedUsers: 6, queriesThisMonth: 95 },
    limits: { maxUnits: 3, maxUsers: 10, queriesPerMonth: 300 },
    catalog: CATALOG,
    scheduledChange: null,
    cancellation: null,
    dataAvailableUntil: null,
    deliveryUntil: null,
    actions: {
      canQuote: true,
      canChangePlan: true,
      canCancel: true,
      canReverse: false,
      canRegularize: false,
      canViewInvoices: true,
      canExportFull: true,
    },
    ...overrides,
  };
}

function makeLimitedView(
  overrides: Partial<LimitedSubscriptionView> = {},
): LimitedSubscriptionView {
  return {
    mode: "limited",
    accountStatus: "canceled",
    version: 8,
    cancellationId: IDS.cancellationId,
    deliveryUntil: "2027-04-02T12:00:00Z",
    deliveryPackageId: IDS.packageId,
    actions: {
      canAccessDelivery: true,
      canReverse: true,
    },
    ...overrides,
  };
}

const SAMPLE_INVOICES: InvoicePage = {
  items: [
    {
      id: IDS.invoicePending,
      issuedOn: "2026-12-15",
      dueOn: "2026-12-22",
      amountCents: 26_000,
      paymentStatus: "pending",
      plan: "essential",
      billingCycle: "monthly",
    },
    {
      id: IDS.invoiceOverdue,
      issuedOn: "2026-11-15",
      dueOn: "2026-11-22",
      amountCents: 26_000,
      paymentStatus: "overdue",
      plan: "essential",
      billingCycle: "monthly",
    },
    {
      id: IDS.invoicePaid,
      issuedOn: "2026-10-15",
      dueOn: "2026-10-22",
      amountCents: 26_000,
      paymentStatus: "up_to_date",
      plan: "essential",
      billingCycle: "monthly",
    },
  ],
  nextCursor: null,
};

function makeQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: 0 },
      mutations: { retry: false },
    },
  });
}

function renderWithQuery(ui: ReactElement, client = makeQueryClient()) {
  const result = render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
  return { ...result, queryClient: client };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createMockApi(
  view: SubscriptionView,
  invoices: InvoicePage = { items: [], nextCursor: null },
) {
  const getView = vi.fn<SubscriptionApi["getView"]>().mockResolvedValue(view);
  const listInvoices = vi.fn<SubscriptionApi["listInvoices"]>().mockResolvedValue(invoices);
  const quote = vi.fn<SubscriptionApi["quote"]>();
  const sendCommand = vi.fn<SubscriptionApi["sendCommand"]>();
  const api: SubscriptionApi = { getView, listInvoices, quote, sendCommand };
  return { api, getView, listInvoices, quote, sendCommand };
}

describe("subscriptionApi e mapeamento de erros C1", () => {
  it("valida respostas com schemas estritos C1 e recusa campos extras ou inválidos", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ ...makeFullView(), extraField: "vazou" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const client = createApiClient({ baseUrl: "", fetch: fetchMock });
    const api = subscriptionApi(client);

    await expect(api.getView()).rejects.toBeInstanceOf(ApiError);
  });

  it("mapeia erros da API para textos fixos em pt-BR sem expor mensagem bruta nem nomes", () => {
    const cases: Array<{
      error: ApiError;
      expectedCode: string;
      preserveKey: boolean;
      mustNotContain?: string;
    }> = [
      {
        error: new ApiError("raw stack trace secret", 0),
        expectedCode: "network",
        preserveKey: true,
        mustNotContain: "raw stack",
      },
      {
        error: new ApiError("unauthorized raw", 401),
        expectedCode: "unauthorized",
        preserveKey: false,
        mustNotContain: "unauthorized raw",
      },
      {
        error: new ApiError("forbidden raw", 403, { code: "forbidden" }),
        expectedCode: "forbidden",
        preserveKey: false,
        mustNotContain: "forbidden raw",
      },
      {
        error: new ApiError("not found raw", 404, { code: "not_found" }),
        expectedCode: "not_found",
        preserveKey: false,
        mustNotContain: "not found raw",
      },
      {
        error: new ApiError("ctx raw", 409, { code: "context_changed" }),
        expectedCode: "context_changed",
        preserveKey: false,
      },
      {
        error: new ApiError("stale raw", 409, { code: "subscription_stale" }),
        expectedCode: "subscription_stale",
        preserveKey: false,
      },
      {
        error: new ApiError("expired raw", 409, { code: "quote_expired" }),
        expectedCode: "quote_expired",
        preserveKey: false,
      },
      {
        error: new ApiError("submitted raw", 409, { code: "already_submitted" }),
        expectedCode: "already_submitted",
        preserveKey: true,
      },
      {
        error: new ApiError("rate raw", 429, { code: "rate_limited" }),
        expectedCode: "rate_limited",
        preserveKey: false,
      },
      {
        error: new ApiError("unavailable raw", 503, { code: "service_unavailable" }),
        expectedCode: "service_unavailable",
        preserveKey: true,
      },
    ];

    for (const c of cases) {
      const mapped = mapSubscriptionError(c.error);
      expect(mapped.code).toBe(c.expectedCode);
      expect(mapped.message.length).toBeGreaterThan(10);
      if (c.mustNotContain) {
        expect(mapped.message).not.toContain(c.mustNotContain);
      }
      expect(shouldPreserveClientRequestId(c.error)).toBe(c.preserveKey);
    }

    const limits = mapSubscriptionError(
      new ApiError("Unidade Centro e João excedem", 422, {
        code: "plan_limits_exceeded",
        excessUnits: 2,
        excessUsers: 3,
      }),
    );
    expect(limits.code).toBe("plan_limits_exceeded");
    expect(limits.excessUnits).toBe(2);
    expect(limits.excessUsers).toBe(3);
    expect(limits.message).toContain("2");
    expect(limits.message).toContain("3");
    expect(limits.message).not.toContain("Unidade Centro");
    expect(limits.message).not.toContain("João");
  });
});

describe("SubscriptionScreen — fluxos de negócio, zero cálculo e concorrência", () => {
  it("exibe read_only por atraso com regularização e envia comando regularize com invoiceId", async () => {
    const view = makeFullView({
      version: 6,
      accountStatus: "read_only",
      restrictionReason: "overdue",
      paymentStatus: "overdue",
      actions: {
        canQuote: false,
        canChangePlan: false,
        canCancel: true,
        canReverse: false,
        canRegularize: true,
        canViewInvoices: true,
        canExportFull: true,
      },
    });
    const mock = createMockApi(view, SAMPLE_INVOICES);
    const result: SubscriptionResult = {
      commandId: IDS.command1,
      status: "pending",
      subscription: {
        ...view,
        version: 7,
        actions: { ...view.actions, canRegularize: false },
      },
      nextAction: `sim-${IDS.command1}`,
    };
    mock.sendCommand.mockResolvedValue(result);

    const onRefreshShell = vi.fn();
    renderWithQuery(
      <SubscriptionScreen
        me={ownerMe(IDS.tenantA, IDS.unitA, "read_only")}
        api={mock.api}
        onRefreshShell={onRefreshShell}
      />,
    );

    await screen.findByText(/pagamento em atraso/i);
    const regularizeBtn = await screen.findByRole("button", { name: "Regularizar cobrança" });
    fireEvent.click(regularizeBtn);

    await waitFor(() => expect(mock.sendCommand).toHaveBeenCalledTimes(1));
    const sent = mock.sendCommand.mock.calls[0]?.[0];
    expect(sent?.action).toBe("regularize");
    if (sent?.action === "regularize") {
      expect(sent.expectedVersion).toBe(6);
      expect(sent.invoiceId).toBe(IDS.invoiceOverdue);
      expect(sent.clientRequestId).toMatch(UUID_V4_RE);
    }
    expect(onRefreshShell).toHaveBeenCalledTimes(1);
  });

  it("mantém escrita em conta active com paymentStatus pending e permite regularizar", async () => {
    const view = makeFullView({
      version: 5,
      accountStatus: "active",
      restrictionReason: null,
      paymentStatus: "pending",
      actions: {
        canQuote: true,
        canChangePlan: false,
        canCancel: true,
        canReverse: false,
        canRegularize: true,
        canViewInvoices: true,
        canExportFull: true,
      },
    });
    const mock = createMockApi(view, SAMPLE_INVOICES);

    renderWithQuery(
      <SubscriptionScreen me={ownerMe(IDS.tenantA, IDS.unitA, "active")} api={mock.api} />,
    );

    const note = await screen.findByRole("note");
    expect(note).toHaveTextContent(/pagamento pendente/i);
    expect(note).toHaveTextContent(/liberada para lançamentos/i);
    expect(screen.queryByText(/modo somente leitura/i)).not.toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "Regularizar cobrança" })).toBeEnabled();
  });

  it("permite cancelar com motivo RF37.R5 + texto opcional + AlertDialog e depois reverter", async () => {
    const activeView = makeFullView({ version: 4 });
    const canceledView = makeFullView({
      version: 5,
      accountStatus: "canceled",
      paymentStatus: null,
      nextBillingOn: null,
      dataAvailableUntil: "2027-03-23",
      cancellation: {
        id: IDS.cancellationId,
        requestedBy: { id: IDS.ownerId, name: "Ana Orion" },
        requestedAt: "2026-12-23T15:00:00Z",
        reason: "price",
        reasonText: "Pausa sazonal",
      },
      actions: {
        canQuote: false,
        canChangePlan: false,
        canCancel: false,
        canReverse: true,
        canRegularize: false,
        canViewInvoices: true,
        canExportFull: true,
      },
    });
    const reversedView = makeFullView({ version: 6 });

    const mock = createMockApi(activeView);
    mock.sendCommand
      .mockResolvedValueOnce({
        commandId: IDS.command1,
        status: "applied",
        subscription: canceledView,
        nextAction: null,
      })
      .mockResolvedValueOnce({
        commandId: IDS.command2,
        status: "applied",
        subscription: reversedView,
        nextAction: null,
      });

    // Após invalidação, getView passa a devolver o estado atualizado.
    mock.getView
      .mockResolvedValueOnce(activeView)
      .mockResolvedValueOnce(canceledView)
      .mockResolvedValueOnce(reversedView);

    renderWithQuery(<SubscriptionScreen me={ownerMe(IDS.tenantA, IDS.unitA)} api={mock.api} />);

    fireEvent.click(await screen.findByRole("button", { name: "Cancelar assinatura" }));

    const dialog = await screen.findByRole("alertdialog");
    const reasonSelect = within(dialog).getByLabelText(/motivo do cancelamento/i);
    fireEvent.change(reasonSelect, { target: { value: "price" } });
    const textarea = within(dialog).getByLabelText(/detalhes/i);
    fireEvent.change(textarea, { target: { value: "Pausa sazonal" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirmar cancelamento" }));

    await waitFor(() => expect(mock.sendCommand).toHaveBeenCalledTimes(1));
    const cancelCmd = mock.sendCommand.mock.calls[0]?.[0];
    expect(cancelCmd).toMatchObject({
      action: "cancel",
      expectedVersion: 4,
      reason: "price",
      reasonText: "Pausa sazonal",
    });
    expect(cancelCmd?.clientRequestId).toMatch(UUID_V4_RE);

    // Agora a tela mostra estado cancelado e botão Reverter cancelamento.
    const reverseBtn = await screen.findByRole("button", { name: "Reverter cancelamento" });
    fireEvent.click(reverseBtn);
    const reverseDialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(reverseDialog).getByRole("button", { name: "Confirmar reversão" }));

    await waitFor(() => expect(mock.sendCommand).toHaveBeenCalledTimes(2));
    const reverseCmd = mock.sendCommand.mock.calls[1]?.[0];
    expect(reverseCmd).toMatchObject({
      action: "reverse",
      expectedVersion: 5,
      cancellationId: IDS.cancellationId,
    });
    expect(reverseCmd?.clientRequestId).toMatch(UUID_V4_RE);
    expect(reverseCmd?.clientRequestId).not.toBe(cancelCmd?.clientRequestId);
  });

  it("exibe exatamente totalCents, discountCents e effectiveOn do servidor mesmo diferindo da soma aparente", async () => {
    const view = makeFullView({ version: 4, contractedUnits: 3 });
    const mock = createMockApi(view);
    // Soma aparente de 10.000 + 2 * 8.000 seria R$ 260,00. O servidor devolve R$ 317,42 e desconto R$ 12,34.
    const serverQuote: QuoteResponse = {
      quoteId: IDS.quote1,
      expiresAt: "2026-12-24T23:30:00Z",
      version: 4,
      catalogVersion: "sim-v1",
      totalCents: 31_742,
      discountCents: 1_234,
      effectiveOn: "2027-02-01",
      direction: "upgrade",
      excessUnits: 0,
      excessUsers: 0,
    };
    mock.quote.mockResolvedValue(serverQuote);

    renderWithQuery(<SubscriptionScreen me={ownerMe(IDS.tenantA, IDS.unitA)} api={mock.api} />);

    const quoteBtn = await screen.findByRole("button", { name: /cotar plano profissional/i });
    fireEvent.click(quoteBtn);

    await waitFor(() => expect(mock.quote).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(/317,42/)).toBeInTheDocument();
    expect(screen.getByText(/12,34/)).toBeInTheDocument();
    expect(screen.getByText(/01\/02\/2027/)).toBeInTheDocument();
    expect(screen.queryByText(/260,00/)).not.toBeInTheDocument();
  });

  it("exibe excessUnits e excessUsers exatos de 422 plan_limits_exceeded sem cálculo local", async () => {
    const view = makeFullView({
      version: 4,
      usage: { activeUnits: 3, countedUsers: 6, queriesThisMonth: 95 },
    });
    const mock = createMockApi(view);
    mock.quote.mockResolvedValue({
      quoteId: IDS.quote1,
      expiresAt: "2026-12-24T23:30:00Z",
      version: 4,
      catalogVersion: "sim-v1",
      totalCents: 10_000,
      discountCents: 0,
      effectiveOn: "2027-01-23",
      direction: "downgrade",
      excessUnits: 0,
      excessUsers: 0,
    });
    mock.sendCommand.mockRejectedValue(
      new ApiError("Filial Centro e Maria excedem o plano", 422, {
        code: "plan_limits_exceeded",
        excessUnits: 5,
        excessUsers: 7,
      }),
    );

    renderWithQuery(<SubscriptionScreen me={ownerMe(IDS.tenantA, IDS.unitA)} api={mock.api} />);

    fireEvent.click(await screen.findByRole("button", { name: /cotar plano essencial/i }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirmar redução" }));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirmar alteração" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("5 unidades");
    expect(alert).toHaveTextContent("7 usuários");
    expect(alert).not.toHaveTextContent("Filial Centro");
    expect(alert).not.toHaveTextContent("Maria");
    // Defeito #3: após fechar programaticamente o diálogo de redução em erro, foco vai para o contêiner de alerta.
    await waitFor(() => {
      expect(document.activeElement).not.toBe(document.body);
      expect(document.activeElement?.contains(alert)).toBe(true);
    });
  });

  it("impede duplo clique síncrono com trava useRef disparando chamada única", async () => {
    const view = makeFullView({
      version: 6,
      accountStatus: "read_only",
      restrictionReason: "overdue",
      paymentStatus: "overdue",
      actions: {
        canQuote: false,
        canChangePlan: false,
        canCancel: true,
        canReverse: false,
        canRegularize: true,
        canViewInvoices: true,
        canExportFull: true,
      },
    });
    const mock = createMockApi(view, SAMPLE_INVOICES);
    const pending = deferred<SubscriptionResult>();
    mock.sendCommand.mockReturnValue(pending.promise);

    renderWithQuery(
      <SubscriptionScreen me={ownerMe(IDS.tenantA, IDS.unitA, "read_only")} api={mock.api} />,
    );

    const button = await screen.findByRole("button", { name: "Regularizar cobrança" });
    // Dois cliques síncronos no mesmo tick antes de o React desabilitar o botão.
    fireEvent.click(button);
    fireEvent.click(button);

    expect(mock.sendCommand).toHaveBeenCalledTimes(1);

    pending.resolve({
      commandId: IDS.command1,
      status: "pending",
      subscription: { ...view, version: 7, actions: { ...view.actions, canRegularize: false } },
      nextAction: null,
    });
    await waitFor(() => expect(mock.sendCommand).toHaveBeenCalledTimes(1));
  });

  it("reutiliza a mesma chave UUID v4 em erro de rede (0), 503 e 409 already_submitted, e gera nova chave para outra seleção", async () => {
    const view = makeFullView({ version: 4 });
    const mock = createMockApi(view);
    mock.quote
      .mockResolvedValueOnce({
        quoteId: IDS.quote1,
        expiresAt: "2026-12-24T23:30:00Z",
        version: 4,
        catalogVersion: "sim-v1",
        totalCents: 49_700,
        discountCents: 0,
        effectiveOn: "2026-12-24",
        direction: "upgrade",
        excessUnits: 0,
        excessUsers: 0,
      })
      .mockResolvedValueOnce({
        quoteId: IDS.quote2,
        expiresAt: "2026-12-24T23:30:00Z",
        version: 4,
        catalogVersion: "sim-v1",
        totalCents: 26_000,
        discountCents: 0,
        effectiveOn: "2026-12-24",
        direction: "equivalent",
        excessUnits: 0,
        excessUsers: 0,
      });

    mock.sendCommand
      .mockRejectedValueOnce(new ApiError("offline", 0))
      .mockRejectedValueOnce(new ApiError("indisponível", 503, { code: "service_unavailable" }))
      .mockRejectedValueOnce(new ApiError("já enviada", 409, { code: "already_submitted" }))
      .mockResolvedValueOnce({
        commandId: IDS.command1,
        status: "applied",
        subscription: { ...view, version: 5, plan: "professional" },
        nextAction: null,
      })
      .mockResolvedValueOnce({
        commandId: IDS.command2,
        status: "applied",
        subscription: { ...view, version: 6, plan: "essential" },
        nextAction: null,
      });

    mock.getView
      .mockResolvedValueOnce(view)
      .mockResolvedValue({ ...view, version: 5, plan: "professional" });

    renderWithQuery(<SubscriptionScreen me={ownerMe(IDS.tenantA, IDS.unitA)} api={mock.api} />);

    fireEvent.click(await screen.findByRole("button", { name: /cotar plano profissional/i }));
    const confirmBtn = await screen.findByRole("button", { name: "Confirmar alteração" });

    // Tentativa 1: rede (0)
    fireEvent.click(confirmBtn);
    await screen.findByRole("alert");
    // Tentativa 2: 503
    fireEvent.click(confirmBtn);
    await waitFor(() => expect(mock.sendCommand).toHaveBeenCalledTimes(2));
    // Tentativa 3: 409 already_submitted
    fireEvent.click(confirmBtn);
    await waitFor(() => expect(mock.sendCommand).toHaveBeenCalledTimes(3));
    // Tentativa 4: sucesso
    fireEvent.click(confirmBtn);
    await waitFor(() => expect(mock.sendCommand).toHaveBeenCalledTimes(4));

    const [k1, k2, k3, k4] = mock.sendCommand.mock.calls.map(
      (call) => (call[0] as SubscriptionCommand).clientRequestId,
    );
    expect(k1).toMatch(UUID_V4_RE);
    expect(k2).toBe(k1);
    expect(k3).toBe(k1);
    expect(k4).toBe(k1);

    // Nova seleção/cotação gera nova chave UUID v4.
    fireEvent.click(await screen.findByRole("button", { name: /cotar plano essencial/i }));
    const confirmBtn2 = await screen.findByRole("button", { name: "Confirmar alteração" });
    fireEvent.click(confirmBtn2);
    await waitFor(() => expect(mock.sendCommand).toHaveBeenCalledTimes(5));
    const k5 = mock.sendCommand.mock.calls[4]?.[0]?.clientRequestId;
    expect(k5).toMatch(UUID_V4_RE);
    expect(k5).not.toBe(k1);
  });

  it("trata 409 subscription_stale, 409 quote_expired e preserva entrada local no 409 context_changed", async () => {
    const view = makeFullView({ version: 4 });
    const mock = createMockApi(view);
    mock.quote.mockResolvedValue({
      quoteId: IDS.quote1,
      expiresAt: "2026-12-24T23:30:00Z",
      version: 4,
      catalogVersion: "sim-v1",
      totalCents: 49_700,
      discountCents: 0,
      effectiveOn: "2026-12-24",
      direction: "upgrade",
      excessUnits: 0,
      excessUsers: 0,
    });
    mock.sendCommand
      .mockRejectedValueOnce(new ApiError("quote expired", 409, { code: "quote_expired" }))
      .mockRejectedValueOnce(new ApiError("stale", 409, { code: "subscription_stale" }))
      .mockRejectedValueOnce(new ApiError("ctx", 409, { code: "context_changed" }));

    renderWithQuery(<SubscriptionScreen me={ownerMe(IDS.tenantA, IDS.unitA)} api={mock.api} />);

    // 409 quote_expired
    fireEvent.click(await screen.findByRole("button", { name: /cotar plano profissional/i }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirmar alteração" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/cotação expirou/i);

    // 409 subscription_stale (em nova cotação)
    fireEvent.click(await screen.findByRole("button", { name: /cotar plano profissional/i }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirmar alteração" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/atualizados por outra ação/i);

    // 409 context_changed no cancelamento preserva o motivo e o texto digitados sem reenviar!
    fireEvent.click(await screen.findByRole("button", { name: "Cancelar assinatura" }));
    const dialog = await screen.findByRole("alertdialog");
    const reasonSelect = within(dialog).getByLabelText(
      /motivo do cancelamento/i,
    ) as HTMLSelectElement;
    fireEvent.change(reasonSelect, { target: { value: "unused" } });
    const textarea = within(dialog).getByLabelText(/detalhes/i) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "Texto preservado no formulário" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirmar cancelamento" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/trocada em outra aba/i);
    expect(reasonSelect.value).toBe("unused");
    expect(textarea.value).toBe("Texto preservado no formulário");
    expect(mock.sendCommand).toHaveBeenCalledTimes(3);
  });

  it("descarta resposta atrasada da empresa A após troca para empresa B sem vazar preço nem reenviar mutação", async () => {
    const viewA = makeFullView({ version: 4, plan: "essential", contractedUnits: 3 });
    const viewB = makeFullView({
      version: 9,
      plan: "professional",
      contractedUnits: 1,
      catalog: [
        {
          plan: "professional",
          maxUnits: 10,
          maxUsers: 40,
          queriesPerMonth: 1000,
          prices: {
            monthly: { firstUnitCents: 12_000, additionalUnitCents: 9_000 },
            annual: null,
          },
        },
      ],
    });

    const quoteFromA = deferred<QuoteResponse>();
    const apiA = createMockApi(viewA);
    apiA.quote.mockReturnValue(quoteFromA.promise);

    const apiB = createMockApi(viewB);

    const queryClient = makeQueryClient();
    const meA = ownerMe(IDS.tenantA, IDS.unitA);
    const meB = ownerMe(IDS.tenantB, IDS.unitB);

    const { rerender } = renderWithQuery(
      <SubscriptionScreen me={meA} api={apiA.api} />,
      queryClient,
    );

    // Inicia cotação na empresa A (fica em trânsito).
    fireEvent.click(await screen.findByRole("button", { name: /cotar plano profissional/i }));
    expect(apiA.quote).toHaveBeenCalledTimes(1);

    // Troca de empresa A -> B antes de a resposta de A chegar.
    rerender(
      <QueryClientProvider client={queryClient}>
        <SubscriptionScreen me={meB} api={apiB.api} />
      </QueryClientProvider>,
    );

    await screen.findByText(/120,00/);

    // Agora chega a resposta atrasada da empresa A com preço exclusivo R$ 999,99.
    quoteFromA.resolve({
      quoteId: IDS.quote1,
      expiresAt: "2026-12-24T23:30:00Z",
      version: 4,
      catalogVersion: "sim-v1",
      totalCents: 99_999,
      discountCents: 1_111,
      effectiveOn: "2027-05-05",
      direction: "upgrade",
      excessUnits: 0,
      excessUsers: 0,
    });

    await waitFor(() => expect(apiB.getView).toHaveBeenCalled());
    // Preço de A não pode aparecer em B e nenhuma mutação pode ser disparada em B.
    expect(screen.queryByText(/999,99/)).not.toBeInTheDocument();
    expect(apiB.sendCommand).not.toHaveBeenCalled();

    // Verifica que o cache usa tenantKey isolado por empresa/unidade.
    const keys = queryClient
      .getQueryCache()
      .getAll()
      .map((q) => q.queryKey);
    expect(keys).toContainEqual(
      tenantKey({ tenantId: IDS.tenantA, unitId: IDS.unitA }, "subscription", "view"),
    );
    expect(keys).toContainEqual(
      tenantKey({ tenantId: IDS.tenantB, unitId: IDS.unitB }, "subscription", "view"),
    );
  });

  it("invalida consultas do tenant e atualiza a casca após confirmação de mutação", async () => {
    const view = makeFullView({ version: 4 });
    const mock = createMockApi(view);
    mock.quote.mockResolvedValue({
      quoteId: IDS.quote1,
      expiresAt: "2026-12-24T23:30:00Z",
      version: 4,
      catalogVersion: "sim-v1",
      totalCents: 49_700,
      discountCents: 0,
      effectiveOn: "2026-12-24",
      direction: "upgrade",
      excessUnits: 0,
      excessUsers: 0,
    });
    mock.sendCommand.mockResolvedValue({
      commandId: IDS.command1,
      status: "applied",
      subscription: { ...view, version: 5, plan: "professional" },
      nextAction: null,
    });

    const queryClient = makeQueryClient();
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    const onRefreshShell = vi.fn();

    renderWithQuery(
      <SubscriptionScreen
        me={ownerMe(IDS.tenantA, IDS.unitA)}
        api={mock.api}
        onRefreshShell={onRefreshShell}
      />,
      queryClient,
    );

    fireEvent.click(await screen.findByRole("button", { name: /cotar plano profissional/i }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirmar alteração" }));

    await waitFor(() => expect(onRefreshShell).toHaveBeenCalledTimes(1));
    expect(invalidateSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        queryKey: tenantKey({ tenantId: IDS.tenantA, unitId: IDS.unitA }, "subscription"),
      }),
    );
  });

  it("em mode limited (pós-D90) não renderiza campos ou ações comerciais nem busca faturas", async () => {
    const limited = makeLimitedView();
    const mock = createMockApi(limited);
    mock.sendCommand.mockResolvedValue({
      commandId: IDS.command1,
      status: "applied",
      subscription: makeFullView({ version: 9 }),
      nextAction: null,
    });

    renderWithQuery(
      <SubscriptionScreen me={ownerMe(IDS.tenantA, IDS.unitA, "canceled")} api={mock.api} />,
    );

    await screen.findByRole("heading", { name: "Acesso limitado" });
    expect(screen.getByText(IDS.cancellationId)).toBeInTheDocument();
    expect(mock.listInvoices).not.toHaveBeenCalled();

    // Não renderiza nada comercial/plano/faturas.
    expect(screen.queryByText(/planos disponíveis/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/faturas/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /cotar/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /cancelar assinatura/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /regularizar/i })).not.toBeInTheDocument();

    // Permite reverter quando actions.canReverse === true.
    fireEvent.click(screen.getByRole("button", { name: "Reverter cancelamento" }));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirmar reversão" }));

    await waitFor(() => expect(mock.sendCommand).toHaveBeenCalledTimes(1));
    expect(mock.sendCommand.mock.calls[0]?.[0]).toMatchObject({
      action: "reverse",
      expectedVersion: 8,
      cancellationId: IDS.cancellationId,
    });
  });

  it("aborta requisição HTTP em trânsito (AbortController) e descarta mutação atrasada ao trocar empresa A para B", async () => {
    const signals: AbortSignal[] = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (init?.signal) signals.push(init.signal);
      if (url.includes("/api/subscription/invoices")) {
        return Promise.resolve(
          new Response(JSON.stringify({ items: [], nextCursor: null }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      }
      // Deixa a requisição da empresa A pendente para verificar abort na troca para B.
      const headers = new Headers(init?.headers);
      if (headers.get("x-context") === `${IDS.tenantA}.${IDS.unitA}`) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      }
      return Promise.resolve(
        new Response(JSON.stringify(makeFullView({ version: 12, plan: "professional" })), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    });

    const queryClient = makeQueryClient();
    const { rerender } = renderWithQuery(
      <SubscriptionScreen me={ownerMe(IDS.tenantA, IDS.unitA)} />,
      queryClient,
    );

    await waitFor(() => expect(signals.length).toBeGreaterThanOrEqual(1));
    const signalFromA = signals[0];
    expect(signalFromA?.aborted).toBe(false);

    // Troca de empresa A -> B aborta imediatamente a requisição pendente de A.
    rerender(
      <QueryClientProvider client={queryClient}>
        <SubscriptionScreen me={ownerMe(IDS.tenantB, IDS.unitB)} />
      </QueryClientProvider>,
    );

    await waitFor(() => expect(signalFromA?.aborted).toBe(true));
    expect((await screen.findAllByText("Profissional")).length).toBeGreaterThanOrEqual(1);
    expect(fetchSpy).toHaveBeenCalled();
  });

  it("descarta mutação atrasada de A após troca para B sem vazar feedback nem reutilizar chave", async () => {
    const viewA = makeFullView({
      version: 6,
      accountStatus: "read_only",
      restrictionReason: "overdue",
      paymentStatus: "overdue",
      actions: {
        canQuote: false,
        canChangePlan: false,
        canCancel: true,
        canReverse: false,
        canRegularize: true,
        canViewInvoices: true,
        canExportFull: true,
      },
    });
    const viewB = makeFullView({
      version: 9,
      accountStatus: "read_only",
      restrictionReason: "overdue",
      paymentStatus: "overdue",
      actions: {
        canQuote: false,
        canChangePlan: false,
        canCancel: true,
        canReverse: false,
        canRegularize: true,
        canViewInvoices: true,
        canExportFull: true,
      },
    });

    const pendingCommandA = deferred<SubscriptionResult>();
    const apiA = createMockApi(viewA, SAMPLE_INVOICES);
    apiA.sendCommand.mockReturnValue(pendingCommandA.promise);

    const apiB = createMockApi(viewB, SAMPLE_INVOICES);
    apiB.sendCommand.mockResolvedValue({
      commandId: IDS.command2,
      status: "applied",
      subscription: makeFullView({ version: 10 }),
      nextAction: null,
    });

    const queryClient = makeQueryClient();
    const onRefreshShell = vi.fn();

    const { rerender } = renderWithQuery(
      <SubscriptionScreen
        me={ownerMe(IDS.tenantA, IDS.unitA, "read_only")}
        api={apiA.api}
        onRefreshShell={onRefreshShell}
      />,
      queryClient,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Regularizar cobrança" }));
    expect(apiA.sendCommand).toHaveBeenCalledTimes(1);
    const keyA = apiA.sendCommand.mock.calls[0]?.[0]?.clientRequestId;

    // Troca para empresa B enquanto mutação de A ainda está em trânsito.
    rerender(
      <QueryClientProvider client={queryClient}>
        <SubscriptionScreen
          me={ownerMe(IDS.tenantB, IDS.unitB, "read_only")}
          api={apiB.api}
          onRefreshShell={onRefreshShell}
        />
      </QueryClientProvider>,
    );

    const btnB = await screen.findByRole("button", { name: "Regularizar cobrança" });

    // Resposta atrasada de A chega com nextAction exclusivo — não pode aparecer em B nem disparar onRefreshShell!
    pendingCommandA.resolve({
      commandId: IDS.command1,
      status: "pending",
      subscription: { ...viewA, version: 7 },
      nextAction: "sim-0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a99",
    });

    await waitFor(() => expect(apiB.getView).toHaveBeenCalled());
    expect(screen.queryByText(/0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a99/)).not.toBeInTheDocument();
    expect(onRefreshShell).not.toHaveBeenCalled();

    // Mutação em B usa uma chave UUID v4 completamente nova, distinta da chave de A.
    fireEvent.click(btnB);
    await waitFor(() => expect(apiB.sendCommand).toHaveBeenCalledTimes(1));
    const keyB = apiB.sendCommand.mock.calls[0]?.[0]?.clientRequestId;
    expect(keyB).toMatch(UUID_V4_RE);
    expect(keyB).not.toBe(keyA);
  });

  it("invalida e atualiza automaticamente a assinatura quando POST /quote retorna 409 subscription_stale", async () => {
    const viewV4 = makeFullView({ version: 4 });
    const viewV5 = makeFullView({ version: 5 });
    const mock = createMockApi(viewV4);
    mock.getView.mockResolvedValueOnce(viewV4).mockResolvedValue(viewV5);
    mock.quote
      .mockRejectedValueOnce(new ApiError("stale", 409, { code: "subscription_stale" }))
      .mockResolvedValueOnce({
        quoteId: IDS.quote1,
        expiresAt: "2026-12-24T23:30:00Z",
        version: 5,
        catalogVersion: "sim-v1",
        totalCents: 49_700,
        discountCents: 0,
        effectiveOn: "2026-12-24",
        direction: "upgrade",
        excessUnits: 0,
        excessUsers: 0,
      });

    renderWithQuery(<SubscriptionScreen me={ownerMe(IDS.tenantA, IDS.unitA)} api={mock.api} />);

    const quoteBtn = await screen.findByRole("button", { name: /cotar plano profissional/i });
    fireEvent.click(quoteBtn);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/atualizados por outra ação/i);
    expect(within(alert).getByRole("button", { name: "Atualizar dados" })).toBeInTheDocument();

    // A invalidação automática já rebuscou a versão 5; novo clique em cotar envia expectedVersion: 5.
    await waitFor(() => expect(mock.getView).toHaveBeenCalledTimes(2));
    fireEvent.click(await screen.findByRole("button", { name: /cotar plano profissional/i }));
    await waitFor(() => expect(mock.quote).toHaveBeenCalledTimes(2));
    expect(mock.quote.mock.calls[0]?.[0]?.expectedVersion).toBe(4);
    expect(mock.quote.mock.calls[1]?.[0]?.expectedVersion).toBe(5);
    expect(await screen.findByText(/497,00/)).toBeInTheDocument();
  });

  it("permite contratar plano em read_only por trial_expired e atualiza a casca", async () => {
    const expiredView = makeFullView({
      version: 2,
      accountStatus: "read_only",
      restrictionReason: "trial_expired",
      plan: "trial",
      billingCycle: null,
      contractedUnits: null,
      trialEndsAt: "2026-12-20T15:00:00Z",
      paymentStatus: null,
      nextBillingOn: null,
      paymentMethodLabel: null,
      actions: {
        canQuote: true,
        canChangePlan: true,
        canCancel: true,
        canReverse: false,
        canRegularize: false,
        canViewInvoices: true,
        canExportFull: true,
      },
    });
    const mock = createMockApi(expiredView);
    mock.quote.mockResolvedValue({
      quoteId: IDS.quote1,
      expiresAt: "2026-12-24T23:30:00Z",
      version: 2,
      catalogVersion: "sim-v1",
      totalCents: 26_000,
      discountCents: 4_000,
      effectiveOn: "2026-12-24",
      direction: "initial",
      excessUnits: 0,
      excessUsers: 0,
    });
    mock.sendCommand.mockResolvedValue({
      commandId: IDS.command1,
      status: "applied",
      subscription: makeFullView({ version: 3 }),
      nextAction: null,
    });
    const onRefreshShell = vi.fn();

    renderWithQuery(
      <SubscriptionScreen
        me={ownerMe(IDS.tenantA, IDS.unitA, "read_only")}
        api={mock.api}
        onRefreshShell={onRefreshShell}
      />,
    );

    expect(await screen.findByText(/período de teste encerrado/i)).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: /cotar plano essencial/i }));
    fireEvent.click(await screen.findByRole("button", { name: "Contratar plano" }));

    await waitFor(() => expect(mock.sendCommand).toHaveBeenCalledTimes(1));
    expect(mock.sendCommand.mock.calls[0]?.[0]).toMatchObject({
      action: "changePlan",
      expectedVersion: 2,
      quoteId: IDS.quote1,
    });
    expect(onRefreshShell).toHaveBeenCalledTimes(1);
  });

  it("remove cache de assinatura de outra unidade do mesmo tenant e invalida consultas de A sem afetar B", async () => {
    const unitA2 = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a09";
    const viewA = makeFullView({ version: 4 });
    const mock = createMockApi(viewA);
    mock.quote.mockResolvedValue({
      quoteId: IDS.quote1,
      expiresAt: "2026-12-24T23:30:00Z",
      version: 4,
      catalogVersion: "sim-v1",
      totalCents: 49_700,
      discountCents: 0,
      effectiveOn: "2026-12-24",
      direction: "upgrade",
      excessUnits: 0,
      excessUsers: 0,
    });
    mock.sendCommand.mockResolvedValue({
      commandId: IDS.command1,
      status: "applied",
      subscription: { ...viewA, version: 5, plan: "professional" },
      nextAction: null,
    });

    const queryClient = makeQueryClient();
    const otherUnitSubKey = tenantKey(
      { tenantId: IDS.tenantA, unitId: unitA2 },
      "subscription",
      "view",
    );
    const entriesKeyA = tenantKey({ tenantId: IDS.tenantA, unitId: IDS.unitA }, "entries");
    const entriesKeyB = tenantKey({ tenantId: IDS.tenantB, unitId: IDS.unitB }, "entries");

    queryClient.setQueryData(otherUnitSubKey, viewA);
    queryClient.setQueryData(entriesKeyA, { items: [] });
    queryClient.setQueryData(entriesKeyB, { items: [] });

    renderWithQuery(
      <SubscriptionScreen me={ownerMe(IDS.tenantA, IDS.unitA)} api={mock.api} />,
      queryClient,
    );

    fireEvent.click(await screen.findByRole("button", { name: /cotar plano profissional/i }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirmar alteração" }));

    await waitFor(() => expect(mock.sendCommand).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(queryClient.getQueryData(otherUnitSubKey)).toBeUndefined());
    expect(queryClient.getQueryState(entriesKeyA)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(entriesKeyB)?.isInvalidated).toBe(false);
  });

  it("em mode limited sem reversão e sem pacote não exibe botões nem dados comerciais", async () => {
    const limited = makeLimitedView({
      deliveryUntil: null,
      deliveryPackageId: null,
      actions: { canAccessDelivery: false, canReverse: false },
    });
    const mock = createMockApi(limited);

    renderWithQuery(
      <SubscriptionScreen me={ownerMe(IDS.tenantA, IDS.unitA, "canceled")} api={mock.api} />,
    );

    await screen.findByRole("heading", { name: "Acesso limitado" });
    expect(screen.getByText(IDS.cancellationId)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Reverter cancelamento" })).not.toBeInTheDocument();
    expect(screen.queryByText(/planos disponíveis/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/faturas/i)).not.toBeInTheDocument();
    expect(mock.listInvoices).not.toHaveBeenCalled();
  });

  it("D90 passa com a página aberta: a visão muda e a casca é relida junto", async () => {
    const mock = createMockApi(makeFullView());
    mock.getView.mockResolvedValueOnce(makeFullView()).mockResolvedValue(
      makeLimitedView({
        deliveryPackageId: null,
        actions: { canAccessDelivery: false, canReverse: true },
      }),
    );
    const onRefreshShell = vi.fn();
    const { queryClient } = renderWithQuery(
      <SubscriptionScreen
        me={ownerMe(IDS.tenantA, IDS.unitA, "canceled")}
        api={mock.api}
        onRefreshShell={onRefreshShell}
      />,
    );
    await screen.findByText("Resumo da assinatura");
    expect(onRefreshShell).not.toHaveBeenCalled();
    void queryClient.invalidateQueries();
    await screen.findByText("Conta em acesso limitado");
    expect(onRefreshShell).toHaveBeenCalledTimes(1);
  });

  it("confirmação que chega com a página aberta atualiza a casca uma vez, sem comando novo", async () => {
    const mock = createMockApi(makeFullView({ accountStatus: "read_only" }));
    const onRefreshShell = vi.fn();
    const { queryClient } = renderWithQuery(
      <SubscriptionScreen
        me={ownerMe(IDS.tenantA, IDS.unitA, "read_only")}
        api={mock.api}
        onRefreshShell={onRefreshShell}
      />,
    );
    await screen.findByText("Resumo da assinatura");
    // Mudança que não mexe na situação da conta não relê a casca.
    mock.getView.mockResolvedValue(makeFullView({ accountStatus: "read_only", version: 5 }));
    await queryClient.invalidateQueries();
    expect(onRefreshShell).not.toHaveBeenCalled();
    mock.getView.mockResolvedValue(makeFullView({ accountStatus: "active", version: 6 }));
    await queryClient.invalidateQueries();
    await waitFor(() => expect(onRefreshShell).toHaveBeenCalledTimes(1));
    await queryClient.invalidateQueries();
    expect(onRefreshShell).toHaveBeenCalledTimes(1);
  });

  it("com um diálogo aberto, voltar à aba não relê a assinatura; com ele fechado, relê", async () => {
    const { api, getView, listInvoices } = createMockApi(makeFullView());
    renderWithQuery(<SubscriptionScreen me={ownerMe(IDS.tenantA, IDS.unitA)} api={api} />);
    await screen.findByText("Nenhuma fatura registrada");
    const back = () =>
      act(async () => {
        window.dispatchEvent(new Event("visibilitychange"));
        await new Promise((resolve) => setTimeout(resolve, 30));
      });
    const reads = () => [getView.mock.calls.length, listInvoices.mock.calls.length];
    const initial = reads();

    fireEvent.click(screen.getByRole("button", { name: "Cancelar assinatura" }));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.change(within(dialog).getByLabelText("Detalhes (opcional)"), {
      target: { value: "Texto que não pode sumir" },
    });
    await back();
    expect(reads()).toEqual(initial);

    fireEvent.click(within(dialog).getByRole("button", { name: "Voltar" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    await back();
    await waitFor(() => expect(reads()).toEqual(initial.map((count) => count + 1)));
  });
});
