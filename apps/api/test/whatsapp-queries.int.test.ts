import {
  createFakeCorrectionExtractor,
  createFakeEntryExtractor,
  createFakeQueryInterpreter,
} from "@app/ai";
import {
  DEFAULT_USAGE_LIMITS,
  type ExtractedEntry,
  type ExtractionResult,
  MIXED_MESSAGE_HINT,
  NO_REPORT_ACCESS_TEXT,
  RESTRICTED_LINE,
  type WhatsappQuery,
} from "@app/core";
import {
  createChoiceStore,
  createDatabase,
  createEntryStore,
  createInboundIngestRepo,
  createInboundMediaRepo,
  createInboundProcessingRepo,
  createInboundSenderRepo,
  createOutboundMessageRepo,
  createSenderDirectory,
  createTenantConversationRepo,
  createUsageGuardStore,
  createWhatsappQueryStore,
  DEV_PHONES,
  seedDevData,
  seedSystemCategories,
  uuidv7,
} from "@app/db";
import { startTestDatabase, type TestDatabase } from "@app/db/testing";
import { buildTextWebhookPayload, parseWebhook } from "@app/whatsapp";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSystemClock } from "../src/infra/clock";
import { createDevMessageSender } from "../src/infra/dev-message-sender";
import { createLogger } from "../src/infra/logger";
import { createInMemoryMediaStore } from "../src/infra/media/local-media-store";
import { createEntryHandlers } from "../src/modules/entries/entry-handlers";
import { createFailureNotifier } from "../src/modules/inbound/notify-failure";
import { createProcessInbound } from "../src/modules/inbound/process-inbound";
import { createRouteInbound, defaultHandlers } from "../src/modules/inbound/route-inbound";
import {
  createPendingAnswerRouter,
  createSwitchHandlers,
} from "../src/modules/inbound/switch-handlers";
import { createQueryHandlers } from "../src/modules/queries/query-handlers";

/**
 * Consultas pelo WhatsApp de ponta a ponta (E12a, RF20.CA02 a CA05): banco, fila de estados e
 * envio reais; a IA (extração e interpretação) é roteirizada.
 */
let db: TestDatabase;

const DEMO = "0190a000-0000-7000-8000-000000000001";
const DEMO_2 = "0190a000-0000-7000-8000-000000000002";

beforeAll(async () => {
  db = await startTestDatabase();
  await seedSystemCategories(createDatabase(db.admin));
  await seedDevData(createDatabase(db.admin), "test");
});

afterAll(async () => {
  await db?.stop();
});

beforeEach(async () => {
  await db.admin.query(
    "truncate outbound_messages, whatsapp_opt_ins, pending_questions, ai_usage, whatsapp_queries, inbound_messages cascade",
  );
  await db.admin.query("delete from entry_versions");
  await db.admin.query("delete from entries");
  await db.admin.query("update memberships set permissions = '[]'::jsonb");
});

const extracted = (overrides: Partial<ExtractedEntry> = {}): ExtractedEntry => ({
  type: "expense",
  description: "Camarão",
  occurred_on: null,
  paid_on: null,
  orders: null,
  asset_kind: null,
  asset_decision: null,
  quantity: null,
  quantity_unit: null,
  unit_price_cents: null,
  total_cents: 45000,
  category_hint: null,
  supplier_hint: null,
  payment_method_hint: null,
  sales_channel_hint: null,
  missing_fields: [],
  ...overrides,
});
const register = (entries: ExtractedEntry[], alsoAskedQuery = false): ExtractionResult => ({
  intent: "register",
  entries,
  question: null,
  unit_hint: null,
  also_asked_query: alsoAskedQuery,
});
const queryIntent: ExtractionResult = {
  intent: "query",
  entries: [],
  question: null,
  unit_hint: null,
  also_asked_query: false,
};

const summary = (kind: "this_month" | "today" | "unspecified" = "this_month"): WhatsappQuery => ({
  query: "summary",
  period: { kind },
  unit: { kind: "current" },
});
const summaryAll: WhatsappQuery = {
  query: "summary",
  period: { kind: "this_month" },
  unit: { kind: "all" },
};
const mine: WhatsappQuery = {
  query: "my_entries",
  period: { kind: "today" },
  unit: { kind: "current" },
};

