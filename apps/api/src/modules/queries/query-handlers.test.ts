import {
  type AiUsageRecord,
  type CatalogSnapshot,
  type EntryStore,
  err,
  NO_REPORT_ACCESS_TEXT,
  type OutboundPurpose,
  ok,
  type PeriodSums,
  type QueryInterpreter,
  quotaExceededText,
  type SenderMembership,
  UNIT_NOT_FOUND_TEXT,
  type WhatsappQuery,
  type WhatsappQueryStore,
} from "@app/core";
import { describe, expect, it } from "vitest";
import type { RouteContext } from "../inbound/route-inbound";
import {
  createQueryHandlers,
  monthStartInstant,
  PENDING_ENTRY_STILL_OPEN_HINT,
} from "./query-handlers";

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
    hasReport?: boolean;
    interpreted?: ReturnType<QueryInterpreter["interpret"]>;
    query?: WhatsappQuery;
    extraUnit?: { id: string; name: string };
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
  };
  const catalog = {
    categories: [],
    suppliers: [],
    paymentMethods: [],
    salesChannels: [],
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
    breakdown: async () => [],
    itemTotal: async () => 0,
    monthly: async () => [],
    itemPrices: async () => {
      throw new Error("não usado");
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

describe("monthStartInstant", () => {
  it("começa à meia-noite de Brasília (UTC-3)", () => {
    expect(monthStartInstant("2026-12-10").toISOString()).toBe("2026-12-01T03:00:00.000Z");
    expect(monthStartInstant("2026-01-31").toISOString()).toBe("2026-01-01T03:00:00.000Z");
  });
});
