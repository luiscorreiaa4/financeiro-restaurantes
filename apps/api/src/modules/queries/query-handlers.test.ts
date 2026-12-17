import {
  type AiUsageRecord,
  type CatalogSnapshot,
  type EntryStore,
  err,
  type ItemPriceResult,
  monthStartInstant,
  NO_REPORT_ACCESS_TEXT,
  type OutboundPurpose,
  ok,
  type PeriodSums,
  type QueryBreakdownRow,
  type QueryInterpreter,
  type QueryMonthRow,
  quotaExceededText,
  RESTRICTED_LINE,
  type SenderMembership,
  UNIT_NOT_FOUND_TEXT,
  WHATSAPP_QUERIES_PER_MONTH,
  type WhatsappQuery,
  type WhatsappQueryStore,
} from "@app/core";
import { describe, expect, it } from "vitest";
import type { RouteContext } from "../inbound/route-inbound";
import { createQueryHandlers, PENDING_ENTRY_STILL_OPEN_HINT } from "./query-handlers";

const TENANT = "0190a1b2-0000-7000-8000-00000000000a";
const UNIT = "unit-1";
const USER = "0190a1b2-0000-7000-8000-0000000000a1";
const SECRET = "quanto vendi esse mes na unidade centro";

const sums = (entryCount: number): PeriodSums => ({
  grossRevenueCents: 100000,
  revenueWithOrdersCents: 0,
  ordersCount: 0,
  feesCents: 0,
  deductionExpensesCents: 0,
  operatingExpensesCents: 40000,
  cmvCents: 0,
  payrollCents: 0,
  fixedCostsCents: 0,
  investmentsCents: 0,
  entryCount,
});

function membership(overrides: Partial<SenderMembership> = {}): SenderMembership {
  return {
    membershipId: "m1",
    tenantId: TENANT,
    tenantName: "Restaurante A",
    userId: USER,
    userName: "Dono",
    role: "owner",
    status: "active",
    allUnits: true,
    unitIds: [],
    defaultUnitId: UNIT,
    permissions: [],
    panelAccess: true,
    tenantUnitIds: [UNIT],
    tenantUnits: [],
    preferredAt: null,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    deactivatedAt: null,
    ...overrides,
  };
}

function setup(
  options: {
    sender?: Partial<SenderMembership>;
    count?: number;
    /** Cota efetiva da empresa; sem ela vale a padrão. */
    quota?: number;
    hasReport?: boolean;
    interpreted?: ReturnType<QueryInterpreter["interpret"]>;
    query?: WhatsappQuery;
    extraUnit?: { id: string; name: string };
    catalog?: Partial<
      Pick<CatalogSnapshot, "categories" | "suppliers" | "paymentMethods" | "salesChannels">
    >;
    breakdownRows?: readonly QueryBreakdownRow[];
    itemTotal?: (period: { from: string; to: string }) => number;
    monthlyRows?: readonly QueryMonthRow[];
    priceResult?: ItemPriceResult;
  } = {},
) {
  const calls = {
    interpret: 0,
    periodSums: [] as { excludeSensitive: boolean }[],
    myEntries: [] as { scope: unknown; query: { createdBy?: string } }[],
    records: [] as unknown[],
    registers: [] as Record<string, unknown>[],
    usage: [] as unknown[],
    replies: [] as { text: string; purpose: OutboundPurpose }[],
    todayArgs: [] as (string | undefined)[],
    breakdown: [] as Parameters<WhatsappQueryStore["breakdown"]>[1][],
    itemTotal: [] as Parameters<WhatsappQueryStore["itemTotal"]>[1][],
    monthly: [] as Parameters<WhatsappQueryStore["monthly"]>[1][],
    itemPrices: [] as Parameters<WhatsappQueryStore["itemPrices"]>[1][],
    quotaFor: [] as string[],
  };
  const catalog = {
    categories: [],
    suppliers: [],
    paymentMethods: [],
    salesChannels: [],
    ...options.catalog,
    units: [
      {
        id: UNIT,
        name: "Centro",
        aliases: [],
        status: "active",
        defaultSalesChannelId: null,
        timezone: "America/Manaus",
      },
      ...(options.extraUnit
        ? [
            {
              ...options.extraUnit,
              aliases: [],
              status: "active",
              defaultSalesChannelId: null,
              timezone: "America/Sao_Paulo",
            },
          ]
        : []),
    ],
  } as unknown as CatalogSnapshot;
  const store = {
    loadCatalog: async () => catalog,
    hasOutbound: async () => options.hasReport ?? false,
    recordAiUsage: async (input: unknown) => {
      calls.usage.push(input);
    },
    register: async (input: Record<string, unknown>) => {
      calls.registers.push(input);
    },
  } as unknown as EntryStore;
  const queries: WhatsappQueryStore = {
    periodSums: async (_t, input) => {
      calls.periodSums.push({ excludeSensitive: input.excludeSensitive });
      return sums(3);
    },
    myEntries: async (_t, scope, query) => {
      calls.myEntries.push({ scope, query });
      return { rows: [], totals: { count: 0, revenueCents: 0, expenseCents: 0 } };
    },
    breakdown: async (_t, input) => {
      calls.breakdown.push(input);
      return options.breakdownRows ?? [];
    },
    itemTotal: async (_t, input) => {
      calls.itemTotal.push(input);
      return options.itemTotal?.(input.period) ?? 0;
    },
    monthly: async (_t, input) => {
      calls.monthly.push(input);
      return options.monthlyRows ?? [];
    },
    itemPrices: async (_t, input) => {
      calls.itemPrices.push(input);
      if (!options.priceResult) throw new Error("não usado");
      return options.priceResult;
    },
    countSince: async () => options.count ?? 0,
    record: async (input) => {
      calls.records.push(input);
    },
  };
  const interpreter: QueryInterpreter = {
    interpret: async (input) => {
      calls.interpret += 1;
      input.onUsage?.({ model: "m" } as AiUsageRecord);
      return (
        options.interpreted ??
        ok({
          kind: "query" as const,
          query: options.query ?? {
            query: "summary",
            period: { kind: "this_month" },
            unit: { kind: "current" },
          },
        })
      );
    },
  };
  const handlers = createQueryHandlers({
    store,
    queries,
    interpreter,
    clock: {
      now: () => new Date("2026-12-10T15:00:00Z"),
      today: (tz?: string) => {
        calls.todayArgs.push(tz);
        return "2026-12-10";
      },
    },
    newId: () => "id-new",
    appUrl: "https://app.test",
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    quotaFor: async (tenantId) => {
      calls.quotaFor.push(tenantId);
      return options.quota ?? WHATSAPP_QUERIES_PER_MONTH;
    },
  });
  const context = {
    message: { id: "in-1", type: "text", text: SECRET },
    sender: membership(options.sender),
    defaultUnitId: UNIT,
    tenantCount: 1,
    citedUnitId: null,
    activeMemberships: [],
    reply: async (text: string, purpose: OutboundPurpose) => {
      calls.replies.push({ text, purpose });
      return "wa-1";
    },
    ack: async () => {},
  } as unknown as RouteContext;
  return { handlers, context, calls };
}