interface Script {
  extractions?: Parameters<typeof createFakeEntryExtractor>[0];
  queries?: Parameters<typeof createFakeQueryInterpreter>[0];
}

function world(script: Script = {}) {
  const logger = createLogger("silent");
  const ingestDb = createDatabase(db.ingest);
  const appDb = createDatabase(db.app);
  const sender = createDevMessageSender({
    repo: createOutboundMessageRepo(ingestDb),
    nodeEnv: "test",
  });
  const extractor = createFakeEntryExtractor(script.extractions ?? []);
  const interpreter = createFakeQueryInterpreter(script.queries ?? []);
  const clock = createSystemClock();
  const store = createEntryStore(appDb);
  const queries = createQueryHandlers({
    store,
    queries: createWhatsappQueryStore(appDb),
    interpreter,
    clock,
    newId: uuidv7,
    appUrl: "https://painel.exemplo.com.br",
    logger,
  });
  const switchHandlers = createSwitchHandlers({
    choices: createChoiceStore(appDb),
    store,
    clock,
    newId: uuidv7,
  });
  const entryHandlers = createEntryHandlers({
    store,
    extractor,
    correctionExtractor: createFakeCorrectionExtractor([]),
    clock,
    media: {
      downloader: { download: async () => ({ ok: false, error: { code: "MediaUnavailable" } }) },
      store: createInMemoryMediaStore(),
      inbound: createInboundMediaRepo(ingestDb),
      audioConverter: { toMp3: async () => ({ ok: false, error: { code: "MediaUnavailable" } }) },
      transcriber: { transcribe: async () => ({ ok: false, error: { code: "MediaUnavailable" } }) },
      qrReader: { read: () => null },
      limits: DEFAULT_USAGE_LIMITS,
    } as never,
    queries,
    newId: uuidv7,
    logger,
  });
  const handlers = {
    ...defaultHandlers(logger),
    ...entryHandlers,
    summaryShortcut: queries.shortcut,
    switchUnit: switchHandlers.switchUnit,
    switchTenant: switchHandlers.switchTenant,
    pendingAnswer: createPendingAnswerRouter({
      store,
      clock,
      answerChoice: switchHandlers.answerChoice,
      fallback: entryHandlers.pendingAnswer,
      extract: entryHandlers.extract,
    }),
  };
  const route = createRouteInbound({
    directory: createSenderDirectory(ingestDb),
    senderRepo: createInboundSenderRepo(ingestDb),
    conversation: createTenantConversationRepo(appDb),
    sender,
    clock,
    handlers,
    supportContact: "suporte@exemplo.com.br",
    logger,
    usageGuard: { store: createUsageGuardStore(appDb), limits: DEFAULT_USAGE_LIMITS },
  });
  const processInbound = createProcessInbound({
    repo: createInboundProcessingRepo(ingestDb),
    route,
    logger,
    onFinalFailure: createFailureNotifier({
      sender,
      supportContact: "suporte@exemplo.com.br",
      logger,
    }),
  });

  async function say(waId: string, text: string) {
    const waMessageId = `dev.wamid.${uuidv7()}`;
    const [message] = parseWebhook(
      buildTextWebhookPayload({ waId, waMessageId, text, sentAt: new Date() }),
    ).messages;
    if (!message) throw new Error("payload do teste não gerou mensagem");
    const [stored] = await createInboundIngestRepo(ingestDb).saveMessages([message]);
    const id = stored?.id ?? "";
    const run = (retryCount: number) =>
      processInbound(
        { inboundMessageId: id, waMessageId: message.waMessageId },
        { retryCount, retryLimit: 5 },
      );
    await run(0);
    return { id, run };
  }
  return { say, extractor, interpreter };
}

const OWNER = DEV_PHONES.owner.replace("+", "");
const MANAGER = DEV_PHONES.manager.replace("+", "");
const STAFF = DEV_PHONES.staff.replace("+", "");
const TWO = DEV_PHONES.twoRestaurants.replace("+", "");

