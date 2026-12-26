import {
  createFakeCorrectionExtractor,
  createFakeEntryExtractor,
  createFakeQueryInterpreter,
} from "@app/ai";
import {
  changeOf,
  DEFAULT_USAGE_LIMITS,
  type ExtractedEntry,
  type ExtractionResult,
  fail,
  type MediaDownloader,
  MIXED_MESSAGE_HINT,
  NO_REPORT_ACCESS_TEXT,
  ok,
  RESTRICTED_LINE,
  type WhatsappQuery,
} from "@app/core";
import {
  createChoiceStore,
  createDatabase,
  createEntryStore,
  createImportRepo,
  createInboundIngestRepo,
  createInboundMediaRepo,
  createInboundProcessingRepo,
  createInboundSenderRepo,
  createOutboundMessageRepo,
  createSavedEffectCheck,
  createSenderDirectory,
  createTenantConversationRepo,
  createTenantLimitsStore,
  createUsageGuardStore,
  createWhatsappQueryStore,
  DEV_PHONES,
  seedDevData,
  seedSystemCategories,
  uuidv7,
} from "@app/db";
import { startTestDatabase, type TestDatabase } from "@app/db/testing";
import { buildMediaWebhookPayload, buildTextWebhookPayload, parseWebhook } from "@app/whatsapp";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSystemClock } from "../src/infra/clock";
import { createDevMessageSender } from "../src/infra/dev-message-sender";
import { createLogger } from "../src/infra/logger";
import { createInMemoryMediaStore } from "../src/infra/media/local-media-store";
import { createEntryHandlers } from "../src/modules/entries/entry-handlers";
import { OUT_OF_SCOPE_TEXT } from "../src/modules/inbound/messages";
import { createFailureNotifier } from "../src/modules/inbound/notify-failure";
import { createProcessInbound } from "../src/modules/inbound/process-inbound";
import { createRouteInbound, defaultHandlers } from "../src/modules/inbound/route-inbound";
import {
  createPendingAnswerRouter,
  createSwitchHandlers,
} from "../src/modules/inbound/switch-handlers";
import { createQueriesQuotaFor } from "../src/modules/internal/effective-limits-for";
import {
  createQueryHandlers,
  PENDING_ENTRY_STILL_OPEN_HINT,
} from "../src/modules/queries/query-handlers";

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
    "truncate outbound_messages, whatsapp_opt_ins, pending_questions, ai_usage, whatsapp_queries, inbound_messages, tenant_limit_overrides cascade",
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
  /** Mídias que o "WhatsApp" tem para baixar, por id (foto com ou sem legenda). */
  files?: Record<string, { bytes: Uint8Array; contentType: string }>;
}