describe("consultas do WhatsApp", () => {
  it("atalho não chama o interpretador e responde report", async () => {
    const { handlers, context, calls } = setup();
    await handlers.shortcut(context, { period: "today", all: false });
    expect(calls.interpret).toBe(0);
    expect(calls.replies.map((r) => r.purpose)).toEqual(["report"]);
    expect(calls.records).toHaveLength(1);
  });

  it("cota em 300 responde o texto da cota e não chama o interpretador", async () => {
    const { handlers, context, calls } = setup({ count: 300 });
    await handlers.freeForm(context, { text: SECRET, usage: [{ model: "x" } as AiUsageRecord] });
    expect(calls.interpret).toBe(0);
    expect(calls.replies).toEqual([
      {
        text: quotaExceededText("https://app.test/lancamentos?from=2026-12-01&to=2026-12-10"),
        purpose: "notice",
      },
    ]);
    expect(calls.usage).toHaveLength(1);
    expect(calls.records).toHaveLength(0);
  });

  it("cota própria de 10 recusa na 11ª consulta, sem chamar o interpretador", async () => {
    const { handlers, context, calls } = setup({ count: 10, quota: 10 });
    await handlers.freeForm(context, { text: SECRET, usage: [] });
    expect(calls.quotaFor).toEqual([TENANT]);
    expect(calls.interpret).toBe(0);
    expect(calls.replies.map((r) => r.purpose)).toEqual(["notice"]);
    expect(calls.records).toHaveLength(0);
  });

  it("cota própria de 10 deixa passar a 10ª consulta", async () => {
    const { handlers, context, calls } = setup({ count: 9, quota: 10 });
    await handlers.freeForm(context, { text: SECRET, usage: [] });
    expect(calls.interpret).toBe(1);
    expect(calls.records).toHaveLength(1);
  });

  it("cota própria maior que 300 deixa passar quem o padrão já recusaria", async () => {
    const { handlers, context, calls } = setup({ count: 300, quota: 1000 });
    await handlers.freeForm(context, { text: SECRET, usage: [] });
    expect(calls.interpret).toBe(1);
  });

  it("lançador sem permissão pedindo resumo recebe a recusa, sem record", async () => {
    const { handlers, context, calls } = setup({
      sender: { role: "staff", allUnits: false, unitIds: [UNIT], panelAccess: false },
    });
    await handlers.freeForm(context, { text: SECRET, usage: [] });
    expect(calls.replies).toEqual([{ text: NO_REPORT_ACCESS_TEXT, purpose: "notice" }]);
    expect(calls.records).toHaveLength(0);
    expect(calls.periodSums).toHaveLength(0);
    expect(calls.usage).toHaveLength(1);
  });

  it("ask abre pergunta pendente e responde question, sem record", async () => {
    const { handlers, context, calls } = setup({
      interpreted: Promise.resolve(ok({ kind: "ask" as const, question: "De qual período?" })),
    });
    await handlers.freeForm(context, { text: SECRET, usage: [] });
    expect(calls.replies).toHaveLength(1);
    expect(calls.replies[0]?.purpose).toBe("question");
    expect(calls.records).toHaveLength(0);
    const registered = calls.registers[0] as {
      openPendingQuestion: { draft: unknown };
      usage: unknown[];
    };
    expect(registered.openPendingQuestion.draft).toEqual({ kind: "query", originalText: SECRET });
    expect(registered.usage).toHaveLength(1);
  });

  it("reprocessar não repete resposta nem cota", async () => {
    const { handlers, context, calls } = setup({ hasReport: true });
    await handlers.freeForm(context, { text: SECRET, usage: [] });
    await handlers.shortcut(context, { period: "today", all: false });
    expect(calls.interpret).toBe(0);
    expect(calls.records).toHaveLength(0);
    expect(calls.replies).toHaveLength(0);
  });

  it("gerente sem VER_FOLHA exclui sensíveis e avisa", async () => {
    const { handlers, context, calls } = setup({
      sender: { role: "manager", allUnits: false, unitIds: [UNIT] },
    });
    await handlers.freeForm(context, { text: SECRET, usage: [] });
    expect(calls.periodSums.every((c) => c.excludeSensitive)).toBe(true);
    expect(calls.replies[0]?.text).toContain("Não inclui valores restritos.");
  });

  it("hoje usa o fuso da unidade atual", async () => {
    const { handlers, context, calls } = setup();
    await handlers.shortcut(context, { period: "today", all: false });
    expect(calls.todayArgs).toContain("America/Manaus");
  });

  const pendingOf = (draft: unknown) =>
    ({
      id: "p1",
      kind: "clarify",
      inboundMessageId: "in-0",
      draft,
      question: "q",
      expiresAt: new Date(),
    }) as const;

  it("resposta a pergunta de consulta fecha a pendente como answered", async () => {
    const { handlers, context, calls } = setup();
    const pending = pendingOf({ kind: "query", originalText: "quanto vendi?" });
    await handlers.freeForm(context, { text: SECRET, usage: [], pending });
    expect(calls.registers[0]).toMatchObject({
      closePendingQuestion: { id: "p1", status: "answered" },
    });
    expect(calls.replies[0]?.purpose).toBe("report");
  });

  it("consulta com pergunta de lançamento aberta responde e deixa a pergunta aberta", async () => {
    const { handlers, context, calls } = setup();
    const pending = pendingOf({ entries: [{ description: "carne" }], originalText: "carne" });
    await handlers.freeForm(context, { text: SECRET, usage: [], pending });
    expect(calls.registers).toHaveLength(0);
    expect(calls.usage).toHaveLength(1);
    expect(calls.replies.map((r) => r.purpose)).toEqual(["report"]);
    expect(calls.records).toHaveLength(1);
  });

  it("consulta que precisa perguntar com pergunta de lançamento aberta não abre outra", async () => {
    const { handlers, context, calls } = setup({
      interpreted: Promise.resolve(ok({ kind: "ask" as const, question: "De qual período?" })),
    });
    const pending = pendingOf({ entries: [{ description: "carne" }], originalText: "carne" });
    await handlers.freeForm(context, { text: SECRET, usage: [], pending });
    expect(calls.registers).toHaveLength(0);
    expect(calls.usage).toHaveLength(1);
    expect(calls.replies).toHaveLength(1);
    expect(calls.replies[0]?.purpose).toBe("notice");
    expect(calls.replies[0]?.text).toContain("De qual período?");
    expect(calls.replies[0]?.text).toContain(PENDING_ENTRY_STILL_OPEN_HINT);
  });

  it("unidade desconhecida pergunta de volta com as unidades de acesso", async () => {
    const { handlers, context, calls } = setup({
      query: { query: "summary", period: { kind: "today" }, unit: { kind: "named", name: "Lua" } },
    });
    await handlers.freeForm(context, { text: SECRET, usage: [] });
    expect(calls.replies).toHaveLength(1);
    expect(calls.replies[0]?.purpose).toBe("question");
    expect(calls.replies[0]?.text).toContain(UNIT_NOT_FOUND_TEXT);
    expect(calls.replies[0]?.text).toContain("- Centro");
    const registered = calls.registers[0] as { openPendingQuestion: { draft: unknown } };
    expect(registered.openPendingQuestion.draft).toEqual({ kind: "query", originalText: SECRET });
    expect(calls.records).toHaveLength(0);
  });

  it("unidade desconhecida não lista unidade fora do acesso", async () => {
    const { handlers, context, calls } = setup({
      sender: { role: "manager", allUnits: false, unitIds: [UNIT] },
      query: { query: "summary", period: { kind: "today" }, unit: { kind: "named", name: "Lua" } },
      extraUnit: { id: "unit-2", name: "Escondida" },
    });
    await handlers.freeForm(context, { text: SECRET, usage: [] });
    expect(calls.replies[0]?.text).toContain("- Centro");
    expect(calls.replies[0]?.text).not.toContain("Escondida");
  });

  it("intervalo de mais de 24 meses pergunta de volta", async () => {
    const { handlers, context, calls } = setup({
      query: {
        query: "summary",
        period: { kind: "range", from: "2023-01-01", to: "2026-12-01" },
        unit: { kind: "current" },
      },
    });
    await handlers.freeForm(context, { text: SECRET, usage: [] });
    expect(calls.replies[0]?.purpose).toBe("question");
    expect(calls.replies[0]?.text).toContain("Peça um período de até 24 meses.");
    expect(calls.records).toHaveLength(0);
  });

  it("meus lançamentos de dono filtram por createdBy", async () => {
    const { handlers, context, calls } = setup({
      query: { query: "my_entries", period: { kind: "today" }, unit: { kind: "current" } },
    });
    await handlers.freeForm(context, { text: SECRET, usage: [] });
    expect(calls.myEntries[0]?.query.createdBy).toBe(USER);
    expect(calls.replies[0]?.purpose).toBe("report");
  });

  it("falha do interpretador responde aviso e grava o uso", async () => {
    const { handlers, context, calls } = setup({
      interpreted: Promise.resolve(
        err({ code: "ExtractionInvalid" } as never) as ReturnType<
          QueryInterpreter["interpret"]
        > extends Promise<infer R>
          ? R
          : never,
      ),
    });
    await handlers.freeForm(context, { text: SECRET, usage: [] });
    expect(calls.replies[0]?.purpose).toBe("notice");
    expect(calls.records).toHaveLength(0);
  });
});