const replies = async () =>
  (
    await db.admin.query<{ purpose: string; text: string }>(
      "select purpose, text from outbound_messages order by created_at, id",
    )
  ).rows;
const lastReply = async () => (await replies()).at(-1);
/** Estados das perguntas abertas por uma mensagem. */
const questionStatus = async (inboundMessageId: string) =>
  (
    await db.admin.query<{ status: string }>(
      "select status from pending_questions where inbound_message_id = $1",
      [inboundMessageId],
    )
  ).rows.map((r) => r.status);

/** Lançamentos do cenário: duas unidades do Demo, a folha (sensível) e uma outra empresa. */
async function seedLedger() {
  const w = world({
    extractions: [
      {
        result: register([
          extracted({ type: "revenue", description: "Vendas", total_cents: 120000 }),
        ]),
      },
      {
        result: {
          ...register([
            extracted({ type: "revenue", description: "Vendas praia", total_cents: 30000 }),
          ]),
          unit_hint: "Praia",
        },
      },
      {
        result: register([
          extracted({ description: "Carnes", category_hint: "Carnes", total_cents: 45000 }),
        ]),
      },
      {
        result: register([
          extracted({
            description: "Salário do João",
            category_hint: "Salários",
            total_cents: 250000,
          }),
        ]),
      },
      {
        result: register([
          extracted({
            description: "Camarão do atendente",
            category_hint: "Carnes",
            total_cents: 12345,
          }),
        ]),
      },
      {
        result: register([
          extracted({ type: "revenue", description: "Vendas outra empresa", total_cents: 99900 }),
        ]),
      },
    ],
  });
  await w.say(OWNER, "vendi 1200");
  await w.say(OWNER, "vendi 300 na praia");
  await w.say(OWNER, "carnes 450");
  await w.say(OWNER, "salário do João 2500");
  await w.say(STAFF, "camarão 123,45");
  await w.say(TWO, "trocar empresa");
  await w.say(TWO, "2");
  await w.say(TWO, "vendi 999");
  const rows = await db.admin.query<{ tenant_id: string }>("select tenant_id from entries");
  expect(rows.rows).toHaveLength(6);
  const praia = await db.admin.query(
    "select 1 from entries e join units u on u.id = e.unit_id where u.name = 'Praia'",
  );
  expect(praia.rows).toHaveLength(1);
}

/** Valor em reais ("R$ 1.234,56") de uma linha da resposta, em centavos. */
function cents(text: string, label: string): number {
  const line = text.split("\n").find((l) => l.startsWith(`${label}:`));
  const match = line?.match(/R\$\s*(-?[\d.]+),(\d{2})/);
  if (!match) throw new Error(`linha "${label}" ausente em: ${text}`);
  return Number(`${match[1]?.replace(/\./g, "")}${match[2]}`);
}

/** Soma independente (SQL direto, tenant_id explícito) das unidades pedidas. */
async function sqlSums(tenantId: string, units: string[], excludeSensitive: boolean) {
  const [row] = (
    await db.admin.query<{ gross: string; fees: string; expenses: string }>(
      `select
         coalesce(sum(e.amount_cents) filter (where e.type = 'revenue'), 0) as gross,
         coalesce(sum(e.fee_cents) filter (where e.type = 'revenue'), 0) as fees,
         coalesce(sum(e.amount_cents) filter (where e.type = 'expense'), 0) as expenses
       from entries e
       left join categories c on c.id = e.category_id
       where e.tenant_id = $1 and e.deleted_at is null
         and e.unit_id = any($2::uuid[])
         and ($3::boolean is false or coalesce(c.is_sensitive, false) is false)
         and e.occurred_on >= date_trunc('month', now() at time zone 'America/Sao_Paulo')::date`,
      [tenantId, units, excludeSensitive],
    )
  ).rows;
  return { gross: Number(row?.gross), fees: Number(row?.fees), expenses: Number(row?.expenses) };
}

const unitIds = async (tenantId: string, names: string[]) =>
  (
    await db.admin.query<{ id: string }>(
      "select id from units where tenant_id = $1 and name = any($2)",
      [tenantId, names],
    )
  ).rows.map((r) => r.id);