function world(script: Script = {}) {
  const logger = createLogger("silent");
  const ingestDb = createDatabase(db.ingest);
  const appDb = createDatabase(db.app);
  const sender = createDevMessageSender({
    repo: createOutboundMessageRepo({ ingest: ingestDb, app: appDb }),
    nodeEnv: "test",
  });
  const extractor = createFakeEntryExtractor(script.extractions ?? []);
  const interpreter = createFakeQueryInterpreter(script.queries ?? []);
  const clock = createSystemClock();
  const store = createEntryStore(appDb);
  const downloader: MediaDownloader = {
    async download(mediaId) {
      const file = script.files?.[mediaId];
      return file ? ok(file) : fail("MediaUnavailable", { detail: "arquivo_ausente" });
    },
  };
  const queries = createQueryHandlers({
    store,
    queries: createWhatsappQueryStore(appDb),
    interpreter,
    clock,
    newId: uuidv7,
    appUrl: "https://painel.exemplo.com.br",
    logger,
    quotaFor: createQueriesQuotaFor(createTenantLimitsStore(appDb)),
  });
  const switchHandlers = createSwitchHandlers({
    choices: createChoiceStore(appDb),
    store,
    clock,
    newId: uuidv7,
  });
  const entryHandlers = createEntryHandlers({
    imports: {
      repo: createImportRepo(createDatabase(db.app)),
      queue: { enqueue: async () => ({ jobId: null }) },
      appUrl: "http://painel.test",
    },
    store,
    extractor,
    correctionExtractor: createFakeCorrectionExtractor([]),
    clock,
    media: {
      downloader,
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
    resumeQuery: queries.resume,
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
      senderRepo: createInboundSenderRepo(ingestDb),
      clock: { now: () => new Date() },
      savedEffect: createSavedEffectCheck(ingestDb, appDb),
      supportContact: "suporte@exemplo.com.br",
      logger,
    }),
  });

  async function receive(payload: unknown) {
    const [message] = parseWebhook(payload).messages;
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
  const say = (waId: string, text: string) =>
    receive(
      buildTextWebhookPayload({
        waId,
        waMessageId: `dev.wamid.${uuidv7()}`,
        text,
        sentAt: new Date(),
      }),
    );
  /** Foto, com legenda opcional. */
  const sayImage = (waId: string, mediaId: string, caption?: string) =>
    receive(
      buildMediaWebhookPayload({
        waId,
        waMessageId: `dev.wamid.${uuidv7()}`,
        kind: "image",
        mediaId,
        mimeType: "image/jpeg",
        ...(caption === undefined ? {} : { caption }),
        sentAt: new Date(),
      }),
    );
  return { say, sayImage, extractor, interpreter };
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
      // A linha de entrega pendente da resposta não é uma pergunta.
      "select status from pending_questions where inbound_message_id = $1 and draft->>'kind' is distinct from 'query_delivery'",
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

  /** Consultas do gerente no mês: a cota é da empresa e as mensagens dele não pesam na rajada do dono. */
  async function useQuota(tenantId: string, queries: number) {
    await db.admin.query(
      `insert into inbound_messages (id, tenant_id, user_id, wa_message_id, type, raw)
       select gen_random_uuid(), $1, $2, 'cota.' || g, 'text', '{}'::jsonb
         from generate_series(1, $3::int) g`,
      [tenantId, MANAGER_ID, queries],
    );
    await db.admin.query(
      `insert into whatsapp_queries (id, tenant_id, user_id, inbound_message_id, query_kind)
       select gen_random_uuid(), tenant_id, user_id, id, 'summary' from inbound_messages
        where tenant_id = $1 and wa_message_id like 'cota.%'`,
      [tenantId],
    );
  }
  async function setQuota(tenantId: string, queries: number) {
    await db.admin.query(
      `insert into tenant_limit_overrides (id, tenant_id, whatsapp_queries_per_month, updated_by)
       values ($1, $2, $3, $4)`,
      [uuidv7(), tenantId, queries, OWNER_ID],
    );
  }

  it("cota própria de 10 recusa a 11ª consulta (F10b, C11)", async () => {
    await seedLedger();
    await setQuota(DEMO, 10);
    await useQuota(DEMO, 9);
    const w = world({
      extractions: [{ result: queryIntent }, { result: queryIntent }],
      queries: [
        { result: { kind: "query", query: summary() } },
        { result: { kind: "query", query: summary() } },
      ],
    });

    await w.say(OWNER, "quanto vendi no mês?");
    expect((await lastReply())?.purpose).toBe("report");

    await w.say(OWNER, "quanto vendi esse mês de novo?");
    const refused = await lastReply();
    expect(refused?.purpose).toBe("notice");
    expect(refused?.text).toContain("As consultas pelo WhatsApp deste mês acabaram");
    expect(w.interpreter.calls).toHaveLength(1);
    expect(await quotaRows()).toHaveLength(10);
  });

  it("cota própria maior que 300 deixa passar quem o padrão já recusaria", async () => {
    await seedLedger();
    await setQuota(DEMO, 1000);
    await useQuota(DEMO, 300);
    const w = world({
      extractions: [{ result: queryIntent }],
      queries: [{ result: { kind: "query", query: summary() } }],
    });

    await w.say(OWNER, "quanto vendi no mês?");

    expect((await lastReply())?.purpose).toBe("report");
  });

  it("a cota própria de uma empresa não vale para a outra", async () => {
    await seedLedger();
    await setQuota(DEMO_2, 1);
    await useQuota(DEMO_2, 1);
    const w = world({
      extractions: [{ result: queryIntent }],
      queries: [{ result: { kind: "query", query: summary() } }],
    });

    await w.say(OWNER, "quanto vendi no mês?");

    expect((await lastReply())?.purpose).toBe("report");
  });
});

// ---------------------------------------------------------------------------------------------
// E12b: as seis consultas novas de ponta a ponta (DD-46) e as pendências da E12a-5.

const OWNER_ID = "0190a000-0000-7000-8000-000000000021";
const MANAGER_ID = "0190a000-0000-7000-8000-000000000022";
const MATRIZ = "0190a000-0000-7000-8000-000000000011";
const PRAIA = "0190a000-0000-7000-8000-000000000013";
const SALAO = "0190a000-0000-7000-8000-000000000110";

const todayDate = () => createSystemClock().today();

/** Data `AAAA-MM-DD` deslocada em dias. */
function addDays(date: string, days: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Dia `day` do mês deslocado `shift` meses a partir do mês de `date`. */
function monthDay(date: string, shift: number, day = 1): string {
  const d = new Date(
    Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1 + shift, day, 12),
  );
  return d.toISOString().slice(0, 10);
}