describe("consultas da E12b", () => {
  const category = (
    id: string,
    name: string,
    extra: { kind?: string; isSensitive?: boolean; parentId?: string | null } = {},
  ) => ({ id, name, kind: "expense", isSensitive: false, parentId: null, ...extra });
  const named = (id: string, name: string) => ({ id, name, aliases: [] });

  it("por categoria sem item monta o ranking com os nomes do catálogo", async () => {
    const { handlers, context, calls } = setup({
      query: {
        query: "by_category",
        item: null,
        type: null,
        period: { kind: "this_month" },
        unit: { kind: "current" },
      },
      catalog: {
        categories: [category("c-bebidas", "Bebidas"), category("c-carnes", "Carnes")] as never,
      },
      breakdownRows: [
        { key: "c-carnes", amountCents: 50000 },
        { key: "c-bebidas", amountCents: 30000 },
        { key: null, amountCents: 1000 },
      ],
    });
    await handlers.freeForm(context, { text: SECRET, usage: [] });
    expect(calls.breakdown[0]).toMatchObject({
      unitIds: [UNIT],
      period: { from: "2026-12-01", to: "2026-12-10" },
      excludeSensitive: false,
      dimension: "category",
      type: "expense",
    });
    const text = calls.replies[0]?.text ?? "";
    expect(calls.replies[0]?.purpose).toBe("report");
    expect(text).toContain("Carnes: R$ 500,00");
    expect(text).toContain("Bebidas: R$ 300,00");
    expect(text).toContain("Sem categoria: R$ 10,00");
    expect(text.indexOf("Carnes")).toBeLessThan(text.indexOf("Bebidas"));
    expect(calls.records).toEqual([expect.objectContaining({ queryKind: "by_category" })]);
  });

  it('chave fora do catálogo vira "Outra categoria"', async () => {
    const { handlers, context, calls } = setup({
      query: {
        query: "by_category",
        item: null,
        type: null,
        period: { kind: "this_month" },
        unit: { kind: "current" },
      },
      catalog: { categories: [category("c-bebidas", "Bebidas")] as never },
      breakdownRows: [
        { key: "c-sumiu", amountCents: 20000 },
        { key: "c-bebidas", amountCents: 10000 },
      ],
    });
    await handlers.freeForm(context, { text: SECRET, usage: [] });
    expect(calls.replies[0]?.text).toContain("Outra categoria: R$ 200,00");
    expect(calls.replies[0]?.text).not.toContain("c-sumiu");
  });

  it("chave fora do catálogo nas outras dimensões vira rótulo genérico", async () => {
    const { handlers, context, calls } = setup({
      query: {
        query: "by_supplier",
        item: null,
        period: { kind: "this_month" },
        unit: { kind: "current" },
      },
      catalog: { suppliers: [named("s-1", "Açougue")] as never },
      breakdownRows: [
        { key: "s-sumiu", amountCents: 20000 },
        { key: null, amountCents: 5000 },
      ],
    });
    await handlers.freeForm(context, { text: SECRET, usage: [] });
    expect(calls.replies[0]?.text).toContain("Outro fornecedor: R$ 200,00");
    expect(calls.replies[0]?.text).toContain("Sem fornecedor: R$ 50,00");
  });

  it("item ambíguo pergunta de volta e não conta cota", async () => {
    const { handlers, context, calls } = setup({
      query: {
        query: "by_category",
        item: "bebidas",
        type: null,
        period: { kind: "this_month" },
        unit: { kind: "current" },
      },
      catalog: {
        categories: [category("c-1", "Bebidas quentes"), category("c-2", "Bebidas frias")] as never,
      },
    });
    await handlers.freeForm(context, { text: SECRET, usage: [] });
    expect(calls.replies[0]?.purpose).toBe("question");
    expect(calls.replies[0]?.text).toContain("Qual categoria você quer ver?");
    expect(calls.replies[0]?.text).toContain("- Bebidas quentes");
    expect(calls.replies[0]?.text).toContain("- Bebidas frias");
    expect(calls.records).toHaveLength(0);
    expect(calls.itemTotal).toHaveLength(0);
    const registered = calls.registers[0] as { openPendingQuestion: { draft: unknown } };
    expect(registered.openPendingQuestion.draft).toEqual({ kind: "query", originalText: SECRET });
  });

  it("item não encontrado lista os 5 mais usados sem sensível", async () => {
    const { handlers, context, calls } = setup({
      sender: { role: "manager", allUnits: false, unitIds: [UNIT] },
      query: {
        query: "by_category",
        item: "sorvete",
        type: null,
        period: { kind: "this_month" },
        unit: { kind: "current" },
      },
      catalog: {
        categories: [
          category("c-folha", "Salários", { isSensitive: true }),
          category("c-1", "Carnes"),
          category("c-2", "Bebidas"),
          category("c-3", "Hortifrúti"),
          category("c-4", "Aluguel"),
          category("c-5", "Energia"),
          category("c-6", "Gás"),
        ] as never,
      },
      breakdownRows: [
        { key: "c-folha", amountCents: 900000 },
        { key: null, amountCents: 800000 },
        { key: "c-sumiu", amountCents: 700000 },
        { key: "c-1", amountCents: 60000 },
        { key: "c-2", amountCents: 50000 },
        { key: "c-3", amountCents: 40000 },
        { key: "c-4", amountCents: 30000 },
        { key: "c-5", amountCents: 20000 },
        { key: "c-6", amountCents: 10000 },
      ],
    });
    await handlers.freeForm(context, { text: SECRET, usage: [] });
    expect(calls.breakdown[0]?.excludeSensitive).toBe(true);
    const text = calls.replies[0]?.text ?? "";
    expect(calls.replies[0]?.purpose).toBe("question");
    expect(text).toContain("Não encontrei categoria com esse nome.");
    for (const name of ["Carnes", "Bebidas", "Hortifrúti", "Aluguel", "Energia"]) {
      expect(text).toContain(`- ${name}`);
    }
    expect(text).not.toContain("Gás");
    expect(text).not.toContain("Salários");
    expect(text).not.toContain("Outra categoria");
    expect(calls.records).toHaveLength(0);
  });

  it("por forma de pagamento usa receita por padrão e despesa quando pedido", async () => {
    const base = {
      query: "by_payment_method" as const,
      item: null,
      period: { kind: "this_month" as const },
      unit: { kind: "current" as const },
    };
    const first = setup({ query: { ...base, type: null } });
    await first.handlers.freeForm(first.context, { text: SECRET, usage: [] });
    expect(first.calls.breakdown[0]).toMatchObject({
      dimension: "payment_method",
      type: "revenue",
    });
    const second = setup({ query: { ...base, type: "expense" } });
    await second.handlers.freeForm(second.context, { text: SECRET, usage: [] });
    expect(second.calls.breakdown[0]).toMatchObject({
      dimension: "payment_method",
      type: "expense",
    });
  });

  it("canal usa receita e fornecedor usa despesa", async () => {
    const channel = setup({
      query: {
        query: "by_sales_channel",
        item: null,
        period: { kind: "this_month" },
        unit: { kind: "current" },
      },
    });
    await channel.handlers.freeForm(channel.context, { text: SECRET, usage: [] });
    expect(channel.calls.breakdown[0]).toMatchObject({
      dimension: "sales_channel",
      type: "revenue",
    });
    const supplier = setup({
      query: {
        query: "by_supplier",
        item: null,
        period: { kind: "this_month" },
        unit: { kind: "current" },
      },
    });
    await supplier.handlers.freeForm(supplier.context, { text: SECRET, usage: [] });
    expect(supplier.calls.breakdown[0]).toMatchObject({ dimension: "supplier", type: "expense" });
  });

  it("evolução sem período pede 6 meses", async () => {
    const { handlers, context, calls } = setup({
      query: { query: "evolution", period: { kind: "unspecified" }, unit: { kind: "current" } },
      monthlyRows: [{ month: "2026-11", grossRevenueCents: 100000, expenseCents: 40000 }],
    });
    await handlers.freeForm(context, { text: SECRET, usage: [] });
    expect(calls.monthly).toEqual([
      {
        unitIds: [UNIT],
        period: { from: "2026-07-01", to: "2026-12-10" },
        excludeSensitive: false,
      },
    ]);
    const text = calls.replies[0]?.text ?? "";
    expect(calls.replies[0]?.purpose).toBe("report");
    expect(text.split("\n")).toHaveLength(7);
    expect(text).toContain("07/2026");
    expect(text).toContain("12/2026 (até 10/12)");
    expect(calls.records).toEqual([expect.objectContaining({ queryKind: "evolution" })]);
  });

  it("evolução de período longo leva o link do dashboard", async () => {
    const { handlers, context, calls } = setup({
      query: {
        query: "evolution",
        period: { kind: "range", from: "2025-01-01", to: "2026-12-10" },
        unit: { kind: "current" },
      },
    });
    await handlers.freeForm(context, { text: SECRET, usage: [] });
    expect(calls.replies[0]?.text).toContain(
      "https://app.test/dashboard?from=2026-03-01&to=2026-12-10&unitIds=unit-1",
    );
  });

  it("preço sem palavras pergunta qual item", async () => {
    const { handlers, context, calls } = setup({
      query: {
        query: "item_price",
        item: "!!!",
        period: { kind: "unspecified" },
        unit: { kind: "current" },
      },
    });
    await handlers.freeForm(context, { text: SECRET, usage: [] });
    expect(calls.replies[0]?.purpose).toBe("question");
    expect(calls.replies[0]?.text).toContain("Qual item você quer ver?");
    expect(calls.itemPrices).toHaveLength(0);
    expect(calls.records).toHaveLength(0);
  });

  it("preço de insumo busca pelas palavras nos últimos 90 dias", async () => {
    const { handlers, context, calls } = setup({
      query: {
        query: "item_price",
        item: "Filé Mignon",
        period: { kind: "unspecified" },
        unit: { kind: "current" },
      },
      priceResult: {
        quantityUnit: "kg",
        purchases: [
          {
            occurredOn: "2026-12-05",
            supplierName: "Açougue",
            unitPriceCents: 8990,
            quantity: "2.000",
          },
        ],
        minCents: 8990,
        maxCents: 8990,
        avgCents: 8990,
        matchedCount: 1,
        otherUnitCount: 0,
        withoutQuantityCount: 0,
      },
    });
    await handlers.freeForm(context, { text: SECRET, usage: [] });
    expect(calls.itemPrices[0]).toMatchObject({
      unitIds: [UNIT],
      period: { from: "2026-09-12", to: "2026-12-10" },
      words: ["file", "mignon"],
      limit: 8,
    });
    expect(calls.replies[0]?.text).toContain("Preço de Filé Mignon");
    expect(calls.records).toEqual([expect.objectContaining({ queryKind: "item_price" })]);
  });

  it("lançador sem permissão recebe recusa em by_supplier", async () => {
    const { handlers, context, calls } = setup({
      sender: { role: "staff", allUnits: false, unitIds: [UNIT], panelAccess: false },
      query: {
        query: "by_supplier",
        item: null,
        period: { kind: "this_month" },
        unit: { kind: "current" },
      },
    });
    await handlers.freeForm(context, { text: SECRET, usage: [] });
    expect(calls.replies).toEqual([{ text: NO_REPORT_ACCESS_TEXT, purpose: "notice" }]);
    expect(calls.breakdown).toHaveLength(0);
    expect(calls.records).toHaveLength(0);
  });

  it("link leva o filtro do item", async () => {
    const { handlers, context, calls } = setup({
      query: {
        query: "by_supplier",
        item: "açougue",
        period: { kind: "this_month" },
        unit: { kind: "current" },
      },
      catalog: { suppliers: [named("s-1", "Açougue"), named("s-2", "Hortifrúti")] as never },
      itemTotal: (period) => (period.from === "2026-12-01" ? 50000 : 40000),
    });
    await handlers.freeForm(context, { text: SECRET, usage: [] });
    expect(calls.itemTotal).toEqual([
      expect.objectContaining({
        period: { from: "2026-12-01", to: "2026-12-10" },
        dimension: "supplier",
        type: "expense",
        itemId: "s-1",
      }),
      expect.objectContaining({
        period: { from: "2026-11-01", to: "2026-11-10" },
        itemId: "s-1",
      }),
    ]);
    const text = calls.replies[0]?.text ?? "";
    expect(text).toContain("Açougue, 01/12 a 10/12, Centro:");
    expect(text).toContain("R$ 500,00");
    expect(text).toContain(
      "https://app.test/lancamentos?from=2026-12-01&to=2026-12-10&type=expense&unitIds=unit-1&supplierId=s-1",
    );
    expect(calls.records).toEqual([expect.objectContaining({ queryKind: "by_supplier" })]);
  });

  it("categoria citada fixa o tipo pelo kind e leva as subcategorias no link", async () => {
    const { handlers, context, calls } = setup({
      query: {
        query: "by_category",
        item: "Vendas",
        type: "revenue",
        period: { kind: "this_month" },
        unit: { kind: "current" },
      },
      catalog: {
        categories: [
          category("c-vendas", "Vendas", { kind: "revenue" }),
          category("c-salao", "Salão", { kind: "revenue", parentId: "c-vendas" }),
          category("c-carnes", "Carnes"),
        ] as never,
      },
    });
    await handlers.freeForm(context, { text: SECRET, usage: [] });
    expect(calls.itemTotal[0]).toMatchObject({
      dimension: "category",
      type: "revenue",
      itemId: "c-vendas",
    });
    expect(calls.replies[0]?.text).toContain("categoryIds=c-vendas&categoryIds=c-salao");
  });

  it("categoria de receita citada sem tipo soma como receita", async () => {
    const { handlers, context, calls } = setup({
      query: {
        query: "by_category",
        item: "marmita",
        type: null,
        period: { kind: "this_month" },
        unit: { kind: "current" },
      },
      catalog: {
        categories: [
          category("c-marmita", "Marmita", { kind: "revenue" }),
          category("c-carnes", "Carnes"),
        ] as never,
      },
    });
    await handlers.freeForm(context, { text: SECRET, usage: [] });
    expect(calls.itemTotal[0]).toMatchObject({ type: "revenue", itemId: "c-marmita" });
    expect(calls.replies[0]?.purpose).toBe("report");
  });

  it("categoria de investimento citada soma como despesa", async () => {
    const { handlers, context, calls } = setup({
      query: {
        query: "by_category",
        item: "Equipamentos",
        type: null,
        period: { kind: "this_month" },
        unit: { kind: "current" },
      },
      catalog: {
        categories: [category("c-eq", "Equipamentos", { kind: "investment" })] as never,
      },
    });
    await handlers.freeForm(context, { text: SECRET, usage: [] });
    expect(calls.itemTotal[0]).toMatchObject({ type: "expense", itemId: "c-eq" });
  });
});