describe("consultas pelo WhatsApp (RF20)", () => {
  it("CA02 e CA05: gerente sem VER_FOLHA, 'resumo do mês': sem folha, linha de restritos, números do SQL", async () => {
    await seedLedger();
    const w = world();
    await w.say(MANAGER, "resumo do mês");
    const reply = await lastReply();
    expect(reply?.purpose).toBe("report");
    expect(reply?.text).toContain(RESTRICTED_LINE);

    const sums = await sqlSums(DEMO, await unitIds(DEMO, ["Matriz"]), true);
    expect(sums.expenses).toBe(45000 + 12345);
    expect(cents(reply?.text ?? "", "Receita")).toBe(sums.gross);
    expect(cents(reply?.text ?? "", "Taxas e deduções")).toBe(sums.fees);
    expect(cents(reply?.text ?? "", "Despesas")).toBe(sums.expenses);
    expect(cents(reply?.text ?? "", "Resultado")).toBe(sums.gross - sums.fees - sums.expenses);
    expect(w.interpreter.calls).toHaveLength(0);
  });

  it("'resumo do mês geral' do gerente soma as duas unidades dele e nada da outra empresa", async () => {
    await seedLedger();
    const w = world();
    await w.say(MANAGER, "resumo do mês geral");
    const reply = await lastReply();
    const sums = await sqlSums(DEMO, await unitIds(DEMO, ["Matriz", "Praia"]), true);
    expect(sums.gross).toBe(150000);
    expect(cents(reply?.text ?? "", "Receita")).toBe(sums.gross);
    expect(cents(reply?.text ?? "", "Despesas")).toBe(sums.expenses);
    expect(reply?.text).not.toContain("999,00");
  });

  it("o dono vê a folha no resumo (sem a linha de restritos)", async () => {
    await seedLedger();
    const w = world();
    await w.say(OWNER, "resumo do mês");
    const reply = await lastReply();
    const sums = await sqlSums(DEMO, await unitIds(DEMO, ["Matriz"]), false);
    expect(cents(reply?.text ?? "", "Despesas")).toBe(sums.expenses);
    expect(sums.expenses).toBe(45000 + 250000 + 12345);
    expect(reply?.text).not.toContain(RESTRICTED_LINE);
  });

  it("CA03: lançador sem a permissão vê só os próprios lançamentos e não vê o resumo", async () => {
    await seedLedger();
    const w = world({
      extractions: [{ result: queryIntent }, { result: queryIntent }],
      queries: [
        { result: { kind: "query", query: mine } },
        { result: { kind: "query", query: summary("today") } },
      ],
    });
    await w.say(STAFF, "o que eu lancei hoje?");
    const own = await lastReply();
    expect(own?.purpose).toBe("report");
    expect(own?.text).toContain("Camarão do atendente");
    expect(own?.text).not.toContain("Vendas");
    expect(own?.text).not.toContain("Salário");

    await w.say(STAFF, "quanto vendemos hoje?");
    expect((await lastReply())?.text).toBe(NO_REPORT_ACCESS_TEXT);
  });

  it("lançador com CONSULTAR_RELATORIOS_WHATSAPP soma só as unidades de acesso dele em 'resumo do mês geral'", async () => {
    await seedLedger();
    await db.admin.query(
      `update memberships set permissions = '["CONSULTAR_RELATORIOS_WHATSAPP"]'::jsonb
        where tenant_id = $1 and role = 'staff' and status = 'active'`,
      [DEMO],
    );
    const w = world();
    await w.say(STAFF, "resumo do mês geral");
    const reply = await lastReply();
    expect(reply?.purpose).toBe("report");
    const sums = await sqlSums(DEMO, await unitIds(DEMO, ["Matriz"]), true);
    expect(cents(reply?.text ?? "", "Receita")).toBe(sums.gross);
    expect(sums.gross).toBe(120000);
    expect(cents(reply?.text ?? "", "Despesas")).toBe(sums.expenses);
  });

  it("CA04: pergunta sem período usa o mês até hoje, na primeira linha", async () => {
    await seedLedger();
    const w = world({
      extractions: [{ result: queryIntent }],
      queries: [{ result: { kind: "query", query: summary("unspecified") } }],
    });
    await w.say(OWNER, "quanto gastei?");
    const today = createSystemClock().today();
    const label =
      today.slice(8, 10) === "01"
        ? `01/${today.slice(5, 7)}`
        : `01/${today.slice(5, 7)} a ${today.slice(8, 10)}/${today.slice(5, 7)}`;
    expect(((await lastReply())?.text ?? "").split("\n")[0]).toContain(label);
  });

  it("atalho não grava ai_usage; pergunta livre grava duas linhas na mesma mensagem", async () => {
    await seedLedger();
    await db.admin.query("truncate ai_usage");
    const w = world({
      extractions: [{ result: queryIntent }],
      queries: [{ result: { kind: "query", query: summaryAll } }],
    });
    const shortcut = await w.say(OWNER, "resumo hoje");
    const none = await db.admin.query("select 1 from ai_usage where inbound_message_id = $1", [
      shortcut.id,
    ]);
    expect(none.rows).toHaveLength(0);

    const free = await w.say(OWNER, "quanto entrou este mês no total?");
    const two = await db.admin.query("select 1 from ai_usage where inbound_message_id = $1", [
      free.id,
    ]);
    expect(two.rows).toHaveLength(2);
    const kinds = await db.admin.query<{ query_kind: string }>(
      "select query_kind from whatsapp_queries",
    );
    expect(kinds.rows.map((r) => r.query_kind)).toEqual(["summary", "summary"]);
  });

  it("mensagem mista grava o lançamento e a confirmação termina com a dica", async () => {
    const w = world({
      extractions: [{ result: register([extracted()], true) }],
    });
    await w.say(OWNER, "paguei 450 de camarão e quanto vendi hoje?");
    const entries = await db.admin.query("select 1 from entries");
    expect(entries.rows).toHaveLength(1);
    const reply = await lastReply();
    expect(reply?.purpose).toBe("confirmation");
    expect(reply?.text.endsWith(MIXED_MESSAGE_HINT)).toBe(true);
    expect(w.interpreter.calls).toHaveLength(0);
  });

  it("mensagem mista que só vira pergunta também termina com a dica", async () => {
    const w = world({
      extractions: [
        {
          result: register(
            [extracted({ description: "Carne", total_cents: null, missing_fields: ["amount"] })],
            true,
          ),
        },
      ],
    });
    await w.say(OWNER, "paguei a carne e quanto vendi hoje?");
    expect((await db.admin.query("select 1 from entries")).rows).toHaveLength(0);
    const reply = await lastReply();
    expect(reply?.purpose).toBe("question");
    expect(reply?.text.endsWith(MIXED_MESSAGE_HINT)).toBe(true);
    expect(w.interpreter.calls).toHaveLength(0);
  });

  it("consulta com pergunta de lançamento aberta responde e não descarta o lançamento", async () => {
    await seedLedger();
    const w = world({
      extractions: [
        {
          result: register([
            extracted({ description: "Carne", total_cents: null, missing_fields: ["amount"] }),
          ]),
        },
        { result: queryIntent },
        { result: register([extracted({ description: "Carne", total_cents: 35000 })]) },
      ],
      queries: [{ result: { kind: "query", query: summary("today") } }],
    });
    const asked = await w.say(OWNER, "paguei a carne");
    expect((await lastReply())?.purpose).toBe("question");

    await w.say(OWNER, "quanto vendi hoje?");
    expect((await lastReply())?.purpose).toBe("report");
    expect(w.interpreter.calls).toHaveLength(1);
    expect(w.interpreter.calls[0]?.text).toBe("quanto vendi hoje?");
    expect(await questionStatus(asked.id)).toEqual(["open"]);

    await w.say(OWNER, "350");
    const carne = await db.admin.query<{ amount_cents: string }>(
      "select amount_cents from entries where description = 'Carne'",
    );
    expect(carne.rows.map((r) => Number(r.amount_cents))).toEqual([35000]);
    expect(await questionStatus(asked.id)).toEqual(["answered"]);
    expect((await lastReply())?.purpose).toBe("confirmation");
  });

  it("unidade ambígua pergunta de volta e a resposta completa a consulta (RF20.Obs3)", async () => {
    await seedLedger();
    await db.admin.query("update units set aliases = '{Centro}' where tenant_id = $1", [DEMO]);
    const original = "quanto vendi no centro este mês?";
    const named = (name: string): WhatsappQuery => ({
      query: "summary",
      period: { kind: "this_month" },
      unit: { kind: "named", name },
    });
    const w = world({
      extractions: [{ result: queryIntent }],
      queries: [
        { result: { kind: "query", query: named("Centro") } },
        { result: { kind: "query", query: named("Praia") } },
      ],
    });
    try {
      const asked = await w.say(OWNER, original);
      const question = await lastReply();
      expect(question?.purpose).toBe("question");
      expect(question?.text).toContain("- Matriz");
      expect(question?.text).toContain("- Praia");

      await w.say(OWNER, "Praia");
      const reply = await lastReply();
      expect(reply?.purpose).toBe("report");
      expect(cents(reply?.text ?? "", "Receita")).toBe(30000);
      expect(w.extractor.calls).toHaveLength(1);
      expect(w.interpreter.calls).toHaveLength(2);
      expect(w.interpreter.calls[1]?.text).toContain(original);
      expect(w.interpreter.calls[1]?.text).toContain("Praia");
      expect(w.interpreter.calls[1]?.text).not.toContain("Complete os lançamentos");
      expect(await questionStatus(asked.id)).toEqual(["answered"]);
    } finally {
      await db.admin.query("update units set aliases = '{}' where tenant_id = $1", [DEMO]);
    }
  });

  it("unidade desconhecida pergunta de volta só com as unidades de acesso", async () => {
    await seedLedger();
    const w = world({
      extractions: [{ result: queryIntent }],
      queries: [
        {
          result: {
            kind: "query",
            query: {
              query: "summary",
              period: { kind: "today" },
              unit: { kind: "named", name: "Lua" },
            },
          },
        },
      ],
    });
    const asked = await w.say(STAFF, "o que eu lancei hoje na lua?");
    const reply = await lastReply();
    expect(reply?.purpose).toBe("question");
    expect(reply?.text).toContain("- Matriz");
    expect(reply?.text).not.toContain("Praia");
    expect(await questionStatus(asked.id)).toEqual(["open"]);
  });

  it("reprocessar a consulta não repete resposta nem cota", async () => {
    await seedLedger();
    const w = world({
      extractions: [{ result: queryIntent }],
      queries: [{ result: { kind: "query", query: summary() } }],
    });
    const first = await w.say(OWNER, "quanto vendi no mês?");
    await db.admin.query("update inbound_messages set status = 'processing' where id = $1", [
      first.id,
    ]);
    await first.run(1);

    expect((await replies()).filter((r) => r.purpose === "report")).toHaveLength(1);
    const quota = await db.admin.query("select 1 from whatsapp_queries");
    expect(quota.rows).toHaveLength(1);
    expect(w.interpreter.calls).toHaveLength(1);
    expect(w.extractor.calls).toHaveLength(1);
  });

  it("a cota de uma empresa não afeta a outra", async () => {
    await seedLedger();
    // 300 consultas da outra empresa neste mês.
    await db.admin.query(
      `insert into inbound_messages (id, tenant_id, user_id, wa_message_id, type, raw)
       select gen_random_uuid(), $1, u.id, 'cota.' || g, 'text', '{}'::jsonb
         from generate_series(1, 300) g, users u where u.phone_e164 = $2`,
      [DEMO_2, DEV_PHONES.twoRestaurants],
    );
    await db.admin.query(
      `insert into whatsapp_queries (id, tenant_id, user_id, inbound_message_id, query_kind)
       select gen_random_uuid(), tenant_id, user_id, id, 'summary' from inbound_messages
        where tenant_id = $1`,
      [DEMO_2],
    );
    const w = world();
    await w.say(OWNER, "resumo do mês");
    const reply = await lastReply();
    expect(reply?.purpose).toBe("report");
    const sums = await sqlSums(DEMO, await unitIds(DEMO, ["Matriz"]), false);
    expect(cents(reply?.text ?? "", "Receita")).toBe(sums.gross);
  });
});