/** "MM/AAAA" de uma data. */
const monthLabel = (date: string) => `${date.slice(5, 7)}/${date.slice(0, 4)}`;

const categoryId = async (name: string) => {
  const row = (
    await db.admin.query<{ id: string }>(
      "select id from categories where name = $1 and (tenant_id is null or tenant_id = $2)",
      [name, DEMO],
    )
  ).rows[0];
  if (!row) throw new Error(`categoria ${name} ausente`);
  return row.id;
};

interface EntrySeed {
  on: string;
  cents: number;
  type?: "revenue" | "expense";
  unit?: string;
  category?: string | null;
  supplier?: string | null;
  description?: string;
  quantity?: number | null;
  quantityUnit?: string | null;
  deleted?: boolean;
}

/** Lançamento gravado direto pela conexão admin (sem mensagem de origem). */
async function insertEntry(seed: EntrySeed): Promise<void> {
  const type = seed.type ?? "expense";
  await db.admin.query(
    `insert into entries (id, tenant_id, unit_id, type, occurred_on, paid_on, description,
       quantity, quantity_unit, amount_cents, net_cents, category_id, supplier_id,
       sales_channel_id, created_by, deleted_at)
     values ($1, $2, $3, $4, $5, $5, $6, $7, $8, $9, $9, $10, $11, $12, $13,
       case when $14::boolean then now() else null end)`,
    [
      uuidv7(),
      DEMO,
      seed.unit ?? MATRIZ,
      type,
      seed.on,
      seed.description ?? "Lançamento",
      seed.quantity ?? null,
      seed.quantityUnit ?? (seed.quantity ? "kg" : null),
      seed.cents,
      seed.category ?? null,
      seed.supplier ?? null,
      type === "revenue" ? SALAO : null,
      OWNER_ID,
      seed.deleted ?? false,
    ],
  );
}

/** Despesa de uma categoria e das subcategorias dela num intervalo (SQL independente). */
async function sqlCategoryTotal(rootId: string, unitId: string, from: string, to: string) {
  const [row] = (
    await db.admin.query<{ total: string }>(
      `select coalesce(sum(e.amount_cents), 0) as total
         from entries e join categories c on c.id = e.category_id
        where e.tenant_id = $1 and e.deleted_at is null and e.type = 'expense'
          and e.unit_id = $2 and (c.id = $3 or c.parent_id = $3)
          and e.occurred_on between $4::date and $5::date`,
      [DEMO, unitId, rootId, from, to],
    )
  ).rows;
  return Number(row?.total);
}

/** Valores em reais de um texto, na ordem, em centavos. */
const amounts = (line: string) =>
  [...line.matchAll(/R\$\s*(-?[\d.]+),(\d{2})/g)].map((m) =>
    Number(`${m[1]?.replace(/\./g, "")}${m[2]}`),
  );

const lineCount = (text: string | undefined) => (text ?? "").split("\n").length;

const quotaRows = async () =>
  (
    await db.admin.query<{ query_kind: string }>(
      "select query_kind from whatsapp_queries order by created_at, id",
    )
  ).rows.map((r) => r.query_kind);

const thisMonth = { kind: "this_month" } as const;
const current = { kind: "current" } as const;
const byCategory = (item: string | null): WhatsappQuery => ({
  query: "by_category",
  period: thisMonth,
  unit: current,
  item,
  type: null,
});

/** As seis consultas da E12b, com parâmetros mínimos. */
const NEW_QUERIES: readonly [string, WhatsappQuery][] = [
  ["by_category", byCategory(null)],
  ["by_supplier", { query: "by_supplier", period: thisMonth, unit: current, item: null }],
  [
    "by_payment_method",
    { query: "by_payment_method", period: thisMonth, unit: current, item: null, type: null },
  ],
  ["by_sales_channel", { query: "by_sales_channel", period: thisMonth, unit: current, item: null }],
  ["evolution", { query: "evolution", period: { kind: "unspecified" }, unit: current }],
  [
    "item_price",
    { query: "item_price", period: { kind: "unspecified" }, unit: current, item: "filé mignon" },
  ],
];