describe("consultas da E12b: homônimos, links e sensível", () => {
  const category = (
    id: string,
    name: string,
    extra: { kind?: string; isSensitive?: boolean; parentId?: string | null } = {},
  ) => ({ id, name, kind: "expense", isSensitive: false, parentId: null, ...extra });
  const MANAGER = { role: "manager" as const, allUnits: false, unitIds: [UNIT] };
  const homonyms = [
    category("c-vendas", "Vendas", { kind: "revenue" }),
    category("c-rb", "Bebidas", { kind: "revenue", parentId: "c-vendas" }),
    category("c-eb", "Bebidas"),
  ];
  const byCategory = (item: string | null, type: "revenue" | "expense" | null = null) => ({
    query: "by_category" as const,
    item,
    type,
    period: { kind: "this_month" as const },
    unit: { kind: "current" as const },
  });

  it("homônimos aparecem com rótulos distintos na pergunta de volta", async () => {
    const { handlers, context, calls } = setup({
      query: byCategory("bebidas"),
      catalog: { categories: homonyms as never },
    });
    await handlers.freeForm(context, { text: SECRET, usage: [] });
    const text = calls.replies[0]?.text ?? "";
    expect(calls.replies[0]?.purpose).toBe("question");
    expect(text).toContain("- Bebidas (Vendas, receita)");
    expect(text).toContain("- Bebidas (despesa)");
    expect(text.split("\n").filter((line) => line === "- Bebidas")).toEqual([]);
  });

  it("responder com o rótulo listado dá o relatório daquele item", async () => {
    const { handlers, context, calls } = setup({
      query: byCategory("Bebidas (Vendas, receita)"),
      catalog: { categories: homonyms as never },
      itemTotal: () => 12000,
    });
    await handlers.freeForm(context, { text: SECRET, usage: [] });
    expect(calls.replies[0]?.purpose).toBe("report");
    expect(calls.itemTotal[0]).toMatchObject({ itemId: "c-rb", type: "revenue" });
    expect(calls.replies[0]?.text).toContain("Bebidas (Vendas, receita), 01/12 a 10/12, Centro:");
    expect(calls.records).toEqual([expect.objectContaining({ queryKind: "by_category" })]);
  });

  it("fornecedores homônimos: o rótulo com o apelido resolve", async () => {
    const suppliers = [
      { id: "s-1", name: "Atacadão", aliases: ["Ataca Centro"] },
      { id: "s-2", name: "Atacadão", aliases: [] },
    ];
    const ask = setup({
      query: {
        query: "by_supplier",
        item: "atacadão",
        period: { kind: "this_month" },
        unit: { kind: "current" },
      },
      catalog: { suppliers: suppliers as never },
    });
    await ask.handlers.freeForm(ask.context, { text: SECRET, usage: [] });
    expect(ask.calls.replies[0]?.text).toContain("- Atacadão (Ataca Centro)");
    expect(ask.calls.replies[0]?.text).toContain("- Atacadão (1)");
    const answer = setup({
      query: {
        query: "by_supplier",
        item: "Atacadão (1)",
        period: { kind: "this_month" },
        unit: { kind: "current" },
      },
      catalog: { suppliers: suppliers as never },
    });
    await answer.handlers.freeForm(answer.context, { text: SECRET, usage: [] });
    expect(answer.calls.itemTotal[0]).toMatchObject({ itemId: "s-2" });
    expect(answer.calls.replies[0]?.purpose).toBe("report");
  });

  it("link da categoria citada não leva subcategoria escondida de quem não vê folha", async () => {
    const { handlers, context, calls } = setup({
      sender: MANAGER,
      query: byCategory("Carnes"),
      catalog: {
        categories: [
          category("c-carnes", "Carnes"),
          category("c-frango", "Frango", { parentId: "c-carnes" }),
          category("c-gorjeta", "Gorjeta", { parentId: "c-carnes", isSensitive: true }),
          category("c-extra", "Extra", { parentId: "c-gorjeta" }),
        ] as never,
      },
    });
    await handlers.freeForm(context, { text: SECRET, usage: [] });
    const text = calls.replies[0]?.text ?? "";
    expect(text).toContain("categoryIds=c-carnes&categoryIds=c-frango");
    expect(text).not.toContain("c-gorjeta");
    expect(text).not.toContain("c-extra");
  });

  it("links do ranking e do item levam o tipo", async () => {
    const withRows = setup({
      query: byCategory(null),
      catalog: { categories: [category("c-carnes", "Carnes")] as never },
      breakdownRows: [{ key: "c-carnes", amountCents: 1000 }],
    });
    await withRows.handlers.freeForm(withRows.context, { text: SECRET, usage: [] });
    expect(withRows.calls.replies[0]?.text).toContain(
      "https://app.test/lancamentos?from=2026-12-01&to=2026-12-10&type=expense&unitIds=unit-1",
    );
    const channel = setup({
      query: {
        query: "by_sales_channel",
        item: "ifood",
        period: { kind: "this_month" },
        unit: { kind: "current" },
      },
      catalog: { salesChannels: [{ id: "ch-1", name: "iFood", aliases: [] }] as never },
    });
    await channel.handlers.freeForm(channel.context, { text: SECRET, usage: [] });
    expect(channel.calls.replies[0]?.text).toContain(
      "https://app.test/lancamentos?from=2026-12-01&to=2026-12-10&type=revenue&unitIds=unit-1&salesChannelId=ch-1",
    );
  });

  it("gerente sem VER_FOLHA: total do item exclui sensíveis no período e na comparação e avisa", async () => {
    const { handlers, context, calls } = setup({
      sender: MANAGER,
      query: byCategory("Carnes"),
      catalog: { categories: [category("c-carnes", "Carnes")] as never },
      itemTotal: () => 5000,
    });
    await handlers.freeForm(context, { text: SECRET, usage: [] });
    expect(calls.itemTotal).toHaveLength(2);
    expect(calls.itemTotal.map((c) => c.excludeSensitive)).toEqual([true, true]);
    expect(calls.replies[0]?.text).toContain(RESTRICTED_LINE);
  });

  it("gerente sem VER_FOLHA: evolução exclui sensíveis e avisa", async () => {
    const { handlers, context, calls } = setup({
      sender: MANAGER,
      query: { query: "evolution", period: { kind: "unspecified" }, unit: { kind: "current" } },
    });
    await handlers.freeForm(context, { text: SECRET, usage: [] });
    expect(calls.monthly.map((c) => c.excludeSensitive)).toEqual([true]);
    expect(calls.replies[0]?.text).toContain(RESTRICTED_LINE);
  });

  it("gerente sem VER_FOLHA: preço de insumo exclui sensíveis e avisa", async () => {
    const { handlers, context, calls } = setup({
      sender: MANAGER,
      query: {
        query: "item_price",
        item: "arroz",
        period: { kind: "unspecified" },
        unit: { kind: "current" },
      },
      priceResult: {
        quantityUnit: "kg",
        purchases: [],
        minCents: 0,
        maxCents: 0,
        avgCents: 0,
        matchedCount: 0,
        otherUnitCount: 0,
        withoutQuantityCount: 0,
      },
    });
    await handlers.freeForm(context, { text: SECRET, usage: [] });
    expect(calls.itemPrices.map((c) => c.excludeSensitive)).toEqual([true]);
    expect(calls.replies[0]?.text).toContain(RESTRICTED_LINE);
  });
});

describe("monthStartInstant", () => {
  it("começa à meia-noite de Brasília (UTC-3)", () => {
    expect(monthStartInstant("2026-12-10").toISOString()).toBe("2026-12-01T03:00:00.000Z");
    expect(monthStartInstant("2026-01-31").toISOString()).toBe("2026-01-01T03:00:00.000Z");
  });
});