describe("consultas novas pelo WhatsApp (E12b, RF20)", () => {
  let bebidas: string;
  let carnes: string;
  let salarios: string;
  let vendas: string;
  let artesanal: string;
  let comum: string;
  let distribuidora: string;

  beforeAll(async () => {
    bebidas = await categoryId("Bebidas");
    carnes = await categoryId("Carnes");
    salarios = await categoryId("Salários");
    vendas = await categoryId("Vendas");
    // Duas subcategorias de Bebidas com a mesma palavra: "cerveja" fica ambíguo.
    artesanal = uuidv7();
    comum = uuidv7();
    await db.admin.query(
      `insert into categories (id, tenant_id, parent_id, name, kind, nature, dre_group, requires_quantity)
       values ($1, $3, $4, 'Cerveja artesanal', 'expense', 'variable', 'cmv', true),
              ($2, $3, $4, 'Cerveja comum', 'expense', 'variable', 'cmv', true)`,
      [artesanal, comum, DEMO, bebidas],
    );
    distribuidora = uuidv7();
    await db.admin.query("insert into suppliers (id, tenant_id, name) values ($1, $2, $3)", [
      distribuidora,
      DEMO,
      "Distribuidora Sol",
    ]);
  });

  it("CA01: dono pede bebidas de setembro e compara com agosto; totais e variação batem com o SQL", async () => {
    const today = todayDate();
    const now = { year: Number(today.slice(0, 4)), month: Number(today.slice(5, 7)) };
    // "setembro" sem ano: o setembro mais recente que não está no futuro.
    const year = 9 <= now.month ? now.year : now.year - 1;
    const sept = `${year}-09-01`;
    const aug = `${year}-08-01`;
    await insertEntry({ on: sept, cents: 30000, category: bebidas, description: "Refrigerantes" });
    await insertEntry({ on: sept, cents: 15000, category: artesanal, description: "IPA" });
    await insertEntry({ on: sept, cents: 7000, category: bebidas, unit: PRAIA });
    await insertEntry({ on: sept, cents: 9999, category: bebidas, deleted: true });
    await insertEntry({ on: sept, cents: 20000, category: carnes, description: "Picanha" });
    await insertEntry({ on: aug, cents: 20000, category: bebidas, description: "Sucos" });
    await insertEntry({ on: aug, cents: 10000, category: comum, description: "Pilsen" });

    const w = world({
      extractions: [{ result: queryIntent }],
      queries: [
        {
          result: {
            kind: "query",
            query: {
              query: "by_category",
              period: { kind: "month", month: 9, year: null },
              unit: current,
              item: "bebidas",
              type: null,
            },
          },
        },
      ],
    });
    await w.say(OWNER, "quanto gastei com bebidas em setembro comparado com agosto?");
    const reply = await lastReply();
    expect(reply?.purpose).toBe("report");
    const lines = (reply?.text ?? "").split("\n");
    expect(lines[0]).toMatch(/^Bebidas, 01\/09 a \d{2}\/09, Matriz:$/);

    const septSql = await sqlCategoryTotal(bebidas, MATRIZ, sept, `${year}-09-30`);
    const augSql = await sqlCategoryTotal(bebidas, MATRIZ, aug, `${year}-08-31`);
    expect([septSql, augSql]).toEqual([45000, 30000]);
    expect(amounts(lines[1] ?? "")).toEqual([septSql, augSql]);
    // A variação sai dos totais do SQL independente: (setembro - agosto) / agosto.
    // Em setembro o período vai até hoje e agosto compara o mesmo trecho.
    const { changePermille } = changeOf(septSql, augSql, "money");
    if (changePermille === null) throw new Error("variação sem base");
    const abs = Math.abs(changePermille);
    const variation = `${changePermille < 0 ? "-" : "+"}${Math.floor(abs / 10)},${abs % 10}%`;
    expect(lines[1]).toContain(`(${variation} sobre 01/08 a `);
    expect(lines[1]).toMatch(/ sobre 01\/08 a \d{2}\/08: /);
    expect(lineCount(reply?.text)).toBeLessThanOrEqual(12);
    expect(await quotaRows()).toEqual(["by_category"]);
  });

  it("gerente sem VER_FOLHA: ranking sem folha e com aviso", async () => {
    await seedLedger();
    const today = todayDate();
    await insertEntry({ on: today, cents: 8000, category: bebidas });
    await insertEntry({ on: today, cents: 2000, category: artesanal });
    const w = world({
      extractions: [{ result: queryIntent }],
      queries: [{ result: { kind: "query", query: byCategory(null) } }],
    });
    await w.say(MANAGER, "gastos por categoria este mês");
    const reply = await lastReply();
    const text = reply?.text ?? "";
    expect(reply?.purpose).toBe("report");
    expect(text).toContain(RESTRICTED_LINE);
    expect(text).not.toContain("Salários");
    expect(text).not.toContain("2.500,00");

    const month = monthDay(today, 0);
    // A subcategoria entra na mãe.
    expect(cents(text, "Bebidas")).toBe(await sqlCategoryTotal(bebidas, MATRIZ, month, today));
    expect(cents(text, "Carnes")).toBe(await sqlCategoryTotal(carnes, MATRIZ, month, today));
    const sums = await sqlSums(DEMO, [MATRIZ], true);
    expect(cents(text, "Total")).toBe(sums.expenses);
    expect(sums.expenses).toBe(45000 + 12345 + 8000 + 2000);
    expect(lineCount(text)).toBeLessThanOrEqual(12);
  });

  it("citar 'folha' (ou 'salários') pergunta de volta como não encontrada, sem o nome da categoria sensível", async () => {
    await seedLedger();
    const w = world({
      extractions: [{ result: queryIntent }, { result: queryIntent }],
      queries: [
        { result: { kind: "query", query: byCategory("folha") } },
        { result: { kind: "query", query: byCategory("salários") } },
      ],
    });
    for (const text of ["quanto gastei com folha?", "quanto gastei com salários?"]) {
      await db.admin.query("truncate pending_questions");
      const asked = await w.say(MANAGER, text);
      const reply = await lastReply();
      expect(reply?.purpose).toBe("question");
      expect(reply?.text).toContain("Não encontrei categoria com esse nome");
      expect(reply?.text).toContain("- Carnes");
      expect(reply?.text).not.toContain("Salários");
      expect(reply?.text).not.toContain("Encargos");
      expect(await questionStatus(asked.id)).toEqual(["open"]);
    }
    // Pergunta de volta não conta na cota.
    expect(await quotaRows()).toEqual([]);
  });

  it.each(NEW_QUERIES)("lançador sem a permissão recebe a recusa: %s", async (_kind, query) => {
    const w = world({
      extractions: [{ result: queryIntent }],
      queries: [{ result: { kind: "query", query } }],
    });
    await w.say(STAFF, "consulta");
    const reply = await lastReply();
    expect(reply?.purpose).toBe("notice");
    expect(reply?.text).toBe(NO_REPORT_ACCESS_TEXT);
    expect(await quotaRows()).toEqual([]);
  });

  it("item ambíguo pergunta de volta e a resposta pelo nome completa a consulta", async () => {
    const today = todayDate();
    await insertEntry({ on: today, cents: 2000, category: artesanal });
    await insertEntry({ on: today, cents: 3000, category: comum });
    const original = "quanto gastei com cerveja este mês?";
    const w = world({
      extractions: [{ result: queryIntent }],
      queries: [
        { result: { kind: "query", query: byCategory("cerveja") } },
        { result: { kind: "query", query: byCategory("Cerveja artesanal") } },
      ],
    });
    const asked = await w.say(OWNER, original);
    const question = await lastReply();
    expect(question?.purpose).toBe("question");
    expect(question?.text).toContain("Qual categoria você quer ver?");
    expect(question?.text).toContain("- Cerveja artesanal");
    expect(question?.text).toContain("- Cerveja comum");
    expect(await quotaRows()).toEqual([]);

    await w.say(OWNER, "Cerveja artesanal");
    const reply = await lastReply();
    expect(reply?.purpose).toBe("report");
    const lines = (reply?.text ?? "").split("\n");
    expect(lines[0]).toMatch(/^Cerveja artesanal, /);
    expect(amounts(lines[1] ?? "")[0]).toBe(2000);
    expect(w.extractor.calls).toHaveLength(1);
    expect(w.interpreter.calls).toHaveLength(2);
    expect(w.interpreter.calls[1]?.text).toContain(original);
    expect(w.interpreter.calls[1]?.text).toContain("Cerveja artesanal");
    expect(w.interpreter.calls[1]?.text).not.toContain("Complete os lançamentos");
    expect(await questionStatus(asked.id)).toEqual(["answered"]);
    expect(await quotaRows()).toEqual(["by_category"]);
  });

  it("homônimos: a pergunta lista rótulos distintos e a resposta com o rótulo dá o relatório", async () => {
    // Subcategoria de receita "Bebidas" (em Vendas) ao lado da categoria de despesa "Bebidas".
    const revenueBebidas = uuidv7();
    await db.admin.query(
      `insert into categories (id, tenant_id, parent_id, name, kind, nature, dre_group, requires_quantity)
       select $1, $2, id, 'Bebidas', kind, nature, dre_group, false from categories where id = $3`,
      [revenueBebidas, DEMO, vendas],
    );
    try {
      const today = todayDate();
      await insertEntry({ on: today, cents: 4200, type: "revenue", category: revenueBebidas });
      await insertEntry({ on: today, cents: 9100, category: bebidas });
      const label = "Bebidas (Vendas, receita)";
      const w = world({
        extractions: [{ result: queryIntent }],
        queries: [
          { result: { kind: "query", query: byCategory("bebidas") } },
          { result: { kind: "query", query: byCategory(label) } },
        ],
      });
      const asked = await w.say(OWNER, "quanto deu bebidas este mês?");
      const question = await lastReply();
      expect(question?.purpose).toBe("question");
      const options = (question?.text ?? "").split("\n").filter((l) => l.startsWith("- "));
      expect(options).toContain(`- ${label}`);
      expect(options).toContain("- Bebidas (despesa)");
      expect(options).not.toContain("- Bebidas");
      expect(new Set(options).size).toBe(options.length);

      await w.say(OWNER, label);
      const reply = await lastReply();
      expect(reply?.purpose).toBe("report");
      const lines = (reply?.text ?? "").split("\n");
      expect(lines[0]).toMatch(/^Bebidas \(Vendas, receita\), /);
      expect(amounts(lines[1] ?? "")[0]).toBe(4200);
      expect(reply?.text).toContain("type=revenue");
      expect(await questionStatus(asked.id)).toEqual(["answered"]);
      expect(await quotaRows()).toEqual(["by_category"]);
    } finally {
      await db.admin.query("delete from entries");
      await db.admin.query("delete from categories where id = $1", [revenueBebidas]);
    }
  });

  it("gerente sem VER_FOLHA: preço de item que só está na folha não mostra fornecedor nem valor", async () => {
    await insertEntry({
      on: addDays(todayDate(), -3),
      cents: 7770,
      description: "Uniforme bordado",
      quantity: 3,
      quantityUnit: "un",
      supplier: distribuidora,
      category: salarios,
    });
    const priceQuery: WhatsappQuery = {
      query: "item_price",
      period: { kind: "unspecified" },
      unit: current,
      item: "uniforme bordado",
    };
    const w = world({
      extractions: [{ result: queryIntent }, { result: queryIntent }],
      queries: [
        { result: { kind: "query", query: priceQuery } },
        { result: { kind: "query", query: priceQuery } },
      ],
    });
    await w.say(MANAGER, "quanto paguei no uniforme bordado?");
    const reply = await lastReply();
    const text = reply?.text ?? "";
    expect(reply?.purpose).toBe("report");
    expect(text).toContain("Não encontrei compras");
    expect(text).toContain(RESTRICTED_LINE);
    expect(text).not.toContain("Distribuidora Sol");
    expect(text).not.toContain("77,70");
    expect(text).not.toContain("25,90");

    // O dono vê a mesma compra: o caso de cima prova o recorte, não a falta do dado.
    await w.say(OWNER, "quanto paguei no uniforme bordado?");
    const owner = (await lastReply())?.text ?? "";
    expect(owner).toContain("Distribuidora Sol");
    expect(owner).toContain("R$ 25,90/un");
  });

  it("consulta por categoria com pergunta de lançamento aberta não fecha a do lançamento", async () => {
    await insertEntry({ on: todayDate(), cents: 8000, category: bebidas });
    const w = world({
      extractions: [
        {
          result: register([
            extracted({ description: "Carne", total_cents: null, missing_fields: ["amount"] }),
          ]),
        },
        { result: queryIntent },
        { result: queryIntent },
        { result: register([extracted({ description: "Carne", total_cents: 35000 })]) },
      ],
      queries: [
        { result: { kind: "query", query: byCategory(null) } },
        { result: { kind: "query", query: byCategory("cerveja") } },
      ],
    });
    const asked = await w.say(OWNER, "paguei a carne");
    expect((await lastReply())?.purpose).toBe("question");

    // Ranking: responde e deixa a pergunta do lançamento aberta.
    await w.say(OWNER, "gastos por categoria este mês");
    expect((await lastReply())?.purpose).toBe("report");
    expect(w.interpreter.calls[0]?.text).toBe("gastos por categoria este mês");
    expect(await questionStatus(asked.id)).toEqual(["open"]);

    // Item ambíguo: não abre outra pergunta; avisa que a do lançamento continua.
    const ambiguous = await w.say(OWNER, "quanto gastei com cerveja?");
    const notice = await lastReply();
    expect(notice?.purpose).toBe("notice");
    expect(notice?.text).toContain("- Cerveja artesanal");
    expect(notice?.text).toContain(PENDING_ENTRY_STILL_OPEN_HINT);
    expect(await questionStatus(ambiguous.id)).toEqual([]);
    expect(await questionStatus(asked.id)).toEqual(["open"]);

    await w.say(OWNER, "350");
    const carne = await db.admin.query<{ amount_cents: string }>(
      "select amount_cents from entries where description = 'Carne'",
    );
    expect(carne.rows.map((r) => Number(r.amount_cents))).toEqual([35000]);
    expect(await questionStatus(asked.id)).toEqual(["answered"]);
    expect((await lastReply())?.purpose).toBe("confirmation");
    expect(await quotaRows()).toEqual(["by_category"]);
  });

  it("evolução sem período mostra 6 meses", async () => {
    const today = todayDate();
    const m0 = monthDay(today, 0);
    const m5 = monthDay(today, -5, 15);
    await insertEntry({ on: m0, cents: 100000, type: "revenue", category: vendas });
    await insertEntry({ on: m0, cents: 40000, category: carnes });
    await insertEntry({ on: m5, cents: 50000, type: "revenue", category: vendas });
    await insertEntry({ on: m5, cents: 10000, category: salarios });
    // Sétimo mês para trás: fora da janela.
    await insertEntry({ on: monthDay(today, -6, 15), cents: 77700, type: "revenue" });
    const w = world({
      extractions: [{ result: queryIntent }],
      queries: [
        {
          result: {
            kind: "query",
            query: { query: "evolution", period: { kind: "unspecified" }, unit: current },
          },
        },
      ],
    });
    await w.say(OWNER, "como evoluiu o resultado?");
    const reply = await lastReply();
    const text = reply?.text ?? "";
    expect(reply?.purpose).toBe("report");
    const lines = text.split("\n");
    expect(lines).toHaveLength(7);
    expect(lines[0]).toBe(`Evolução de ${monthLabel(m5)} a ${monthLabel(m0)}, Matriz:`);
    expect(lines.slice(1).map((l) => l.slice(0, 7))).toEqual(
      [-5, -4, -3, -2, -1, 0].map((shift) => monthLabel(monthDay(today, shift))),
    );
    expect(lines[6]).toContain("(até ");
    expect(amounts(lines[6] ?? "")).toEqual([100000, 40000, 60000]);
    expect(amounts(lines[1] ?? "")).toEqual([50000, 10000, 40000]);
    expect(text).not.toContain("777,00");
    expect(text).not.toContain(RESTRICTED_LINE);
  });

  it("preço de insumo diz quantas compras ficaram sem quantidade", async () => {
    const today = todayDate();
    const tenDays = addDays(today, -10);
    const fiveDays = addDays(today, -5);
    await insertEntry({
      on: tenDays,
      cents: 15000,
      description: "Filé Mignon",
      quantity: 2.5,
      supplier: distribuidora,
      category: carnes,
    });
    await insertEntry({ on: fiveDays, cents: 6500, description: "File mignon peça", quantity: 1 });
    await insertEntry({ on: addDays(today, -3), cents: 9000, description: "Filé mignon" });
    await insertEntry({ on: addDays(today, -2), cents: 4000, description: "filé-mignon" });
    // Fora dos 90 dias e outro item: não entram.
    await insertEntry({
      on: addDays(today, -100),
      cents: 1000,
      description: "Filé mignon",
      quantity: 2,
    });
    await insertEntry({ on: tenDays, cents: 3000, description: "Arroz", quantity: 5 });
    const w = world({
      extractions: [{ result: queryIntent }],
      queries: [
        {
          result: {
            kind: "query",
            query: {
              query: "item_price",
              period: { kind: "unspecified" },
              unit: current,
              item: "file mignon",
            },
          },
        },
      ],
    });
    await w.say(OWNER, "quanto paguei no file mignon?");
    const reply = await lastReply();
    expect(reply?.purpose).toBe("report");
    const lines = (reply?.text ?? "").split("\n");
    const dm = (date: string) => `${date.slice(8, 10)}/${date.slice(5, 7)}`;
    expect(lines).toEqual([
      `Preço de file mignon, ${dm(addDays(today, -89))} a ${dm(today)}, Matriz:`,
      `${dm(fiveDays)} sem fornecedor: R$ 65,00/kg (1 kg)`,
      `${dm(tenDays)} Distribuidora Sol: R$ 60,00/kg (2,5 kg)`,
      // Média ponderada: 21500 / 3,5 = 6142,86 → R$ 61,43.
      "Menor R$ 60,00 · maior R$ 65,00 · médio R$ 61,43",
      "2 compras sem quantidade ficaram de fora.",
    ]);
  });

  it("consultas novas contam na cota", async () => {
    const w = world({
      extractions: [...NEW_QUERIES, NEW_QUERIES[0]].map(() => ({ result: queryIntent })),
      queries: NEW_QUERIES.map(([, query]) => ({ result: { kind: "query" as const, query } })),
    });
    for (const [kind] of NEW_QUERIES) {
      await w.say(OWNER, `consulta ${kind}`);
      const reply = await lastReply();
      expect(reply?.purpose).toBe("report");
      expect(lineCount(reply?.text)).toBeLessThanOrEqual(12);
    }
    expect(await quotaRows()).toEqual(NEW_QUERIES.map(([kind]) => kind));

    // Completa as 300 do mês com consultas do gerente (a cota é da empresa; mensagens dele não
    // pesam no limite de rajada do dono): a próxima nem chega ao interpretador.
    await db.admin.query(
      `insert into inbound_messages (id, tenant_id, user_id, wa_message_id, type, raw)
       select gen_random_uuid(), $1, $2, 'cota.' || g, 'text', '{}'::jsonb
         from generate_series(1, 300 - $3::int) g`,
      [DEMO, MANAGER_ID, NEW_QUERIES.length],
    );
    await db.admin.query(
      `insert into whatsapp_queries (id, tenant_id, user_id, inbound_message_id, query_kind)
       select gen_random_uuid(), tenant_id, user_id, id, 'summary' from inbound_messages
        where wa_message_id like 'cota.%'`,
    );
    await w.say(OWNER, "gastos por categoria");
    const refused = await lastReply();
    expect(refused?.purpose).toBe("notice");
    expect(refused?.text).toContain("As consultas pelo WhatsApp deste mês acabaram");
    expect(w.interpreter.calls).toHaveLength(NEW_QUERIES.length);
    expect(await quotaRows()).toHaveLength(300);
  });

  it("reprocessar a consulta por categoria não repete resposta nem cota", async () => {
    await insertEntry({ on: todayDate(), cents: 8000, category: bebidas });
    const w = world({
      extractions: [{ result: queryIntent }],
      queries: [{ result: { kind: "query", query: byCategory(null) } }],
    });
    const first = await w.say(OWNER, "gastos por categoria este mês");
    await db.admin.query("update inbound_messages set status = 'processing' where id = $1", [
      first.id,
    ]);
    await first.run(1);

    expect((await replies()).filter((r) => r.purpose === "report")).toHaveLength(1);
    expect(await quotaRows()).toEqual(["by_category"]);
    expect(w.interpreter.calls).toHaveLength(1);
    expect(w.extractor.calls).toHaveLength(1);
  });

  it("E12a-5: reprocessar o atalho não repete resposta nem cota", async () => {
    const w = world();
    const first = await w.say(OWNER, "resumo do mês");
    await db.admin.query("update inbound_messages set status = 'processing' where id = $1", [
      first.id,
    ]);
    await first.run(1);

    expect((await replies()).filter((r) => r.purpose === "report")).toHaveLength(1);
    expect(await quotaRows()).toEqual(["summary"]);
    expect((await db.admin.query("select 1 from ai_usage")).rows).toHaveLength(0);
    expect(w.interpreter.calls).toHaveLength(0);
    expect(w.extractor.calls).toHaveLength(0);
  });

  it("E12a-5: foto com legenda de pergunta vira consulta com o texto da legenda", async () => {
    const caption = "quanto vendi este mês?";
    const w = world({
      files: { "dev.media.q1": { bytes: new Uint8Array([1, 2, 3]), contentType: "image/jpeg" } },
      extractions: [{ result: queryIntent }],
      queries: [{ result: { kind: "query", query: summary() } }],
    });
    await w.sayImage(OWNER, "dev.media.q1", caption);
    expect(w.extractor.calls).toHaveLength(1);
    expect(w.interpreter.calls).toHaveLength(1);
    expect(w.interpreter.calls[0]?.text).toBe(caption);
    expect((await lastReply())?.purpose).toBe("report");
    expect(await quotaRows()).toEqual(["summary"]);
  });

  it("E12a-5: foto sem legenda com intenção de consulta responde fora do escopo", async () => {
    const w = world({
      files: { "dev.media.q2": { bytes: new Uint8Array([1, 2, 3]), contentType: "image/jpeg" } },
      extractions: [{ result: queryIntent }],
    });
    await w.sayImage(OWNER, "dev.media.q2");
    expect(w.extractor.calls).toHaveLength(1);
    expect(w.interpreter.calls).toHaveLength(0);
    const reply = await lastReply();
    expect(reply?.purpose).toBe("notice");
    expect(reply?.text).toBe(OUT_OF_SCOPE_TEXT);
    expect(await quotaRows()).toEqual([]);
  });
});
