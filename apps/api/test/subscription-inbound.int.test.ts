import { readFileSync } from "node:fs";
import {
  createAnthropicLlmClient,
  createClaudeCorrectionExtractor,
  createClaudeEntryExtractor,
  createClaudeItemCategorizer,
  createClaudeQueryInterpreter,
  createFakeCorrectionExtractor,
  createFakeEntryExtractor,
  createFakeItemCategorizer,
  createFakeLlmClient,
  createFakeQueryInterpreter,
  createFakeTranscriber,
} from "@app/ai";
import {
  availableChoices,
  choiceText,
  currentBusinessMonth,
  DEFAULT_USAGE_LIMITS,
  type ExtractedEntry,
  type ExtractionResult,
  type MediaDownloader,
  NO_REPORT_ACCESS_TEXT,
  ok,
  quotaMonthAt,
  type WhatsappQuery,
} from "@app/core";
import { queryQuotaSchema } from "@app/core/contracts";
import {
  createChoiceStore,
  createDatabase,
  createDeliveredNoticeCheck,
  createEntryStore,
  createImportRepo,
  createInboundIngestRepo,
  createInboundMediaRepo,
  createInboundProcessingRepo,
  createInboundSenderRepo,
  createInternalReader,
  createMessageReprocessAdmin,
  createOutboundMessageRepo,
  createPanelAccessStore,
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
import Fastify from "fastify";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { type UsageRoutesDeps, usageRoutes } from "../src/http/usage/usage-routes";
import { createSystemClock } from "../src/infra/clock";
import { createDevMessageSender } from "../src/infra/dev-message-sender";
import { createLogger } from "../src/infra/logger";
import { createInMemoryMediaStore } from "../src/infra/media/local-media-store";
import { createEntryHandlers } from "../src/modules/entries/entry-handlers";

import { onlyDiscardNotice } from "../src/modules/inbound/discard-notice";
import { createFailureNotifier } from "../src/modules/inbound/notify-failure";
import { createProcessInbound } from "../src/modules/inbound/process-inbound";
import { createRouteInbound, defaultHandlers } from "../src/modules/inbound/route-inbound";
import {
  createPendingAnswerRouter,
  createSwitchHandlers,
} from "../src/modules/inbound/switch-handlers";
import { createQueriesQuotaFor } from "../src/modules/internal/effective-limits-for";
import { createQueryHandlers, QUERY_RESEND_TEXT } from "../src/modules/queries/query-handlers";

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
  await db.admin.query("update memberships set permissions='[]'::jsonb where role='manager'");
  await db.admin.query("delete from entry_versions");
  await db.admin.query("delete from entries");
  await db.admin.query("delete from fiscal_documents");
  await db.admin.query(
    "delete from suppliers where name='Fornecedor Novo' or document='12345678000190'",
  );
  await db.admin.query(
    "update memberships set preferred_at=null, status='active', deactivated_at=null where user_id=(select id from users where phone_e164=$1)",
    [DEV_PHONES.twoRestaurants],
  );
  await db.admin.query("update tenants set status='active',trial_ends_at=now()+interval '1 day'");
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
interface Script {
  extractions?: Parameters<typeof createFakeEntryExtractor>[0];
  queries?: Parameters<typeof createFakeQueryInterpreter>[0];
  failFirst?: boolean;
  /** Recusa só estes envios, pela finalidade e pelo texto. */
  failSend?: (purpose: string, text: string) => boolean;
  failMark?: boolean;
  failQueue?: boolean;
  limit?: number;
  phone?: string;
  corrections?: Parameters<typeof createFakeCorrectionExtractor>[0];
  transcripts?: Parameters<typeof createFakeTranscriber>[0];
  now?: () => Date;
  afterQuery?: () => Promise<void>;
  afterExtraction?: () => Promise<unknown>;
  afterDownload?: () => Promise<void>;
  afterStored?: () => Promise<unknown>;
  afterTranscription?: () => Promise<unknown>;
  /** Tudo pronto para gravar lançamento ou pergunta. */
  beforeRegister?: () => Promise<unknown>;
  /** Depois de gravar lançamento ou pergunta e antes de qualquer envio. */
  afterRegister?: () => Promise<unknown>;
  /** Correção ou desfazer gravado, antes da resposta. */
  afterChange?: () => Promise<unknown>;
  /** Entre a lista gravada e o texto enviado. */
  afterOpen?: () => Promise<unknown>;
  /** Entre a escolha lida e a gravação. */
  beforeApply?: () => Promise<unknown>;
  failClose?: boolean;
  /** Depois da decisão inicial sobre a conta: a próxima leitura já vê o que mudou aqui. */
  afterDecision?: () => Promise<unknown>;
  /** Depois de conferir se há pergunta aberta e antes de o tratador lê-la. */
  afterPendingCheck?: () => Promise<unknown>;
  /** Dentro da busca da última mensagem da pessoa, antes de o envio ser decidido. */
  duringWindowLookup?: () => Promise<unknown>;
  /** Depois de um envio aceito, antes do passo seguinte. */
  afterSend?: (purpose: string) => Promise<unknown>;
  /** Antes de o tratador fechar uma pergunta. */
  beforeAbandon?: () => Promise<unknown>;
  /** Vínculo já lido e ainda não devolvido: a decisão da conta vem depois (R18 F1). */
  afterMemberships?: () => Promise<unknown>;
  /** Consulta calculada e admitida, antes da última releitura. */
  afterAdmission?: () => Promise<unknown>;
  /** Antes de pedir a vaga ao banco, com a consulta já calculada. */
  beforeAdmission?: () => Promise<unknown>;
  /** A cobrança avulsa, depois da saída, falha. */
  failCharge?: boolean;
  /** Escolha gravada, antes de entregar o recibo. */
  afterApply?: () => Promise<unknown>;
  /** Lote na fila, antes do aviso. */
  afterEnqueue?: () => Promise<unknown>;
  /** Categorias dos itens do XML. Sem isto o mundo não tem categorizador. */
  categorizations?: Parameters<typeof createFakeItemCategorizer>[0];
  /** Adaptadores reais de extração, correção e categorização sobre este cliente falso. */
  llm?: Pick<ReturnType<typeof createFakeLlmClient>, "complete" | "chooseTool">;
  /** Conteúdo que o downloader devolve. */
  file?: Uint8Array;
  /** Tipo do conteúdo, para o cliente real aceitar a imagem. */
  fileType?: string;
  /** Texto do QR lido na foto. */
  qr?: string;
  /** Esperas que antecedem cada chamada de IA (R18 F2). */
  afterCatalog?: () => Promise<unknown>;
  afterFiscalLookup?: () => Promise<unknown>;
  afterQuota?: () => Promise<unknown>;
  afterConversion?: () => Promise<unknown>;
  afterTranscriptSaved?: () => Promise<unknown>;
  /** Transcrição de uma tentativa anterior já recuperada. */
  afterCachedTranscript?: () => Promise<unknown>;
  /** Antes da busca real de pergunta pendente no store (quando desarmado, segue normal). */
  beforeFindOpenPendingQuestion?: () => Promise<unknown> | unknown;
  /** Antes da contagem real de vagas ocupadas no queryStore (quando desarmado, segue normal). */
  beforeCountOccupied?: () => Promise<unknown> | unknown;
}

function world(script: Script = {}) {
  /** Toda chamada a repositório, mídia e IA, na ordem em que começa. */
  const steps: string[] = [];
  const tracked = <T extends object>(name: string, target: T): T =>
    new Proxy(target, {
      get(object, key) {
        const member = Reflect.get(object, key);
        if (typeof member !== "function") return member;
        return (...input: unknown[]) => {
          steps.push(`${name}.${String(key)}`);
          return member.apply(object, input);
        };
      },
    });
  const logger = createLogger("silent");
  const ingestDb = createDatabase(db.ingest);
  const appDb = createDatabase(db.app);
  const sender = createDevMessageSender({
    repo: createOutboundMessageRepo({ ingest: ingestDb, app: appDb }),
    nodeEnv: "test",
  });
  const originalSend = sender.sendText.bind(sender);
  let failing = script.failFirst;
  const failNextSend = () => {
    failing = true;
  };
  const attempts: string[] = [];
  sender.sendText = async (input) => {
    attempts.push(input.text);
    if (failing || script.failSend?.(input.trace?.purpose ?? "", input.text)) {
      failing = false;
      return { ok: false, error: { code: "SendFailed", detail: "offline" } };
    }
    const result = await originalSend(input);
    await script.afterSend?.(input.trace?.purpose ?? "");
    return result;
  };
  const extractor = createFakeEntryExtractor(script.extractions ?? []);
  const interpreter = createFakeQueryInterpreter(script.queries ?? []);
  const clock = { ...createSystemClock(), ...(script.now ? { now: script.now } : {}) };
  const base = createEntryStore(appDb);
  const store: typeof base = tracked("store", {
    ...base,
    async findOpenPendingQuestion(...input) {
      await script.beforeFindOpenPendingQuestion?.();
      return base.findOpenPendingQuestion(...input);
    },
    async register(registration) {
      await script.beforeRegister?.();
      await base.register(registration);
      await script.afterRegister?.();
    },
    async applyChanges(...input) {
      const applied = await base.applyChanges(...input);
      await script.afterChange?.();
      return applied;
    },
    async loadCatalog(tenantId) {
      const catalog = await base.loadCatalog(tenantId);
      await script.afterCatalog?.();
      return catalog;
    },
    async findFiscalDocument(...input) {
      const found = await base.findFiscalDocument(...input);
      await script.afterFiscalLookup?.();
      return found;
    },
    async loadInboundText(...input) {
      const text = await base.loadInboundText(...input);
      if (text) await script.afterCachedTranscript?.();
      return text;
    },
    async closePendingQuestion(...input) {
      await script.beforeAbandon?.();
      return base.closePendingQuestion(...input);
    },
    async closeUnsentQuestion(...input) {
      await script.beforeAbandon?.();
      return base.closeUnsentQuestion(...input);
    },
  });
  const downloads: string[] = [];
  const jobs: string[] = [];
  let failQueue = script.failQueue;
  const downloader: MediaDownloader = {
    async download(mediaId) {
      downloads.push(mediaId);
      await script.afterDownload?.();
      return ok({
        bytes: script.file ?? new Uint8Array([65, 66, 67]),
        contentType: script.fileType ?? "text/csv",
      });
    },
  };
  const corrector = createFakeCorrectionExtractor(script.corrections ?? []);
  const transcriber = createFakeTranscriber(script.transcripts ?? []);
  const categorizer = createFakeItemCategorizer(script.categorizations ?? []);
  const models = { default: "claude-haiku-5-5", advanced: "claude-sonnet-5-5" };
  const real = script.llm && {
    extractor: createClaudeEntryExtractor({ llm: script.llm, models }),
    corrector: createClaudeCorrectionExtractor({ llm: script.llm, models }),
    categorizer: createClaudeItemCategorizer({ llm: script.llm, model: models.default }),
    interpreter: createClaudeQueryInterpreter({ llm: script.llm, model: models.default }),
  };
  const quotaFor = createQueriesQuotaFor(createTenantLimitsStore(appDb));
  const inboundMedia = createInboundMediaRepo(ingestDb);
  const queryStore = createWhatsappQueryStore(appDb);
  const queries = createQueryHandlers({
    store,
    queries: tracked("queries", {
      ...queryStore,
      async countOccupied(...input) {
        await script.beforeCountOccupied?.();
        return queryStore.countOccupied(...input);
      },
      async record(input) {
        await script.beforeAdmission?.();
        const admitted = await queryStore.record(input);
        await script.afterAdmission?.();
        return admitted;
      },
      async charge(...input) {
        if (script.failCharge) throw new Error("queda na cobrança");
        return queryStore.charge(...input);
      },
    }),
    interpreter: tracked("ai", {
      async interpret(input: Parameters<typeof interpreter.interpret>[0]) {
        const result = await (real?.interpreter ?? interpreter).interpret(input);
        await script.afterQuery?.();
        return result;
      },
    }),
    clock,
    newId: uuidv7,
    appUrl: "https://painel.exemplo.com.br",
    logger,
    async quotaFor(tenantId) {
      steps.push("quotaFor");
      const quota = await quotaFor(tenantId);
      await script.afterQuota?.();
      return quota;
    },
  });
  const choices = createChoiceStore(appDb);
  const switchHandlers = createSwitchHandlers({
    choices: {
      async open(input) {
        const opened = await choices.open(input);
        await script.afterOpen?.();
        return opened;
      },
      async apply(input) {
        await script.beforeApply?.();
        const applied = await choices.apply(input);
        await script.afterApply?.();
        return applied;
      },
    },
    store,
    clock,
    newId: uuidv7,
  });
  const entryHandlers = createEntryHandlers({
    imports: {
      repo: createImportRepo(createDatabase(db.app)),
      queue: {
        enqueue: async (name) => {
          if (failQueue) {
            failQueue = false;
            throw new Error("fila indisponível");
          }
          jobs.push(name);
          await script.afterEnqueue?.();
          return { jobId: null };
        },
      },
      appUrl: "http://painel.test",
    },
    store,
    extractor: tracked("ai", {
      async extract(input: Parameters<typeof extractor.extract>[0]) {
        const result = await (real?.extractor ?? extractor).extract(input);
        await script.afterExtraction?.();
        return result;
      },
    }),
    correctionExtractor: tracked("ai", real?.corrector ?? corrector),
    itemCategorizer:
      real || script.categorizations ? tracked("ai", real?.categorizer ?? categorizer) : null,
    clock,
    media: {
      downloader: tracked("media", downloader),
      store: (() => {
        const base = createInMemoryMediaStore();
        return tracked("media", {
          ...base,
          async put(input: Parameters<typeof base.put>[0]) {
            const stored = await base.put(input);
            await script.afterStored?.();
            return stored;
          },
        });
      })(),
      inbound: tracked("media", {
        ...inboundMedia,
        async saveTranscription(...input: Parameters<typeof inboundMedia.saveTranscription>) {
          await inboundMedia.saveTranscription(...input);
          await script.afterTranscriptSaved?.();
        },
      }),
      audioConverter: tracked("media", {
        async toMp3() {
          await script.afterConversion?.();
          return ok({
            bytes: new Uint8Array(4000),
            contentType: "audio/mpeg",
            bitsPerSecond: 32_000,
          });
        },
      }),
      transcriber: tracked("ai", {
        async transcribe(input: Parameters<typeof transcriber.transcribe>[0]) {
          const result = await transcriber.transcribe(input);
          await script.afterTranscription?.();
          return result;
        },
      }),
      qrReader: { read: () => script.qr ?? null },
      limits: DEFAULT_USAGE_LIMITS,
    },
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
  const conversation = createTenantConversationRepo(appDb);
  let failClose = script.failClose;
  const senderRepo = createInboundSenderRepo(ingestDb);
  const slowSenderRepo: typeof senderRepo = tracked("sender", {
    ...senderRepo,
    async lastUserMessageAt(...input) {
      const last = await senderRepo.lastUserMessageAt(...input);
      await script.duringWindowLookup?.();
      return last;
    },
  });
  const directory = createSenderDirectory(ingestDb);
  const route = createRouteInbound({
    directory: tracked("directory", {
      ...directory,
      async findMemberships(candidates: Parameters<typeof directory.findMemberships>[0]) {
        const found = await directory.findMemberships(candidates);
        await script.afterMemberships?.();
        return found;
      },
    }),
    senderRepo: slowSenderRepo,
    conversation: tracked("conversation", {
      ...conversation,
      async decideInboundAccount(...input: Parameters<typeof conversation.decideInboundAccount>) {
        const decision = await conversation.decideInboundAccount(...input);
        await script.afterDecision?.();
        return decision;
      },
      async hasPendingQuestion(input: Parameters<typeof conversation.hasPendingQuestion>[0]) {
        const pending = await conversation.hasPendingQuestion(input);
        await script.afterPendingCheck?.();
        return pending;
      },
      async closeAnsweredChoice(input: Parameters<typeof conversation.closeAnsweredChoice>[0]) {
        if (failClose) {
          failClose = false;
          throw new Error("queda antes de fechar a pergunta");
        }
        return conversation.closeAnsweredChoice(input);
      },
    }),
    sender,
    clock,
    handlers,
    supportContact: "suporte@exemplo.com.br",
    logger,
    usageGuard: {
      store: createUsageGuardStore(appDb),
      limits: {
        ...DEFAULT_USAGE_LIMITS,
        get messagesPerUserPerHour() {
          return script.limit ?? DEFAULT_USAGE_LIMITS.messagesPerUserPerHour;
        },
      },
    },
  });
  const processing = createInboundProcessingRepo(ingestDb);
  let failMark = script.failMark;
  const deliveredNotice = createDeliveredNoticeCheck(ingestDb, appDb);
  const processInbound = createProcessInbound({
    repo: {
      ...processing,
      async markProcessed(id) {
        if (failMark) {
          failMark = false;
          throw new Error("queda depois do commit");
        }
        return processing.markProcessed(id);
      },
    },
    route,
    logger,
    onlyDiscardNotice: async (id) => {
      const delivered = await deliveredNotice(id);
      return delivered !== null && onlyDiscardNotice(delivered);
    },
    onFinalFailure: createFailureNotifier({
      sender,
      senderRepo: slowSenderRepo,
      clock,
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

    return { id, run, waMessageId: message.waMessageId };
  }
  const waId = (script.phone ?? DEV_PHONES.twoRestaurants).slice(1);
  const document = (filename = "contas.csv", mimeType = "text/csv", replyTo?: string) => {
    const payload = buildMediaWebhookPayload({
      waId,
      waMessageId: uuidv7(),
      kind: "document",
      filename,
      mimeType,
      mediaId: "media-1",
      sentAt: clock.now(),
    }) as Parameters<typeof quote>[0];
    quote(payload, replyTo);
    return receive(payload);
  };
  const say = (text: string, replyToWaMessageId?: string) =>
    receive(
      buildTextWebhookPayload({
        waId,
        waMessageId: uuidv7(),
        text,
        replyToWaMessageId,
        sentAt: clock.now(),
      }),
    );
  const media = (kind: "audio" | "image", replyTo?: string, caption?: string) => {
    const payload = buildMediaWebhookPayload({
      ...(caption ? { caption } : {}),
      waId,
      waMessageId: uuidv7(),
      kind,
      mediaId: "media-2",
      mimeType: kind === "audio" ? "audio/ogg" : "image/jpeg",
      sentAt: clock.now(),
    }) as Parameters<typeof quote>[0];
    quote(payload, replyTo);
    return receive(payload);
  };
  const selfReply = (text: string) => {
    const waMessageId = uuidv7();
    return receive(
      buildTextWebhookPayload({
        waId,
        waMessageId,
        text,
        replyToWaMessageId: waMessageId,
        sentAt: clock.now(),
      }),
    );
  };
  return {
    selfReply,
    document,
    say,
    media,
    jobs,
    downloads,
    extractor,
    interpreter,
    corrector,
    transcriber,
    categorizer,
    failNextSend,
    attempts,
    steps,
    /** A mesma mensagem consumida por este mundo (outro worker). */
    rerun: (msg: { id: string; waMessageId: string }, retryCount: number) =>
      processInbound(
        { inboundMessageId: msg.id, waMessageId: msg.waMessageId },
        { retryCount, retryLimit: 5 },
      ),
  };
}

/** O construtor de mídia não aceita reply: a citação vai no `context`, como no webhook. */
function quote(
  payload: { entry: { changes: { value: { messages: { context?: { id: string } }[] } }[] }[] },
  replyTo: string | undefined,
) {
  const message = payload.entry[0]?.changes[0]?.value.messages[0];
  if (replyTo && message) message.context = { id: replyTo };
}

const trialNotice = "O período de teste terminou. Peça ao responsável para escolher um plano.";
async function expire() {
  await db.admin.query(
    "update tenants set trial_started_at=now()-interval '32 days', trial_ends_at=now()-interval '1 day' where id=$1",
    [DEMO],
  );
}
async function state(id: string) {
  return (
    await db.admin.query(
      "select status,tenant_id,write_blocked,raw #>> '{message,document,id}' as original,media_key from inbound_messages where id=$1",
      [id],
    )
  ).rows[0];
}
async function replies(id: string) {
  return (
    await db.admin.query(
      "select purpose,text from outbound_messages where inbound_message_id=$1 order by created_at",
      [id],
    )
  ).rows;
}

it("E14b-7: planilha da empresa bloqueada não chega à análise nem cai no outro vínculo", async () => {
  await expire();
  const w = world();
  const msg = await w.document();
  expect(await msg.run(0)).toBe("processed");
  expect({
    downloads: w.downloads,
    jobs: w.jobs,
    imports: (await db.admin.query("select id from imports")).rows,
  }).toEqual({ downloads: [], jobs: [], imports: [] });
  expect(await state(msg.id)).toMatchObject({
    status: "processed",
    tenant_id: DEMO,
    write_blocked: true,
    original: "media-1",
    media_key: null,
  });
  expect(await replies(msg.id)).toEqual([{ purpose: "notice", text: trialNotice }]);
});
const expense = { result: register([extracted({ supplier_hint: "Fornecedor Novo" })]) };
const activate = () =>
  db.admin.query(
    "update tenants set status='active', trial_ends_at=now()+interval '5 days' where id=$1",
    [DEMO],
  );
const preferB = () =>
  db.admin.query("update memberships set preferred_at=now() where tenant_id=$1", [DEMO_2]);
const revoke = () =>
  db.admin.query(
    "update memberships set status='deactivated',deactivated_at=now() where tenant_id=$1 and user_id=(select id from users where phone_e164=$2)",
    [DEMO, DEV_PHONES.twoRestaurants],
  );
async function effects() {
  return (
    await db.admin.query(
      `select (select count(*)::int from entries) entries,(select count(*)::int from suppliers where name='Fornecedor Novo') suppliers,(select count(*)::int from entry_versions) versions,(select count(*)::int from pending_questions where draft->>'kind' is distinct from 'query_delivery') pending,(select count(*)::int from ai_usage) usage`,
    )
  ).rows[0];
}
it("mantém a empresa da chegada após troca de preferência e o impedimento após reativação", async () => {
  await expire();
  const w = world({ extractions: [expense, expense] });
  const old = await w.say("paguei camarão");
  await preferB();
  await activate();
  await old.run(0);
  expect(await state(old.id)).toMatchObject({ tenant_id: DEMO, write_blocked: true });
  expect(await replies(old.id)).toEqual([{ purpose: "notice", text: trialNotice }]);
  expect(await effects()).toMatchObject({
    entries: 0,
    versions: 0,
    pending: 0,
    suppliers: 0,
    usage: 1,
  });
  expect(await old.run(1)).toBe("skipped");
  const fresh = await w.say("paguei camarão no Restaurante Demo");
  await fresh.run(0);
  expect(await state(fresh.id)).toMatchObject({ tenant_id: DEMO, write_blocked: false });
  expect(await effects()).toMatchObject({ entries: 1, versions: 1 });
});
it("vínculo desativado antes do claim não transfere opt-in ou lançamento", async () => {
  const w = world({ extractions: [expense] });
  const old = await w.say("paguei camarão");
  await revoke();
  await old.run(0);
  expect(await state(old.id)).toMatchObject({ write_blocked: true, status: "processed" });
  expect((await db.admin.query("select id from whatsapp_opt_ins")).rows).toEqual([]);
  expect(await effects()).toMatchObject({ entries: 0, usage: 0 });
});
it("mídias bloqueadas preservam a referência sem baixar e áudio orienta a consulta por texto", async () => {
  await expire();
  const w = world();
  for (const msg of [
    await w.media("audio"),
    await w.media("image"),
    await w.document("nota.xml", "text/xml"),
    await w.document(
      "contas.xlsx",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ),
    await w.document("contas.ofx", "application/x-ofx"),
  ]) {
    await msg.run(0);
    expect((await replies(msg.id))[0].text).toContain(trialNotice);
  }
  expect(w.downloads).toEqual([]);
  expect(w.jobs).toEqual([]);
  expect(
    (await db.admin.query("select text from outbound_messages where text ilike '%por texto%'"))
      .rowCount,
  ).toBe(1);
});
it("repete só o aviso pendente, inclusive depois de reativar", async () => {
  await expire();
  const w = world({ extractions: [expense], failFirst: true });
  const old = await w.say("paguei camarão");
  await expect(old.run(0)).rejects.toThrow();
  await activate();
  await old.run(1);
  expect(await effects()).toMatchObject({ entries: 0, usage: 1 });
  expect(await replies(old.id)).toEqual([{ purpose: "notice", text: trialNotice }]);
});
it("depois do commit só entrega a confirmação pendente mesmo se a conta vencer", async () => {
  const w = world({ extractions: [expense], failFirst: true });
  const old = await w.say("paguei camarão");
  await expect(old.run(0)).rejects.toThrow();
  await expire();
  await old.run(1);
  expect(await effects()).toMatchObject({ entries: 1, versions: 1, usage: 1 });
  expect(await replies(old.id)).toEqual([expect.objectContaining({ purpose: "confirmation" })]);
});
it("a conta que vence durante a extração não grava nem fornecedor e preserva medição", async () => {
  const w = world({ extractions: [expense], afterExtraction: expire });
  const msg = await w.say("paguei camarão");
  await msg.run(0);
  expect(await state(msg.id)).toMatchObject({ write_blocked: true, status: "processed" });
  expect(await effects()).toMatchObject({
    entries: 0,
    versions: 0,
    suppliers: 0,
    pending: 0,
    usage: 1,
  });
  expect(await replies(msg.id)).toEqual([{ purpose: "notice", text: trialNotice }]);
});
it("recusa a criação do lote se o autor perder o vínculo após o download", async () => {
  const w = world({
    afterDownload: async () => {
      await revoke();
    },
  });
  const msg = await w.document();
  await msg.run(0);
  expect(w.downloads).toHaveLength(1);
  expect(w.jobs).toEqual([]);
  expect((await db.admin.query("select id from imports")).rowCount).toBe(0);
  expect(await state(msg.id)).toMatchObject({ write_blocked: true, status: "processed" });
});
it("mantém consultas com cota e uso de IA sem permitir escritas ou pergunta de lançamento", async () => {
  await expire();
  const w = world({
    extractions: [{ result: queryIntent }, expense],
    queries: [{ result: { kind: "query", query: summary("today") } }],
  });
  for (const text of [
    "resumo hoje",
    "quanto vendi?",
    "paguei camarão",
    "desfazer",
    "ajuda",
    "suporte",
  ]) {
    const msg = await w.say(text);
    await msg.run(0);
  }
  expect(
    (await db.admin.query("select purpose from outbound_messages order by created_at")).rows.map(
      (row) => row.purpose,
    ),
  ).toEqual(["report", "report", "notice", "notice", "help", "help"]);
  expect((await db.admin.query("select id from whatsapp_queries")).rowCount).toBe(2);
  expect(await effects()).toMatchObject({ usage: 3, pending: 0, entries: 0 });
});

it("F10 entrega só o aviso quando o transporte esgota as tentativas após a recusa", async () => {
  await expire();
  const w = world({ extractions: [expense], failFirst: true });
  const msg = await w.say("paguei camarão");
  await expect(msg.run(5)).rejects.toThrow();
  expect(await replies(msg.id)).toEqual([]);
  expect(
    (
      await db.admin.query("select error,status,write_blocked from inbound_messages where id=$1", [
        msg.id,
      ])
    ).rows,
  ).toEqual([{ status: "failed", write_blocked: true, error: "InboundTrial" }]);
  await activate();
  const admin = createMessageReprocessAdmin({
    internal: createDatabase(db.internal),
    ingest: createDatabase(db.ingest),
    app: createDatabase(db.app),
  });
  const actor = (
    await db.admin.query("select id from users where phone_e164=$1", [DEV_PHONES.owner])
  ).rows[0].id;
  expect((await admin.requeueFailed(msg.id, actor)).kind).toBe("requeued");
  await msg.run(0);
  expect((await admin.requeueFailed(msg.id, actor)).kind).toBe("not_failed");
  expect(await replies(msg.id)).toEqual([{ purpose: "notice", text: trialNotice }]);
  expect(await effects()).toMatchObject({ entries: 0, usage: 1 });
});
it("não revela o relatório quando o vínculo cai durante a interpretação", async () => {
  const w = world({
    extractions: [{ result: queryIntent }],
    queries: [{ result: { kind: "query", query: summary() } }],
    afterQuery: async () => {
      await revoke();
    },
  });
  const msg = await w.say("quanto vendi?");
  await msg.run(0);
  expect(await replies(msg.id)).not.toContainEqual(expect.objectContaining({ purpose: "report" }));
  expect(await effects()).toMatchObject({ entries: 0, usage: 2 });
  expect((await db.admin.query("select id from whatsapp_queries")).rowCount).toBe(0);
});
it("a pergunta de consulta fecha no interpretador e a de lançamento fica aberta após a recusa", async () => {
  const w = world({
    extractions: [
      { result: queryIntent },
      { result: register([extracted({ total_cents: null, missing_fields: ["amount"] })]) },
      { result: queryIntent },
      expense,
    ],
    queries: [
      { result: { kind: "ask", question: "Qual mês?" } },
      { result: { kind: "query", query: summary() } },
      { result: { kind: "query", query: summary() } },
    ],
  });
  await expire();
  const query = await w.say("quanto vendi?");
  await query.run(0);
  const answer = await w.say("agora");
  await answer.run(0);
  expect((await replies(answer.id))[0].purpose).toBe("report");
  await activate();
  const entry = await w.say("paguei camarão");
  await entry.run(0);
  await expire();
  const freeQuery = await w.say("quanto gastei este mês?");
  await freeQuery.run(0);
  expect((await replies(freeQuery.id))[0].purpose).toBe("report");
  const blocked = await w.say("350");
  await blocked.run(0);
  expect(await replies(blocked.id)).toEqual([{ purpose: "notice", text: trialNotice }]);
  expect(
    (
      await db.admin.query(
        "select status from pending_questions where draft->>'kind' is distinct from 'query_delivery' order by created_at",
      )
    ).rows,
  ).toEqual([{ status: "answered" }, { status: "open" }]);
});
it("cancelamento recusa consulta e lançamento sem IA nem detalhe comercial", async () => {
  await db.admin.query("update tenants set status='canceled' where id=$1", [DEMO]);
  const w = world();
  for (const text of ["resumo hoje", "paguei camarão"]) {
    const msg = await w.say(text);
    await msg.run(0);
    expect(await replies(msg.id)).toEqual([
      { purpose: "notice", text: "Não foi possível registrar pela conta no momento." },
    ]);
  }
  expect(await effects()).toMatchObject({ entries: 0, usage: 0 });
});
it("reply de correção continua na origem depois de escolher a outra empresa", async () => {
  const w = world({ extractions: [expense] });
  const original = await w.say("paguei camarão");
  await original.run(0);
  const reply = (
    await db.admin.query(
      "select wa_message_id from outbound_messages where inbound_message_id=$1",
      [original.id],
    )
  ).rows[0].wa_message_id;
  await preferB();
  await expire();
  const correction = await w.say("era 50", reply);
  await correction.run(0);
  expect(await state(correction.id)).toMatchObject({ tenant_id: DEMO, write_blocked: true });
  expect(await replies(correction.id)).toEqual([{ purpose: "notice", text: trialNotice }]);
  expect(await effects()).toMatchObject({ entries: 1, versions: 1, usage: 1 });
});
it.each(["relógio", "vínculo", "gravação"])(
  "revalida %s depois da espera pela trava na gravação",
  async (kind) => {
    const blocker = await db.admin.connect();
    const {
      rows: [{ pid }],
    } = await blocker.query("select pg_backend_pid() pid");
    const wait = async () => {
      await blocker.query("begin");
      if (kind === "gravação") await blocker.query("lock table suppliers in share mode");
      else await blocker.query("select 1 from subscriptions where tenant_id=$1 for update", [DEMO]);
    };
    await db.admin.query("update tenants set trial_ends_at=now()+interval '1 hour'");
    let now = new Date();
    const w = world({
      extractions: [expense],
      now: () => now,
      ...(kind !== "vínculo" ? { afterExtraction: wait } : { afterDownload: wait }),
    });
    const msg = kind !== "vínculo" ? await w.say("paguei camarão") : await w.document();
    try {
      const running = msg.run(0);

      await expect
        .poll(
          async () =>
            (
              await db.admin.query(
                "select 1 from pg_stat_activity a where datname=current_database() and wait_event_type='Lock' and query like $1 and $2=any(pg_blocking_pids(a.pid))",
                [kind === "gravação" ? "%insert into%suppliers%" : "%subscriptions%", pid],
              )
            ).rowCount,
        )
        .toBe(1);
      if (kind !== "vínculo") now = new Date(now.getTime() + 2 * 3600000);
      else
        await blocker.query(
          "update memberships set status='deactivated' where tenant_id=$1 and user_id=(select id from users where phone_e164=$2)",
          [DEMO, DEV_PHONES.twoRestaurants],
        );
      await blocker.query("commit");
      expect(await running).toBe("processed");
      expect(await state(msg.id)).toMatchObject({ write_blocked: true, status: "processed" });
      expect(await effects()).toMatchObject({
        entries: 0,
        versions: 0,
        suppliers: 0,
        usage: kind !== "vínculo" ? 1 : 0,
      });
      if (kind !== "vínculo")
        expect(await replies(msg.id)).toEqual([{ purpose: "notice", text: trialNotice }]);
      expect(w.jobs).toEqual([]);
      expect((await db.admin.query("select id from imports")).rowCount).toBe(0);
    } finally {
      await blocker.query("rollback");
      blocker.release();
    }
  },
);
it("escolha de empresa sobrevive ao envio que falhou na outra preferência", async () => {
  const w = world();
  const choice = await w.say("trocar empresa");
  await choice.run(0);
  const retry = world({ failFirst: true });
  const answer = await retry.say("2");
  await expect(answer.run(0)).rejects.toThrow();
  await answer.run(1);
  expect(await state(answer.id)).toMatchObject({ tenant_id: DEMO, status: "processed" });
  expect((await replies(answer.id))[0].text).toContain("Restaurante Demo 2");
  expect(
    (await db.admin.query("select status from pending_questions where kind='choice'")).rows,
  ).toEqual([{ status: "answered" }]);
});
it("uma tentativa bloqueada não apaga uma escolha nem promete registrar", async () => {
  await expire();
  const w = world({ extractions: [expense] });
  const choice = await w.say("trocar empresa");
  await choice.run(0);
  const msg = await w.say("paguei camarão");
  await msg.run(0);
  expect(await replies(msg.id)).toEqual([{ purpose: "notice", text: trialNotice }]);
  expect((await db.admin.query("select status from pending_questions")).rows).toEqual([
    { status: "open" },
  ]);
});
it("deduplica o aviso já aceito, mesmo após reabrir o job", async () => {
  await expire();
  const w = world({ extractions: [expense] });
  const msg = await w.say("paguei camarão");
  await msg.run(0);
  await db.admin.query(
    "update inbound_messages set status='processing',error='InboundTrial' where id=$1",
    [msg.id],
  );
  await msg.run(1);
  expect(await replies(msg.id)).toEqual([{ purpose: "notice", text: trialNotice }]);
  expect(await effects()).toMatchObject({ usage: 1, entries: 0 });
});
it("somente leitura não substitui pergunta de lançamento ao pedir troca de contexto", async () => {
  const w = world({
    extractions: [
      { result: register([extracted({ total_cents: null, missing_fields: ["amount"] })]) },
    ],
  });
  const original = await w.say("paguei camarão");
  await original.run(0);
  await expire();
  const command = await w.say("trocar empresa");
  await command.run(0);
  expect(
    (
      await db.admin.query(
        "select inbound_message_id,status from pending_questions where draft->>'kind' is distinct from 'correction_delivery'",
      )
    ).rows,
  ).toEqual([{ inbound_message_id: original.id, status: "open" }]);
});
it("desfazer concluído não atinge outro lançamento ao repetir o envio", async () => {
  const w = world({ extractions: [expense, expense] });
  for (const text of ["camarão", "gás"]) {
    const msg = await w.say(text);
    await msg.run(0);
  }
  const undo = await world({ failFirst: true }).say("desfazer");
  await expect(undo.run(0)).rejects.toThrow();
  await undo.run(1);
  expect((await db.admin.query("select id from entries where deleted_at is null")).rowCount).toBe(
    1,
  );
  expect(await effects()).toMatchObject({ entries: 2, versions: 3 });
  expect(await replies(undo.id)).toHaveLength(1);
});
it("contratação ainda sem commit na chegada não promove mensagem antiga, só a nova", async () => {
  await expire();
  const blocker = await db.admin.connect();
  try {
    await blocker.query("begin");
    await blocker.query(
      "update subscriptions set billing_kind='contract',billing_cycle='monthly',contracted_units=2,subscription_ref='sub-test' where tenant_id=$1",
      [DEMO],
    );
    await blocker.query("update tenants set plan='essential' where id=$1", [DEMO]);
    const w = world({ extractions: [expense, expense] });
    const old = await w.say("camarão");
    await blocker.query("commit");
    await old.run(0);
    expect(await replies(old.id)).toEqual([{ purpose: "notice", text: trialNotice }]);
    const fresh = await w.say("gás");
    await fresh.run(0);
    expect((await db.admin.query("select inbound_message_id from entries")).rows).toEqual([
      { inbound_message_id: fresh.id },
    ]);
  } finally {
    await blocker.query("rollback");
    blocker.release();
    await db.admin.query(
      "update subscriptions set billing_kind='trial',billing_cycle=null,contracted_units=null,subscription_ref=null where tenant_id=$1",
      [DEMO],
    );
    await db.admin.query("update tenants set plan='trial' where id=$1", [DEMO]);
  }
});

async function reprocess(id: string) {
  const admin = createMessageReprocessAdmin({
    internal: createDatabase(db.internal),
    ingest: createDatabase(db.ingest),
    app: createDatabase(db.app),
  });
  const actor = (
    await db.admin.query("select id from users where phone_e164=$1", [DEV_PHONES.owner])
  ).rows[0].id;
  return admin.requeueFailed(id, actor);
}
async function requeue(id: string) {
  expect((await reprocess(id)).kind).toBe("requeued");
}
async function outboundId(id: string) {
  return (
    await db.admin.query(
      "select wa_message_id from outbound_messages where inbound_message_id=$1",
      [id],
    )
  ).rows[0].wa_message_id as string;
}
it.each(["InboundUndo", "InboundEdit", "InboundTrial"])(
  "F10 preserva %s se o último markProcessed falhar após a entrega",
  async (code) => {
    const w = world({ extractions: [expense, expense] });
    const first = await w.say("camarão");
    await first.run(0);
    const second = await w.say("gás");
    await second.run(0);
    if (code === "InboundTrial") await expire();
    const retry = world({
      failMark: true,
      extractions: [expense],
      corrections: [
        {
          intent: "correct",
          targets: [],
          changes: {
            description: null,
            occurred_on: null,
            quantity: null,
            quantity_unit: null,
            total_cents: 40000,
            category_hint: null,
            payment_method_hint: null,
            sales_channel_hint: null,
          },
          question: null,
        },
      ],
    });
    const command = await retry.say(
      code === "InboundUndo" ? "desfazer" : code === "InboundEdit" ? "foi 400" : "mais camarão",
      code === "InboundEdit" ? await outboundId(first.id) : undefined,
    );
    await expect(command.run(5)).rejects.toThrow("queda depois do commit");
    expect(
      (await db.admin.query("select status,error from inbound_messages where id=$1", [command.id]))
        .rows,
    ).toEqual([{ status: "failed", error: code }]);
    const before = await effects();
    expect(await replies(command.id)).toHaveLength(1);
    await activate();
    await requeue(command.id);
    await command.run(0);
    expect(await effects()).toEqual(before);
    expect(await replies(command.id)).toHaveLength(1);
    expect((await db.admin.query("select id from entries where deleted_at is null")).rowCount).toBe(
      code === "InboundUndo" ? 1 : 2,
    );
  },
);
it("F10 não concede consulta nem opt-in depois da recusa por vínculo perdido", async () => {
  const w = world({ failFirst: true });
  const msg = await w.say("resumo hoje");
  await revoke();
  await expect(msg.run(5)).rejects.toThrow();
  expect(
    (await db.admin.query("select status,error from inbound_messages where id=$1", [msg.id])).rows,
  ).toEqual([{ status: "failed", error: "InboundUnknown" }]);
  expect(await replies(msg.id)).toEqual([]);
  await db.admin.query(
    "update memberships set status='active',deactivated_at=null where user_id=(select id from users where phone_e164=$1)",
    [DEV_PHONES.twoRestaurants],
  );
  await requeue(msg.id);
  await msg.run(0);
  expect(await state(msg.id)).toMatchObject({
    status: "processed",
    tenant_id: null,
    write_blocked: true,
  });
  expect(await replies(msg.id)).toEqual([
    { purpose: "notice", text: expect.stringContaining("Não encontrei este número") },
  ]);
  expect(
    (
      await db.admin.query(
        "select id from whatsapp_queries union all select id from whatsapp_opt_ins union all select id from ai_usage",
      )
    ).rows,
  ).toEqual([]);
});
it.each(["folha", "reclassificada"])(
  "confirmação de %s não revela dados após revogar VER_FOLHA",
  async (kind) => {
    await db.admin.query(
      `update memberships set permissions='["VER_FOLHA"]'::jsonb where tenant_id=$1 and role='manager'`,
      [DEMO],
    );
    const w = world({
      phone: DEV_PHONES.manager,
      failFirst: true,
      extractions: [
        {
          result: register([
            extracted({ description: "Folha restrita", category_hint: "Salários" }),
          ]),
        },
      ],
    });
    const msg = await w.say("paguei salário");
    await expect(msg.run(0)).rejects.toThrow();
    expect(await effects()).toMatchObject({ entries: 1, versions: 1 });
    await db.admin.query(
      "update memberships set permissions='[]'::jsonb where tenant_id=$1 and role='manager'",
      [DEMO],
    );
    if (kind === "reclassificada")
      await db.admin.query("update entries set category_id=null where inbound_message_id=$1", [
        msg.id,
      ]);
    await msg.run(1);
    expect(await replies(msg.id)).toEqual([]);
    expect(await effects()).toMatchObject({ entries: 1, versions: 1, usage: 1 });
  },
);
it("RF17.R1: reply à ajuda de A aceita citação inequívoca de B na chegada", async () => {
  const w = world({ extractions: [expense] });
  const help = await w.say("ajuda");
  await help.run(0);
  expect(await state(help.id)).toMatchObject({ tenant_id: DEMO });
  const msg = await w.say("paguei camarão no Restaurante Demo 2", await outboundId(help.id));
  await msg.run(0);
  expect(await state(msg.id)).toMatchObject({ tenant_id: DEMO_2 });
  expect((await db.admin.query("select tenant_id from entries")).rows).toEqual([
    { tenant_id: DEMO_2 },
  ]);
});
it.each(["ativa", "vencida"])(
  "fila caiu após criar lote, conta %s na retentativa",
  async (kind) => {
    let now = new Date();
    const w = world({ failQueue: true, now: () => now });
    const msg = await w.document();
    await expect(msg.run(0)).rejects.toThrow("fila indisponível");
    const batches = async () =>
      (
        await db.admin.query(
          "select id,status,version,error_code from imports where inbound_message_id=$1",
          [msg.id],
        )
      ).rows;
    const [batch] = await batches();
    expect(batch).toMatchObject({ status: "analyzing", version: 1 });
    if (kind === "vencida") now = new Date(now.getTime() + 3 * 86400000);
    await msg.run(1);
    if (kind === "vencida") {
      expect(await batches()).toEqual([
        { id: batch.id, status: "failed", version: 2, error_code: "not_allowed" },
      ]);
      expect(await replies(msg.id)).toEqual([]);
      expect(w.attempts).toEqual([]);
      expect(await state(msg.id)).toMatchObject({ write_blocked: true, status: "processed" });
      await activate();
      expect(await msg.run(2)).toBe("skipped");
      expect(w.jobs).toEqual([]);
    } else {
      expect(await batches()).toEqual([batch]);
      expect(w.jobs).toEqual(["analyze-import"]);
    }
    expect(w.downloads).toEqual(["media-1"]);
    expect(await effects()).toMatchObject({ entries: 0 });
  },
);
it("vencimento durante a extração não promete registro nem descarta a escolha", async () => {
  const w = world({
    extractions: [expense],
    afterExtraction: async () => {
      await expire();
    },
  });
  const choice = await w.say("trocar empresa");
  await choice.run(0);
  const msg = await w.say("paguei camarão");
  await msg.run(0);
  expect(await replies(msg.id)).toEqual([{ purpose: "notice", text: trialNotice }]);
  expect(
    (await db.admin.query("select inbound_message_id,status from pending_questions")).rows,
  ).toEqual([{ inbound_message_id: choice.id, status: "open" }]);
  expect(await effects()).toMatchObject({ entries: 0, usage: 1 });
});
it("RF21.R2 limita os avisos de mídia bloqueada sem download", async () => {
  await expire();
  const w = world({ limit: 1 });
  const first = await w.document();
  await first.run(0);
  const second = await w.media("audio");
  await second.run(0);
  const third = await w.media("image");
  await third.run(0);
  expect(await replies(first.id)).toEqual([{ purpose: "notice", text: trialNotice }]);
  expect(await replies(second.id)).toEqual([
    {
      purpose: "notice",
      text: "Recebi muitas mensagens seguidas. Aguarde alguns minutos e tente de novo.",
    },
  ]);
  expect(await replies(third.id)).toEqual([]);
  expect(w.downloads).toEqual([]);
});
it("retoma a entrega da própria lista após falha de envio sem criar outra escolha", async () => {
  const w = world({ failFirst: true });
  const msg = await w.say("trocar empresa");
  await expect(msg.run(0)).rejects.toThrow();
  const list = async () =>
    (await db.admin.query("select id,question,status from pending_questions")).rows;
  const before = await list();
  expect(before).toHaveLength(1);
  await msg.run(1);
  await db.admin.query("update inbound_messages set status='processing' where id=$1", [msg.id]);
  await msg.run(2);
  expect(await replies(msg.id)).toEqual([{ purpose: "question", text: before[0].question }]);
  expect(await list()).toEqual(before);
  expect(
    (
      await db.admin.query(
        "select id from memberships where preferred_at is not null and user_id=(select id from users where phone_e164=$1)",
        [DEV_PHONES.twoRestaurants],
      )
    ).rows,
  ).toEqual([]);
});
it("RF37 no D90 do cancelamento do dono mantém ajuda e suporte sem consulta pelo canal", async () => {
  await db.admin.query("update tenants set status='canceled' where id=$1", [DEMO]);
  const canceled = await db.admin.query(
    "update subscriptions set canceled_at=now()-interval '90 days',cancellation_id=$2,canceled_by=(select m.user_id from memberships m join users u on u.id=m.user_id where u.phone_e164=$3 and m.tenant_id=$1 and m.role='owner'),cancellation_reason='other' where tenant_id=$1 returning canceled_by",
    [DEMO, uuidv7(), DEV_PHONES.twoRestaurants],
  );
  expect(canceled.rows).toEqual([{ canceled_by: expect.any(String) }]);
  try {
    const w = world();
    for (const text of ["ajuda", "suporte", "resumo hoje", "paguei camarão"]) {
      const msg = await w.say(text);
      await msg.run(0);
      expect(await replies(msg.id)).toEqual(
        text === "ajuda" || text === "suporte"
          ? [{ purpose: "help", text: expect.any(String) }]
          : [{ purpose: "notice", text: "Não foi possível registrar pela conta no momento." }],
      );
    }
    expect(await effects()).toMatchObject({ entries: 0, usage: 0 });
  } finally {
    await db.admin.query(
      "update subscriptions set canceled_at=null,cancellation_id=null,canceled_by=null,cancellation_reason=null where tenant_id=$1",
      [DEMO],
    );
  }
});
it.each(["vínculo", "última unidade"])(
  "lote sem fila é encerrado após perder %s antes da retentativa",
  async (kind) => {
    const w = world({
      failQueue: true,
      phone: kind === "vínculo" ? DEV_PHONES.twoRestaurants : DEV_PHONES.manager,
    });
    const batches = async () =>
      (
        await db.admin.query(
          "select id,tenant_id,inbound_message_id,status,version,error_code from imports",
        )
      ).rows;
    const removed: unknown[] = [];
    const removeUnits = async (name: string) => {
      const access = await db.admin.query(
        "delete from membership_units mu using memberships m, units u where mu.membership_id=m.id and mu.unit_id=u.id and m.tenant_id=$1 and m.role='manager' and u.name=$2 returning mu.*",
        [DEMO, name],
      );
      removed.push(...access.rows);
      expect(access.rowCount).toBe(1);
    };
    try {
      if (kind === "última unidade") await removeUnits("Praia");
      const msg = await w.document();
      await expect(msg.run(0)).rejects.toThrow("fila indisponível");
      const [batch] = await batches();
      expect(batch).toMatchObject({
        tenant_id: DEMO,
        inbound_message_id: msg.id,
        status: "analyzing",
        version: 1,
      });
      if (kind === "vínculo") {
        await revoke();
        await preferB();
      } else await removeUnits("Matriz");
      // Um opt-in já registrado no ingresso inicial não pode mascarar uma nova gravação.
      await db.admin.query("delete from whatsapp_opt_ins where inbound_message_id=$1", [msg.id]);
      await msg.run(1);
      expect(await state(msg.id)).toMatchObject({
        status: "processed",
        tenant_id: DEMO,
        write_blocked: true,
        original: "media-1",
      });
      expect(await replies(msg.id)).toEqual([
        { purpose: "notice", text: expect.stringContaining("Não encontrei este número") },
      ]);
      expect(w.downloads).toEqual(["media-1"]);
      expect(w.jobs).toEqual([]);
      expect(
        (
          await db.admin.query(
            "select id from whatsapp_opt_ins union all select id from entries union all select id from ai_usage",
          )
        ).rows,
      ).toEqual([]);
      expect(await batches()).toEqual([
        { ...batch, status: "failed", version: 2, error_code: "not_allowed" },
      ]);
    } finally {
      if (removed.length)
        await db.admin.query(
          "insert into membership_units select * from json_populate_recordset(null::membership_units,$1::json)",
          [JSON.stringify(removed)],
        );
    }
  },
);
const limitQueries = (queries: number) =>
  db.admin.query(
    `insert into tenant_limit_overrides (id, tenant_id, whatsapp_queries_per_month, updated_by)
     select $1, $2, $3, id from users where phone_e164=$4`,
    [uuidv7(), DEMO, queries, DEV_PHONES.owner],
  );
const counts = async () =>
  (
    await db.admin.query(
      `select (select count(*)::int from whatsapp_queries) queries,(select count(*)::int from ai_usage) usage,(select count(*)::int from entries) entries,(select count(*)::int from pending_questions where status='open') open`,
    )
  ).rows[0];
it.each(["resposta curta", "atalho"])(
  "%s na última vaga só retoma a entrega do relatório já calculado",
  async (kind) => {
    await limitQueries(1);
    // O roteiro não tem segunda extração nem terceira interpretação: repetir a IA falha.
    const w = world({
      extractions: [{ result: queryIntent }],
      queries: [
        { result: { kind: "ask", question: "Qual mês?" } },
        { result: { kind: "query", query: summary() } },
      ],
    });
    if (kind === "resposta curta") await (await w.say("quanto vendi?")).run(0);
    const msg = await w.say(kind === "atalho" ? "resumo hoje" : "agora");
    w.failNextSend();
    await expect(msg.run(0)).rejects.toThrow();
    const before = await counts();
    // A vaga fica reservada; a consulta só é cobrada quando o relatório sai.
    expect(before).toMatchObject({ queries: 0, entries: 0, open: 0 });
    expect(await occupied()).toBe(1);
    await msg.run(1);
    expect(await replies(msg.id)).toEqual([expect.objectContaining({ purpose: "report" })]);
    expect(await counts()).toEqual({ ...before, queries: 1 });
    expect(await occupied()).toBe(1);
    expect(await state(msg.id)).toMatchObject({ status: "processed" });
  },
);
it("a retomada da consulta recalcula sob a permissão de folha atual", async () => {
  await db.admin.query(
    `update memberships set permissions='["VER_FOLHA"]'::jsonb where tenant_id=$1 and role='manager'`,
    [DEMO],
  );
  const w = world({
    phone: DEV_PHONES.manager,
    extractions: [
      {
        result: register([
          extracted({
            description: "Folha restrita",
            category_hint: "Salários",
            total_cents: 123400,
          }),
          extracted(),
        ]),
      },
    ],
  });
  await (await w.say("paguei salário e camarão")).run(0);
  const msg = await w.say("resumo mês");
  w.failNextSend();
  await expect(msg.run(0)).rejects.toThrow();
  await db.admin.query(
    "update memberships set permissions='[]'::jsonb where tenant_id=$1 and role='manager'",
    [DEMO],
  );
  await expire();
  await msg.run(1);
  const [report] = await replies(msg.id);
  expect(report).toMatchObject({ purpose: "report" });
  expect(report.text).toContain("Não inclui valores restritos.");
  expect(report.text).toContain("450,00");
  expect(report.text).not.toMatch(/1\.234,00|1\.684,00/);
  expect(await counts()).toMatchObject({ queries: 1, entries: 2 });
});

/** Se a resposta for reencaminhada como lançamento, a segunda extração grava este. */
const wouldBeEntry = { result: register([extracted()]) };
const askThenSummary = () => [
  { result: { kind: "ask" as const, question: "Qual período?" } },
  { result: { kind: "query" as const, query: summary() } },
];
async function openQueryQuestion(phone: string = DEV_PHONES.twoRestaurants) {
  const w = world({
    phone,
    extractions: [{ result: queryIntent }, wouldBeEntry],
    queries: askThenSummary(),
  });
  await (await w.say("quanto vendi?")).run(0);
  return w;
}
const noticeText = async (id: string) => {
  const sent = await replies(id);
  expect(sent).toEqual([{ purpose: "notice", text: expect.any(String) }]);
  return sent[0].text as string;
};

it.each(["ativa", "somente leitura"])(
  "aviso de cota que falhou na conta %s não vira lançamento na retentativa",
  async (kind) => {
    await limitQueries(1);
    const w = await openQueryQuestion();
    await (await w.say("resumo hoje")).run(0);
    if (kind === "somente leitura") await expire();
    const answer = await w.say("camarão 450");
    w.failNextSend();
    await expect(answer.run(0)).rejects.toThrow();
    const before = await counts();
    await answer.run(1);
    expect(await noticeText(answer.id)).toContain("consultas pelo WhatsApp deste mês acabaram");
    expect(await counts()).toEqual(before);
    expect(before).toMatchObject({ queries: 1, entries: 0, open: 0 });
    expect(w.extractor.calls).toHaveLength(1);
    expect(w.interpreter.calls).toHaveLength(1);
    await db.admin.query("update inbound_messages set status='processing' where id=$1", [
      answer.id,
    ]);
    await answer.run(2);
    expect(await noticeText(answer.id)).toContain("acabaram");
  },
);
it.each(["ativa", "somente leitura"])(
  "aviso de consulta negada que falhou na conta %s é só reenviado",
  async (kind) => {
    const w = await openQueryQuestion(DEV_PHONES.staff);
    if (kind === "somente leitura") await expire();
    const answer = await w.say("camarão 450");
    w.failNextSend();
    await expect(answer.run(0)).rejects.toThrow();
    const before = await counts();
    await answer.run(1);
    expect(await noticeText(answer.id)).toBe(NO_REPORT_ACCESS_TEXT);
    expect(await counts()).toEqual(before);
    expect(before).toMatchObject({ queries: 0, entries: 0, open: 0 });
    expect(w.extractor.calls).toHaveLength(1);
  },
);
it("cota que deixou de estar esgotada não sai desatualizada na retentativa", async () => {
  await limitQueries(0);
  const w = world({ extractions: [{ result: queryIntent }, wouldBeEntry] });
  const msg = await w.say("quanto vendi?");
  w.failNextSend();
  await expect(msg.run(0)).rejects.toThrow();
  await db.admin.query("delete from tenant_limit_overrides");
  await msg.run(1);
  expect(await noticeText(msg.id)).toBe(QUERY_RESEND_TEXT);
  expect(await counts()).toMatchObject({ queries: 0, entries: 0 });
  expect(w.extractor.calls).toHaveLength(1);
});
it("aviso de consulta retentado preserva a pergunta de lançamento", async () => {
  await limitQueries(0);
  const w = world({
    extractions: [
      { result: register([extracted({ total_cents: null, missing_fields: ["amount"] })]) },
      { result: queryIntent },
      wouldBeEntry,
    ],
  });
  const entry = await w.say("paguei camarão");
  await entry.run(0);
  const msg = await w.say("quanto vendi?");
  w.failNextSend();
  await expect(msg.run(0)).rejects.toThrow();
  await msg.run(1);
  expect(await noticeText(msg.id)).toContain("acabaram");
  expect(w.extractor.calls).toHaveLength(2);
  expect(
    (await db.admin.query("select inbound_message_id from pending_questions where status='open'"))
      .rows,
  ).toEqual([{ inbound_message_id: entry.id }]);
});
it.each(["relatório", "aviso", "pergunta vencida"])(
  "F10 reentrega a resposta de consulta (%s) sem interpretar de novo",
  async (kind) => {
    if (kind === "aviso") await limitQueries(0);
    const w = world({
      extractions: [{ result: queryIntent }, wouldBeEntry],
      queries: [
        kind === "pergunta vencida"
          ? { result: { kind: "ask", question: "Qual período?" } }
          : { result: { kind: "query", query: summary() } },
      ],
    });
    const msg = await w.say("quanto vendi?");
    w.failNextSend();
    await expect(msg.run(5)).rejects.toThrow();
    if (kind === "pergunta vencida")
      await db.admin.query("update pending_questions set expires_at=now()-interval '1 hour'");
    const before = await counts();
    await requeue(msg.id);
    await msg.run(0);
    // Relatório entregue pela F10 passa a ser cobrado, uma vez; aviso não cobra.
    expect(await counts()).toMatchObject({ queries: kind === "relatório" ? 1 : 0, entries: 0 });
    expect(before.queries).toBe(0);
    expect(w.extractor.calls).toHaveLength(1);
    const delivered = (await replies(msg.id)).filter((r) => !r.text.startsWith("Tive um problema"));
    expect(delivered).toEqual([
      {
        purpose: kind === "relatório" ? "report" : "notice",
        text: kind === "pergunta vencida" ? QUERY_RESEND_TEXT : expect.any(String),
      },
    ]);
  },
);

/** Falha definitiva de verdade: o aviso sai pelo `createFailureNotifier`, sem empresa. */
async function failureNotice() {
  const broken = world();
  const msg = await broken.say("paguei camarão");
  await expect(msg.run(5)).rejects.toThrow();
  const sent = (
    await db.admin.query(
      "select wa_message_id,tenant_id from outbound_messages where inbound_message_id=$1",
      [msg.id],
    )
  ).rows;
  expect(sent).toEqual([{ wa_message_id: expect.any(String), tenant_id: null }]);
  return { origin: msg, notice: sent[0].wa_message_id as string };
}
async function proactive(phone: string, tenantId: string | null = null) {
  const id = `dev.out.${uuidv7()}`;
  await db.admin.query(
    "insert into outbound_messages (id,tenant_id,wa_message_id,to_wa_id,purpose,text) values ($1,$2,$3,$4,'notice','Aviso do produto')",
    [uuidv7(), tenantId, id, phone.slice(1)],
  );
  return id;
}
it.each(["aviso de falha", "mensagem própria", "mensagem proativa"])(
  "RF17.R1: reply a %s segue como mensagem nova",
  async (kind) => {
    const { origin, notice } = await failureNotice();
    const target =
      kind === "aviso de falha"
        ? notice
        : kind === "mensagem própria"
          ? origin.waMessageId
          : await proactive(DEV_PHONES.twoRestaurants);
    const w = world({ extractions: [expense] });
    const msg = await w.say("paguei camarão", target);
    await msg.run(0);
    expect(await state(msg.id)).toMatchObject({ tenant_id: DEMO, write_blocked: false });
    expect(await effects()).toMatchObject({ entries: 1 });
  },
);
it("RF17.R1: em duas empresas o reply ao aviso segue a escolha da chegada e não muda no retry", async () => {
  const { notice } = await failureNotice();
  await preferB();
  const w = world({ extractions: [expense], failFirst: true });
  const msg = await w.say("paguei camarão", notice);
  await expect(msg.run(0)).rejects.toThrow();
  await db.admin.query("update memberships set preferred_at=null");
  await msg.run(1);
  expect((await db.admin.query("select tenant_id from entries")).rows).toEqual([
    { tenant_id: DEMO_2 },
  ]);
});
it.each(["aviso", "mensagem", "proativa", "inexistente"])(
  "recusa reply a %s que não é comprovadamente de quem escreve",
  async (kind) => {
    const other = world({ phone: DEV_PHONES.owner });
    const foreign = await other.say("ajuda");
    await foreign.run(0);
    const target =
      kind === "aviso"
        ? await outboundId(foreign.id)
        : kind === "mensagem"
          ? foreign.waMessageId
          : kind === "proativa"
            ? await proactive(DEV_PHONES.owner, DEMO)
            : "wamid.inexistente";
    const w = world({ extractions: [expense] });
    const msg = await w.say("paguei camarão", target);
    await msg.run(0);
    expect(await state(msg.id)).toMatchObject({ tenant_id: null, write_blocked: true });
    expect(await effects()).toMatchObject({ entries: 0, usage: 0 });
  },
);

/** Outra pessoa do Demo registra um lançamento; devolve a confirmação que só ela recebeu. */
async function foreignConfirmation() {
  const other = world({ phone: DEV_PHONES.staff, extractions: [expense] });
  const origin = await other.say("paguei camarão");
  await origin.run(0);
  return outboundId(origin.id);
}
const entryState = async () =>
  (await db.admin.query("select tenant_id,amount_cents,deleted_at,version from entries")).rows;

it.each(["correção", "desfazer"])(
  "RF17/18: %s autorizado por resposta à confirmação de outra pessoa vale na empresa dela",
  async (kind) => {
    const confirmation = await foreignConfirmation();
    await preferB();
    const w = world({
      corrections: [
        {
          intent: "correct",
          targets: [],
          changes: {
            description: null,
            occurred_on: null,
            quantity: null,
            quantity_unit: null,
            total_cents: 40000,
            category_hint: null,
            payment_method_hint: null,
            sales_channel_hint: null,
          },
          question: null,
        },
      ],
    });
    const msg = await w.say(kind === "correção" ? "foi 400" : "desfazer", confirmation);
    await msg.run(0);
    expect(await state(msg.id)).toMatchObject({ tenant_id: DEMO });
    expect(await entryState()).toEqual([
      {
        tenant_id: DEMO,
        amount_cents: kind === "correção" ? "40000" : "45000",
        deleted_at: kind === "correção" ? null : expect.any(Date),
        version: 2,
      },
    ]);
  },
);
it.each(["resumo hoje", "ajuda", "trocar unidade", "documento"])(
  "confirmação de outra pessoa não escolhe a empresa de %s",
  async (kind) => {
    const confirmation = await foreignConfirmation();
    await preferB();
    const before = await entryState();
    const w = world();
    const msg =
      kind === "documento"
        ? await w.document("contas.csv", "text/csv", confirmation)
        : await w.say(kind, confirmation);
    await msg.run(0);
    expect(await state(msg.id)).toMatchObject({ tenant_id: DEMO_2 });
    expect(await entryState()).toEqual(before);
    expect(
      (await db.admin.query("select tenant_id from imports where tenant_id=$1", [DEMO])).rows,
    ).toEqual([]);
  },
);
it("recusa reply à pergunta feita a outra pessoa", async () => {
  const other = world({
    phone: DEV_PHONES.owner,
    extractions: [
      { result: register([extracted({ total_cents: null, missing_fields: ["amount"] })]) },
    ],
  });
  const origin = await other.say("paguei camarão");
  await origin.run(0);
  expect(await replies(origin.id)).toEqual([expect.objectContaining({ purpose: "question" })]);
  const before = await effects();
  const w = world({ extractions: [expense] });
  const msg = await w.say("450", await outboundId(origin.id));
  await msg.run(0);
  expect(await state(msg.id)).toMatchObject({ tenant_id: null, write_blocked: true });
  expect(await effects()).toEqual(before);
});

/** Recebe uma mensagem do número quando, na chegada, ele não tinha titular conhecido. */
async function arrivalWithoutOwner(phone: string) {
  const set = (from: string, to: string) =>
    db.admin.query("update users set phone_e164=$2 where phone_e164=$1", [from, to]);
  await set(phone, "+5511900000000");
  try {
    await world({ phone }).say("oi");
  } finally {
    await set("+5511900000000", phone);
  }
}
it.each([
  "sem mensagem anterior",
  "com titular desconhecido depois do histórico",
  "de empresa que nunca foi da pessoa",
  "de empresa cujo acesso foi retirado",
])("recusa reply a mensagem proativa %s", async (kind) => {
  const stranger = kind === "de empresa que nunca foi da pessoa";
  const phone = stranger ? DEV_PHONES.owner : DEV_PHONES.twoRestaurants;
  if (kind !== "sem mensagem anterior") await (await world({ phone }).say("ajuda")).run(0);
  if (kind === "com titular desconhecido depois do histórico") await arrivalWithoutOwner(phone);
  const revoked = kind === "de empresa cujo acesso foi retirado";
  const target = await proactive(phone, stranger ? DEMO_2 : revoked ? DEMO : null);
  if (revoked) await revoke();
  const w = world({ phone, extractions: [expense] });
  const msg = await w.say("paguei camarão", target);
  await msg.run(0);
  expect(await state(msg.id)).toMatchObject({ tenant_id: null, write_blocked: true });
  expect(await effects()).toMatchObject({ entries: 0, usage: 0 });
});
it("reply a proativa de empresa da pessoa, com titular provado, segue como nova", async () => {
  await (await world().say("ajuda")).run(0);
  const target = await proactive(DEV_PHONES.twoRestaurants, DEMO_2);
  const w = world({ extractions: [expense] });
  const msg = await w.say("paguei camarão", target);
  await msg.run(0);
  expect(await state(msg.id)).toMatchObject({ tenant_id: DEMO, write_blocked: false });
});
it("a própria mensagem em processamento não serve de referência anterior", async () => {
  const w = world({ extractions: [expense] });
  const msg = await w.selfReply("paguei camarão");
  await msg.run(0);
  expect(await state(msg.id)).toMatchObject({ tenant_id: null, write_blocked: true });
  expect(await effects()).toMatchObject({ entries: 0, usage: 0 });
});

const correction = (total: number | null) => ({
  intent: "correct" as const,
  targets: [],
  changes: {
    description: null,
    occurred_on: null,
    quantity: null,
    quantity_unit: null,
    total_cents: total,
    category_hint: null,
    payment_method_hint: null,
    sales_channel_hint: null,
  },
  question: null,
});
/** A pessoa dos dois restaurantes registra no Demo (o mais antigo); devolve a confirmação. */
async function ownConfirmation() {
  const w = world({ extractions: [expense] });
  const origin = await w.say("paguei camarão");
  await origin.run(0);
  return outboundId(origin.id);
}

it.each(["resumo hoje", "foi 400", "documento", "foto"])(
  "recusa %s citando confirmação de empresa a que a pessoa não pertence",
  async (kind) => {
    await preferB();
    const confirmation = await ownConfirmation();
    const before = await effects();
    const w = world({ phone: DEV_PHONES.owner, extractions: [expense] });
    const msg =
      kind === "documento"
        ? await w.document("contas.csv", "text/csv", confirmation)
        : kind === "foto"
          ? await w.media("image", confirmation)
          : await w.say(kind, confirmation);
    await msg.run(0);
    expect(await state(msg.id)).toMatchObject({ tenant_id: null, write_blocked: true });
    expect(await effects()).toEqual(before);
    expect(w.downloads).toEqual([]);
  },
);
it.each(["ajuda", "mensagem própria", "aviso", "relatório"])(
  "recusa reply a %s de empresa cujo vínculo foi retirado, sem ir para a outra",
  async (kind) => {
    const origin = await world().say(
      kind === "aviso" ? "cancelar" : kind === "relatório" ? "resumo hoje" : "ajuda",
    );
    await origin.run(0);
    const target = kind === "mensagem própria" ? origin.waMessageId : await outboundId(origin.id);
    await revoke();
    const w = world({ extractions: [expense] });
    const msg = await w.say("paguei camarão", target);
    await msg.run(0);
    expect(await state(msg.id)).toMatchObject({ tenant_id: null, write_blocked: true });
    expect(await effects()).toMatchObject({ entries: 0, usage: 0 });
  },
);

const demoMembership = (set: string) =>
  db.admin.query(
    `update memberships set ${set} where tenant_id=$1 and user_id=(select id from users where phone_e164=$2)`,
    [DEMO, DEV_PHONES.twoRestaurants],
  );
it.each([
  ["desativado", "status='deactivated',deactivated_at=now()"],
  ["só contador", "role='accountant'"],
])("recusa proativa enviada quando o vínculo estava %s", async (_kind, then) => {
  await (await world().say("ajuda")).run(0);
  let target: string;
  try {
    await demoMembership(then);
    target = await proactive(DEV_PHONES.twoRestaurants, DEMO);
  } finally {
    await demoMembership("status='active',deactivated_at=null,role='owner'");
  }
  const w = world({ extractions: [expense] });
  const msg = await w.say("paguei camarão", target);
  await msg.run(0);
  expect(await state(msg.id)).toMatchObject({ tenant_id: null, write_blocked: true });
  expect(await effects()).toMatchObject({ entries: 0, usage: 0 });
});
it("recusa proativa quando há empate de titulares na última mensagem anterior", async () => {
  await (await world().say("ajuda")).run(0);
  await arrivalWithoutOwner(DEV_PHONES.twoRestaurants);
  // A chegada é imutável no produto; o empate só se monta desligando a guarda no teste.
  await db.admin.query("alter table inbound_messages disable trigger preserve_inbound_route");
  try {
    await db.admin.query(
      "update inbound_messages set received_at=(select max(received_at) from inbound_messages)",
    );
  } finally {
    await db.admin.query("alter table inbound_messages enable trigger preserve_inbound_route");
  }
  const target = await proactive(DEV_PHONES.twoRestaurants);
  const w = world({ extractions: [expense] });
  const msg = await w.say("paguei camarão", target);
  await msg.run(0);
  expect(await state(msg.id)).toMatchObject({ tenant_id: null, write_blocked: true });
});

it.each(["própria", "de outra pessoa"])(
  "foto citando confirmação %s é comprovante novo, não correção",
  async (kind) => {
    const foreign = kind === "de outra pessoa";
    const confirmation = foreign ? await foreignConfirmation() : await ownConfirmation();
    if (foreign) await preferB();
    const w = world({ extractions: [expense] });
    const msg = await w.media("image", confirmation);
    await msg.run(0);
    const company = foreign ? DEMO_2 : DEMO;
    expect(await state(msg.id)).toMatchObject({ tenant_id: company });
    expect(w.corrector.calls).toHaveLength(0);
    expect(w.extractor.calls).toHaveLength(1);
    expect(await entryState()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ tenant_id: DEMO, version: 1 }),
        expect.objectContaining({ tenant_id: company, version: 1 }),
      ]),
    );
    expect(await effects()).toMatchObject({ entries: 2 });
  },
);
it.each(["própria", "de outra pessoa"])(
  "áudio corrige pela confirmação %s com o texto transcrito",
  async (kind) => {
    const foreign = kind === "de outra pessoa";
    const confirmation = foreign ? await foreignConfirmation() : await ownConfirmation();
    if (foreign) await preferB();
    const w = world({ transcripts: [{ text: "foi 400" }], corrections: [correction(40000)] });
    const msg = await w.media("audio", confirmation);
    await msg.run(0);
    expect(w.corrector.calls.map((call) => call.text)).toEqual(["foi 400"]);
    expect(await entryState()).toEqual([
      { tenant_id: DEMO, amount_cents: "40000", deleted_at: null, version: 2 },
    ]);
  },
);
it("áudio de correção sem fala entendida não chama o corretor", async () => {
  const confirmation = await ownConfirmation();
  const w = world({ transcripts: [{ text: "" }] });
  const msg = await w.media("audio", confirmation);
  await msg.run(0);
  expect(w.corrector.calls).toHaveLength(0);
  expect((await replies(msg.id))[0].text).toContain("Não consegui entender o áudio");
});
it.each(["retry", "F10"])(
  "%s entrega a decisão da correção por áudio sem reinterpretar",
  async (mode) => {
    const confirmation = await ownConfirmation();
    const w = world({
      transcripts: [{ text: "foi 450" }],
      corrections: [correction(null), correction(40000)],
    });
    const msg = await w.media("audio", confirmation);
    w.failNextSend();
    await expect(msg.run(mode === "retry" ? 0 : 5)).rejects.toThrow();
    const pending = await world({
      extractions: [
        { result: register([extracted({ total_cents: null, missing_fields: ["amount"] })]) },
      ],
    }).say("paguei café");
    await pending.run(0);
    if (mode === "F10") await requeue(msg.id);
    await msg.run(mode === "retry" ? 1 : 0);
    expect(
      (await db.admin.query("select inbound_message_id from pending_questions where status='open'"))
        .rows,
    ).toEqual([{ inbound_message_id: pending.id }]);
    expect(w.downloads).toHaveLength(1);
    expect(w.transcriber.calls).toHaveLength(1);
    expect(w.corrector.calls.map((call) => call.text)).toEqual(["foi 450"]);
    expect(await replies(msg.id)).toEqual([
      { purpose: "notice", text: expect.stringContaining("Não consegui aplicar essa correção") },
    ]);
    expect(await entryState()).toEqual([
      { tenant_id: DEMO, amount_cents: "45000", deleted_at: null, version: 1 },
    ]);
  },
);
it.each([true, false])(
  "revalida a folha antes de repetir a pergunta da correção (revogada: %s)",
  async (revoked) => {
    await db.admin.query(
      `update memberships set permissions='["VER_FOLHA"]'::jsonb where tenant_id=$1 and role='manager'`,
      [DEMO],
    );
    const w = world({
      phone: DEV_PHONES.manager,
      extractions: [
        {
          result: register([
            extracted({ description: "Folha restrita", category_hint: "Salários" }),
            extracted({ description: "Café" }),
          ]),
        },
      ],
      corrections: [correction(40000)],
    });
    const origin = await w.say("paguei salário e café");
    await origin.run(0);
    const msg = await w.say("foi 400", await outboundId(origin.id));
    w.failNextSend();
    await expect(msg.run(0)).rejects.toThrow();
    if (revoked) {
      await db.admin.query(
        "update memberships set permissions='[]'::jsonb where tenant_id=$1 and role='manager'",
        [DEMO],
      );
      await db.admin.query("update entries set category_id=null where inbound_message_id=$1", [
        origin.id,
      ]);
    }
    await msg.run(1);
    await db.admin.query("update inbound_messages set status='processing' where id=$1", [msg.id]);
    await msg.run(2);
    expect(w.corrector.calls).toHaveLength(1);
    expect(await replies(msg.id)).toEqual(
      revoked ? [] : [{ purpose: "notice", text: expect.stringContaining("Folha restrita") }],
    );
  },
);
it.each(["conta restrita", "sem permissão sobre o lançamento"])(
  "áudio de correção com %s não é baixado nem vai para a IA",
  async (kind) => {
    const confirmation = await ownConfirmation();
    if (kind === "conta restrita") await expire();
    const w = world(kind === "conta restrita" ? {} : { phone: DEV_PHONES.staff });
    const msg = await w.media("audio", confirmation);
    await msg.run(0);
    expect(w.downloads).toEqual([]);
    expect(w.transcriber.calls).toHaveLength(0);
    expect(w.corrector.calls).toHaveLength(0);
    expect(await entryState()).toEqual([
      { tenant_id: DEMO, amount_cents: "45000", deleted_at: null, version: 1 },
    ]);
  },
);
it.each(["sem concessão", "concessão", "concessão e dica da IA"])(
  "preserva a unidade da chegada com padrão fora do acesso: %s",
  async (scenario) => {
    const grant = scenario !== "sem concessão";
    const grantAll = (allowed: boolean) =>
      db.admin.query(
        "update memberships set all_units=$1 where tenant_id=$2 and user_id=(select id from users where phone_e164=$3)",
        [allowed, DEMO, DEV_PHONES.staff],
      );
    const preferred = (name: string) =>
      db.admin.query(
        `update memberships set default_unit_id=(select id from units where tenant_id=$1 and name=$2)
       where tenant_id=$1 and user_id=(select id from users where phone_e164=$3)`,
        [DEMO, name, DEV_PHONES.staff],
      );
    await preferred("Praia");
    try {
      const msg = await world({
        phone: DEV_PHONES.staff,
        extractions: [
          scenario === "concessão e dica da IA"
            ? { result: { ...register([extracted()]), unit_hint: "Praia" } }
            : expense,
        ],
      }).say("paguei camarão");
      if (grant) await grantAll(true);
      await msg.run(0);
      expect(await state(msg.id)).toMatchObject({ tenant_id: DEMO, write_blocked: false });
      expect(
        (await db.admin.query("select u.name from entries e join units u on u.id=e.unit_id")).rows,
      ).toEqual([{ name: "Matriz" }]);
    } finally {
      if (grant) await grantAll(false);
      await preferred("Matriz");
    }
  },
);
it.each([
  ["fora do acesso, concedida depois", false],
  ["já vinculada", true],
])("padrão inativa na chegada e %s decide pelo acesso da chegada", async (_name, linked) => {
  const staff = "(select id from users where phone_e164=$2)";
  const member = `tenant_id=$1 and user_id=${staff}`;
  const unit = (name: string) => `(select id from units where tenant_id=$1 and name='${name}')`;
  const setPraia = (status: string) =>
    db.admin.query("update units set status=$1 where tenant_id=$2 and name='Praia'", [
      status,
      DEMO,
    ]);
  const params = [DEMO, DEV_PHONES.staff];
  await setPraia("inactive");
  await db.admin.query(
    `update memberships set default_unit_id=${unit("Praia")} where ${member}`,
    params,
  );
  if (linked)
    await db.admin.query(
      `insert into membership_units(id,tenant_id,membership_id,unit_id)
       select $3,$1,id,${unit("Praia")} from memberships where ${member}`,
      [...params, uuidv7()],
    );
  try {
    const msg = await world({ phone: DEV_PHONES.staff, extractions: [expense] }).say(
      "paguei camarão",
    );
    if (!linked)
      await db.admin.query(`update memberships set all_units=true where ${member}`, params);
    await msg.run(0);
    expect(
      (await db.admin.query("select u.name from entries e join units u on u.id=e.unit_id")).rows,
    ).toEqual(linked ? [] : [{ name: "Matriz" }]);
    if (linked)
      expect(await replies(msg.id)).toEqual([
        { purpose: "notice", text: expect.stringContaining("inativa") },
      ]);
  } finally {
    if (linked)
      await db.admin.query(
        `delete from membership_units where unit_id=${unit("Praia")}
         and membership_id=(select id from memberships where ${member})`,
        params,
      );
    await db.admin.query(
      `update memberships set all_units=false, default_unit_id=${unit("Matriz")} where ${member}`,
      params,
    );
    await setPraia("active");
  }
});
it("pergunta da correção chega mesmo com a unidade do lote já inativada", async () => {
  const w = world({
    phone: DEV_PHONES.owner,
    extractions: [{ result: register([extracted(), extracted({ description: "Café" })]) }],
    corrections: [correction(40000)],
  });
  const origin = await w.say("paguei camarão e café");
  await origin.run(0);
  const confirmation = await outboundId(origin.id);
  const setStatus = (status: string) =>
    db.admin.query(
      "update units set status=$1 where id in (select unit_id from entries where inbound_message_id=$2)",
      [status, origin.id],
    );
  await setStatus("inactive");
  try {
    const msg = await w.say("foi 400", confirmation);
    await msg.run(0);
    expect(await replies(msg.id)).toEqual([
      { purpose: "notice", text: expect.stringContaining("Café") },
    ]);
  } finally {
    await setStatus("active");
  }
});
const unitId = (name: string) => `(select id from units where tenant_id=$1 and name='${name}')`;
const unitStatus = (name: string, status: string) =>
  db.admin.query("update units set status=$1 where tenant_id=$2 and name=$3", [status, DEMO, name]);
const person = "(select id from users where phone_e164=$2)";
const memberOf = (set: string, phone: string) =>
  db.admin.query(`update memberships set ${set} where tenant_id=$1 and user_id=${person}`, [
    DEMO,
    phone,
  ]);
const defaultTo = (name: string, phone: string) =>
  memberOf(`default_unit_id=${unitId(name)}`, phone);
const linkPraia = (phone: string) =>
  db.admin.query(
    `insert into membership_units(id,tenant_id,membership_id,unit_id)
     select $3,$1,id,${unitId("Praia")} from memberships where tenant_id=$1 and user_id=${person}`,
    [DEMO, phone, uuidv7()],
  );
const unlinkPraia = (phone: string) =>
  db.admin.query(
    `delete from membership_units where unit_id=${unitId("Praia")} and membership_id=(select id
     from memberships where tenant_id=$1 and user_id=${person})`,
    [DEMO, phone],
  );
const liveEntries = async () =>
  (
    await db.admin.query(
      "select u.name,e.version,e.deleted_at from entries e join units u on u.id=e.unit_id order by e.created_at",
    )
  ).rows;
const untouched = [{ name: "Matriz", version: 1, deleted_at: null }];

/** Entrega que falha e é retomada pela fila ou pelo reprocessamento da equipe (F10). */
async function failThen(
  mode: string,
  msg: { id: string; run: (retry: number) => Promise<unknown> },
  w: { failNextSend: () => void },
  meanwhile: () => Promise<unknown>,
) {
  const delivered = async () =>
    (await replies(msg.id)).filter((r) => !r.text.startsWith("Tive um problema"));
  w.failNextSend();
  await expect(msg.run(mode === "retry" ? 0 : 5)).rejects.toThrow();
  await meanwhile();
  if (mode === "F10") await requeue(msg.id);
  await msg.run(mode === "retry" ? 1 : 0);
  const first = await delivered();
  await db.admin.query("update inbound_messages set status='processing' where id=$1", [msg.id]);
  await msg.run(2);
  expect(await delivered()).toEqual(first);
  return first;
}

it.each(["retry", "F10"])(
  "%s: desfazer sem lote repete só o aviso, sem atingir lote posterior",
  async (mode) => {
    const w = world();
    const msg = await w.say("desfazer");
    const delivered = await failThen(mode, msg, w, async () => {
      await (await world({ extractions: [expense] }).say("paguei camarão")).run(0);
    });
    expect(delivered).toEqual([{ purpose: "notice", text: expect.stringContaining("24") }]);
    expect(await liveEntries()).toEqual(untouched);
  },
);
it.each(["retry", "F10"])(
  "%s: cancelar sem pergunta não fecha a pergunta posterior",
  async (mode) => {
    const w = world();
    const msg = await w.say("cancelar");
    const delivered = await failThen(mode, msg, w, async () => {
      const incomplete = register([extracted({ total_cents: null, missing_fields: ["amount"] })]);
      await (await world({ extractions: [{ result: incomplete }] }).say("paguei café")).run(0);
    });
    expect(delivered).toEqual([
      { purpose: "notice", text: "Não há nenhuma pergunta aberta para cancelar." },
    ]);
    expect(
      (await db.admin.query("select id from pending_questions where status='open'")).rowCount,
    ).toBe(1);
  },
);
it("recusa de desfazer não vira exclusão depois de o papel ser ampliado", async () => {
  const confirmation = await ownConfirmation();
  const w = world({ phone: DEV_PHONES.staff });
  const msg = await w.say("desfazer", confirmation);
  try {
    await failThen("retry", msg, w, () => memberOf("role='manager'", DEV_PHONES.staff));
    expect(await liveEntries()).toEqual(untouched);
  } finally {
    await memberOf("role='staff'", DEV_PHONES.staff);
  }
});
it("recusa de folha não vira lançamento depois de conceder VER_FOLHA", async () => {
  const salary = { result: register([extracted({ category_hint: "Salários" })]) };
  const w = world({ phone: DEV_PHONES.manager, extractions: [salary, salary] });
  const msg = await w.say("paguei salário");
  await failThen("retry", msg, w, () =>
    memberOf(`permissions='["VER_FOLHA"]'::jsonb`, DEV_PHONES.manager),
  );
  expect(await liveEntries()).toEqual([]);
  expect(w.extractor.calls).toHaveLength(1);
});

it.each(["manager", "staff"])(
  "aviso com o nome de quem lançou é retomado conforme o papel atual (%s)",
  async (role) => {
    await memberOf("role='manager'", DEV_PHONES.staff);
    try {
      const w = world({ phone: DEV_PHONES.staff });
      const msg = await w.say("desfazer");
      await failThen("retry", msg, w, async () => {
        // A nota repetida guarda as duas versões; o desfecho aqui é montado sobre o recibo real.
        await db.admin.query(
          `update pending_questions set draft = draft || '{"authorText":"Nota lançada por Fulano"}'
           where inbound_message_id=$1`,
          [msg.id],
        );
        await memberOf(`role='${role}'`, DEV_PHONES.staff);
      });
      const [sent] = await replies(msg.id);
      expect(sent.text.includes("Fulano")).toBe(role === "manager");
    } finally {
      await memberOf("role='staff'", DEV_PHONES.staff);
    }
  },
);

const inactiveWarning = [{ purpose: "notice", text: expect.stringContaining("inativa") }];

it.each(["mantido", "revogado"])(
  "vínculo inativo e destino ativo na Matriz com acesso %s na gravação",
  async (access) => {
    const phone = DEV_PHONES.staff;
    await linkPraia(phone);
    try {
      await unitStatus("Praia", "inactive");
      const w = world({
        phone,
        extractions: [expense],
        ...(access === "revogado" ? { beforeRegister: () => unlinkMatriz(phone) } : {}),
      });
      const msg = await w.say("paguei camarão");
      await msg.run(0);
      if (access === "revogado") {
        expect(await state(msg.id)).toMatchObject({ status: "processed", write_blocked: true });
        expect(await effects()).toMatchObject({ entries: 0, versions: 0, suppliers: 0 });
        return;
      }
      expect(await liveEntries()).toEqual(untouched);
      expect(await history()).toEqual([expect.objectContaining({ inbound: msg.id, versions: 1 })]);
      expect(await state(msg.id)).toMatchObject({ status: "processed", write_blocked: false });
      expect(await replies(msg.id)).toEqual([
        { purpose: "confirmation", text: expect.stringContaining("Matriz") },
      ]);
    } finally {
      await linkMatriz(phone);
      await unitStatus("Praia", "active");
      await unlinkPraia(phone);
    }
  },
);

it.each(["concessão posterior", "reativação posterior", "reativação durante o download"])(
  "XML e acesso na chegada: CNPJ da Praia com %s não gera lançamento nem na Matriz",
  async (scenario) => {
    const phone = DEV_PHONES.staff;
    const cnpj = (value: string | null) =>
      db.admin.query(`update units set cnpj=$2 where id=${unitId("Praia")}`, [DEMO, value]);
    await cnpj("98765432000110");
    try {
      if (scenario !== "concessão posterior") await linkPraia(phone);
      if (scenario === "reativação posterior") await unitStatus("Praia", "inactive");
      const w = world({
        phone,
        file: validNfe(),
        categorizations: [["Mercearia"]],
        afterDownload: async () => {
          if (scenario === "reativação durante o download") await unitStatus("Praia", "active");
        },
      });
      const msg = await w.document("nota.xml", "text/xml");
      if (scenario === "concessão posterior") await linkPraia(phone);
      if (scenario === "reativação posterior") await unitStatus("Praia", "active");
      if (scenario === "reativação durante o download") await unitStatus("Praia", "inactive");
      await msg.run(0);
      expect(await effects()).toMatchObject({ entries: 0, versions: 0, usage: 0 });
      expect((await db.admin.query("select id from fiscal_documents")).rows).toEqual([]);
      expect(
        (await db.admin.query("select id from suppliers where document='12345678000190'")).rows,
      ).toEqual([]);
      expect(w.categorizer.calls).toHaveLength(0);
      expect(await replies(msg.id)).toEqual([{ purpose: "notice", text: expect.any(String) }]);
    } finally {
      await unitStatus("Praia", "active");
      await unlinkPraia(phone);
      await cnpj(null);
    }
  },
);

it.each([
  ["foi 400", "concessão"],
  ["desfazer", "concessão"],
  ["foi 400", "reativação"],
  ["desfazer", "reativação"],
])("alteração por reply (%s) não usa %s da Praia após a chegada", async (text, change) => {
  const phone = DEV_PHONES.staff;
  await linkPraia(phone);
  try {
    const w = world({ phone, extractions: [expense], corrections: [correction(40000)] });
    const origin = await w.say("paguei camarão na Praia");
    await origin.run(0);
    expect(await liveEntries()).toEqual([{ name: "Praia", version: 1, deleted_at: null }]);
    if (change === "concessão") await unlinkPraia(phone);
    else await unitStatus("Praia", "inactive");
    const msg = await w.say(text, await outboundId(origin.id));
    if (change === "concessão") await linkPraia(phone);
    else await unitStatus("Praia", "active");
    await msg.run(0);
    expect(await liveEntries()).toEqual([{ name: "Praia", version: 1, deleted_at: null }]);
    expect(await effects()).toMatchObject({ entries: 1, versions: 1 });
    expect(await replies(msg.id)).toEqual([{ purpose: "notice", text: expect.any(String) }]);
  } finally {
    await unitStatus("Praia", "active");
    await unlinkPraia(phone);
  }
});

it.each(["todas as unidades", "escopo restrito"])(
  "padrão vinculada e inativa na chegada, reativada antes do consumo, só avisa (%s)",
  async (scope) => {
    const all = scope === "todas as unidades";
    const phone = DEV_PHONES.staff;
    await unitStatus("Praia", "inactive");
    if (all) await memberOf("all_units=true", phone);
    else await linkPraia(phone);
    await defaultTo("Praia", phone);
    try {
      const msg = await world({ phone, extractions: [expense] }).say("paguei camarão");
      await unitStatus("Praia", "active");
      await msg.run(0);
      expect(await liveEntries()).toEqual([]);
      expect(await replies(msg.id)).toEqual(inactiveWarning);
    } finally {
      await unitStatus("Praia", "active");
      await defaultTo("Matriz", phone);
      if (all) await memberOf("all_units=false", phone);
      else await unlinkPraia(phone);
    }
  },
);
it.each([
  ["vinculado", "inativa"],
  ["vinculado", "reativada"],
  ["todas as unidades", "inativa"],
  ["todas as unidades", "reativada"],
  ["com a outra empresa preferida", "inativa"],
])(
  "RF04.CA03: citar apelido de unidade inativa na chegada avisa (%s, %s)",
  async (scope, later) => {
    const other = scope.includes("outra empresa");
    const phone = other ? DEV_PHONES.twoRestaurants : DEV_PHONES.staff;
    await unitStatus("Praia", "inactive");
    if (scope === "todas as unidades") await memberOf("all_units=true", phone);
    if (scope === "vinculado") await linkPraia(phone);
    if (other) await preferB();
    try {
      const msg = await world({ phone, extractions: [expense] }).say("paguei camarão no litoral");
      if (later === "reativada") await unitStatus("Praia", "active");
      await msg.run(0);
      expect(await liveEntries()).toEqual([]);
      expect(await replies(msg.id)).toEqual(inactiveWarning);
      expect((await replies(msg.id))[0].text).not.toMatch(/Matriz|Praia|litoral/);
      expect(await state(msg.id)).toMatchObject({ tenant_id: DEMO });
    } finally {
      await unitStatus("Praia", "active");
      if (scope === "todas as unidades") await memberOf("all_units=false", phone);
      if (scope === "vinculado") await unlinkPraia(phone);
    }
  },
);
it("apelido de unidade inativa fora do acesso na chegada não vale pela concessão posterior", async () => {
  await unitStatus("Praia", "inactive");
  try {
    const msg = await world({ phone: DEV_PHONES.staff, extractions: [expense] }).say(
      "paguei camarão no litoral",
    );
    await memberOf("all_units=true", DEV_PHONES.staff);
    await msg.run(0);
    expect(await liveEntries()).toEqual(untouched);
  } finally {
    await memberOf("all_units=false", DEV_PHONES.staff);
    await unitStatus("Praia", "active");
  }
});
it("dica da IA de unidade inativa na chegada também só avisa, mesmo reativada", async () => {
  await unitStatus("Praia", "inactive");
  await linkPraia(DEV_PHONES.staff);
  try {
    const msg = await world({
      phone: DEV_PHONES.staff,
      extractions: [{ result: { ...register([extracted()]), unit_hint: "Praia" } }],
    }).say("paguei camarão");
    await unitStatus("Praia", "active");
    await msg.run(0);
    expect(await liveEntries()).toEqual([]);
    expect(await replies(msg.id)).toEqual(inactiveWarning);
  } finally {
    await unitStatus("Praia", "active");
    await unlinkPraia(DEV_PHONES.staff);
  }
});
it("RF04.CA03 avisa quando a padrão da chegada fica inativa antes do consumo", async () => {
  const msg = await world({ phone: DEV_PHONES.staff, extractions: [expense] }).say(
    "paguei camarão",
  );
  const setStatus = (status: string) =>
    db.admin.query("update units set status=$1 where tenant_id=$2 and name='Matriz'", [
      status,
      DEMO,
    ]);
  await setStatus("inactive");
  try {
    await msg.run(0);
    expect(await entryState()).toEqual([]);
    expect(await replies(msg.id)).toEqual([
      { purpose: "notice", text: expect.stringContaining("inativa") },
    ]);
  } finally {
    await setStatus("active");
  }
});

/** Relógio do roteador, para a retentativa acontecer depois da janela do limite de uso. */
const shiftable = () => {
  let offset = 0;
  return {
    now: () => new Date(Date.now() + offset),
    pass: () => {
      offset = 2 * 60 * 60 * 1000;
    },
  };
};
const limited = "Recebi muitas mensagens seguidas. Aguarde alguns minutos e tente de novo.";
const openQuestions = async () =>
  (await db.admin.query("select id from pending_questions where status='open'")).rowCount;

it.each([
  ["desfazer", "retry"],
  ["desfazer", "F10"],
  ["paguei café", "retry"],
  ["paguei café", "F10"],
])("RF21.R2: %s barrado pelo limite não executa depois da janela (%s)", async (text, mode) => {
  await (await world({ extractions: [expense] }).say("paguei camarão")).run(0);
  const clock = shiftable();
  const w = world({ limit: 1, now: clock.now, extractions: [expense] });
  const msg = await w.say(text);
  const delivered = await failThen(mode, msg, w, async () => clock.pass());
  expect(delivered).toEqual([{ purpose: "notice", text: limited }]);
  expect(await liveEntries()).toEqual(untouched);
  expect(w.extractor.calls).toHaveLength(0);
  expect(await openQuestions()).toBe(0);
});

it("RF21.R2: mensagem suprimida continua barrada e sem aviso depois da janela", async () => {
  await (await world({ extractions: [expense] }).say("paguei camarão")).run(0);
  const clock = shiftable();
  const w = world({ limit: 1, now: clock.now, extractions: [expense] });
  const warned = await w.say("paguei café");
  await warned.run(0);
  const silent = await w.say("desfazer");
  await silent.run(0);
  clock.pass();
  await db.admin.query("update inbound_messages set status='processing' where id=any($1)", [
    [warned.id, silent.id],
  ]);
  await warned.run(1);
  await silent.run(1);
  expect(await replies(warned.id)).toEqual([{ purpose: "notice", text: limited }]);
  expect(await replies(silent.id)).toEqual([]);
  expect(await liveEntries()).toEqual(untouched);
  expect(w.extractor.calls).toHaveLength(0);
});

it.each(["texto", "áudio", "legenda"])(
  "RF04.CA03: dica de unidade inativada depois da chegada só avisa (%s)",
  async (kind) => {
    const phone = DEV_PHONES.staff;
    await linkPraia(phone);
    try {
      const hinted = { result: { ...register([extracted()]), unit_hint: "Praia" } };
      const w = world({
        phone,
        extractions: [hinted],
        transcripts: [{ text: "paguei camarão na praia" }],
      });
      const msg =
        kind === "texto"
          ? await w.say("paguei camarão")
          : kind === "áudio"
            ? await w.media("audio")
            : await w.media("image", undefined, "camarão da praia");
      await unitStatus("Praia", "inactive");
      await msg.run(0);
      expect(await liveEntries()).toEqual([]);
      expect(await replies(msg.id)).toEqual(inactiveWarning);
    } finally {
      await unitStatus("Praia", "active");
      await unlinkPraia(phone);
    }
  },
);

const otherUnit = (set: string) =>
  db.admin.query(`update units set ${set} where tenant_id=$1`, [DEMO_2]);

it("RF11.R5: apelido repetido entre empresas é recusado igual, com qualquer preferida", async () => {
  const texts: string[] = [];
  try {
    for (const inactive of ["nenhuma", "Demo", "Demo 2"])
      for (const preferred of [DEMO, DEMO_2]) {
        const second = inactive === "Demo 2" ? "inactive" : "active";
        await otherUnit(`aliases='{litoral}', status='${second}'`);
        await unitStatus("Praia", inactive === "Demo" ? "inactive" : "active");
        await db.admin.query(
          "update memberships set preferred_at=case when tenant_id=$1 then now() end where user_id=(select id from users where phone_e164=$2)",
          [preferred, DEV_PHONES.twoRestaurants],
        );
        const w = world({ extractions: [expense] });
        const msg = await w.say("paguei camarão no litoral");
        await msg.run(0);
        const sent = await replies(msg.id);
        expect(sent).toEqual([{ purpose: "notice", text: expect.any(String) }]);
        texts.push(sent[0].text);
        expect(w.extractor.calls).toHaveLength(0);
        expect(await entryState()).toEqual([]);
      }
    expect(new Set(texts).size).toBe(1);
    expect(texts[0]).toContain("nome da empresa");
    expect(texts[0]).not.toMatch(/Demo|Matriz|Praia|Filial|litoral/);
  } finally {
    await otherUnit("aliases='{}', status='active'");
    await unitStatus("Praia", "active");
  }
});

it.each(["retry", "F10"])(
  "%s: a recusa por ambiguidade continua valendo depois que o apelido deixa de repetir",
  async (mode) => {
    await otherUnit("aliases='{litoral}'");
    try {
      const w = world({ extractions: [expense] });
      const msg = await w.say("paguei camarão no litoral");
      const delivered = await failThen(mode, msg, w, () => otherUnit("aliases='{}'"));
      expect(delivered).toEqual([
        { purpose: "notice", text: expect.stringContaining("nome da empresa") },
      ]);
      expect(w.extractor.calls).toHaveLength(0);
      expect(await entryState()).toEqual([]);
    } finally {
      await otherUnit("aliases='{}'");
    }
  },
);

it.each(["nome da empresa", "resposta citada"])(
  "RF11.R5: %s resolve o apelido repetido entre empresas",
  async (context) => {
    await otherUnit("aliases='{litoral}'");
    try {
      let replyTo: string | undefined;
      if (context === "resposta citada") {
        const first = await world({ extractions: [expense] }).say("paguei no restaurante demo 2");
        await first.run(0);
        replyTo = await outboundId(first.id);
      }
      const w = world({ extractions: [expense], corrections: [correction(40000)] });
      const msg = await w.say(
        replyTo ? "o litoral foi 400" : "paguei camarão no litoral do restaurante demo 2",
        replyTo,
      );
      await msg.run(0);
      expect(await state(msg.id)).toMatchObject({ tenant_id: DEMO_2 });
      expect(replyTo ? w.corrector.calls : w.extractor.calls).toHaveLength(1);
    } finally {
      await otherUnit("aliases='{}'");
    }
  },
);

it.each([
  ["desconhecida", "retry"],
  ["desconhecida", "F10"],
  ["ambígua", "retry"],
  ["do interpretador", "F10"],
])(
  "pergunta de unidade %s não é reenviada com unidade que saiu do acesso (%s)",
  async (kind, mode) => {
    const phone = DEV_PHONES.staff;
    await linkPraia(phone);
    if (kind === "ambígua")
      await db.admin.query(
        "update units set aliases=array_append(aliases,'loja') where tenant_id=$1",
        [DEMO],
      );
    const named = { kind: "named" as const, name: kind === "ambígua" ? "loja" : "xyz" };
    const interpreted: NonNullable<Script["queries"]> =
      kind === "do interpretador"
        ? [{ result: { kind: "ask", question: "Matriz ou Praia?" } }]
        : [
            {
              result: { kind: "query", query: { ...summary(), query: "my_entries", unit: named } },
            },
          ];
    try {
      const w = world({ phone, extractions: [{ result: queryIntent }], queries: interpreted });
      const msg = await w.say("quanto vendi na loja?");
      const delivered = await failThen(mode, msg, w, () => unlinkPraia(phone));
      expect(delivered).toEqual([{ purpose: "notice", text: QUERY_RESEND_TEXT }]);
      expect(await openQuestions()).toBe(0);
      expect(w.interpreter.calls).toHaveLength(1);
      expect(await counts()).toMatchObject({ queries: 0, usage: 2 });
    } finally {
      await unlinkPraia(phone);
      await db.admin.query(
        "update units set aliases=array_remove(aliases,'loja') where tenant_id=$1",
        [DEMO],
      );
    }
  },
);

it.each(["retry", "F10"])(
  "%s: aviso de unidade única não revela a unidade que saiu do acesso",
  async (mode) => {
    const phone = DEV_PHONES.staff;
    const linkMatriz = () =>
      db.admin.query(
        `insert into membership_units(id,tenant_id,membership_id,unit_id)
         select $3,$1,id,${unitId("Matriz")} from memberships where tenant_id=$1 and user_id=${person}
         on conflict do nothing`,
        [DEMO, phone, uuidv7()],
      );
    await linkPraia(phone);
    await defaultTo("Praia", phone);
    await unitStatus("Praia", "inactive");
    try {
      const w = world({ phone });
      const msg = await w.say("trocar unidade");
      const delivered = await failThen(mode, msg, w, () =>
        db.admin.query(
          `delete from membership_units where unit_id=${unitId("Matriz")} and membership_id=(select id
           from memberships where tenant_id=$1 and user_id=${person})`,
          [DEMO, phone],
        ),
      );
      expect(delivered).toEqual([{ purpose: "notice", text: expect.any(String) }]);
      expect(delivered[0]?.text).not.toContain("Matriz");
    } finally {
      await linkMatriz();
      await defaultTo("Matriz", phone);
      await unitStatus("Praia", "active");
      await unlinkPraia(phone);
    }
  },
);

it("número inválido não reabre a lista com unidade que saiu do acesso", async () => {
  const phone = DEV_PHONES.staff;
  await linkPraia(phone);
  try {
    const w = world({ phone });
    await (await w.say("trocar unidade")).run(0);
    await unlinkPraia(phone);
    const msg = await w.say("9");
    await msg.run(0);
    const sent = await replies(msg.id);
    expect(sent).toHaveLength(1);
    expect(sent[0].text).not.toContain("Praia");
  } finally {
    await unlinkPraia(phone);
  }
});

const preferOnly = (tenantId: string) =>
  db.admin.query(
    "update memberships set preferred_at=case when tenant_id=$1 then now() end where user_id=(select id from users where phone_e164=$2)",
    [tenantId, DEV_PHONES.twoRestaurants],
  );
/** Tudo o que uma mensagem sem destino não pode tocar. */
async function scope(id: string) {
  const { rows } = await db.admin.query(
    `select
      (select jsonb_build_object('tenant',tenant_id,'user',user_id,'membership',routed_membership_id,'blocked',write_blocked)
         from inbound_messages where id=$1) message,
      (select count(*)::int from whatsapp_opt_ins) opt_ins,
      (select jsonb_agg(status order by tenant_id) from memberships
         where user_id=(select id from users where phone_e164=$2)) memberships,
      (select jsonb_agg(jsonb_build_object('id',id,'status',status) order by id) from pending_questions) questions,
      (select count(*)::int from ai_usage) usage,
      (select jsonb_agg(tenant_id) from outbound_messages where inbound_message_id=$1) outbound`,
    [id, DEV_PHONES.twoRestaurants],
  );
  return rows[0];
}
const untargeted = { tenant: null, user: null, membership: null, blocked: true };

it.each([
  ["Demo", DEMO],
  ["Demo 2", DEMO_2],
])(
  "RF11.R5: destino ambíguo é recusado antes da atribuição, com %s preferida e no limite",
  async (_label, preferred) => {
    await otherUnit("aliases='{litoral}'");
    try {
      await preferOnly(preferred);
      const incomplete = register([extracted({ total_cents: null, missing_fields: ["amount"] })]);
      await (await world({ extractions: [{ result: incomplete }] }).say("paguei café")).run(0);
      await db.admin.query("delete from whatsapp_opt_ins");
      await db.admin.query(
        "update memberships set status='invited' where user_id=(select id from users where phone_e164=$1)",
        [DEV_PHONES.twoRestaurants],
      );
      const w = world({ limit: 1, extractions: [expense] });
      const msg = await w.say("paguei camarão no litoral");
      const before = await scope(msg.id);
      expect(await msg.run(0)).toBe("processed");
      expect(await scope(msg.id)).toEqual({ ...before, message: untargeted, outbound: [null] });
      expect(await replies(msg.id)).toEqual([
        { purpose: "notice", text: expect.stringContaining("nome da empresa") },
      ]);
      expect(w.extractor.calls).toHaveLength(0);
    } finally {
      await otherUnit("aliases='{}'");
    }
  },
);

it("RF11.R5: a recusa por ambiguidade não depende da situação da empresa preferida", async () => {
  await otherUnit("aliases='{litoral}'");
  try {
    await expire();
    await preferOnly(DEMO);
    const msg = await world().say("paguei camarão no litoral");
    await msg.run(0);
    expect(await replies(msg.id)).toEqual([
      { purpose: "notice", text: expect.stringContaining("nome da empresa") },
    ]);
  } finally {
    await otherUnit("aliases='{}'");
  }
});

it.each(["retry", "F10"])(
  "%s: a entrega pendente da ambiguidade não atribui a mensagem depois",
  async (mode) => {
    await otherUnit("aliases='{litoral}'");
    try {
      const w = world({ extractions: [expense] });
      const msg = await w.say("paguei camarão no litoral");
      await failThen(mode, msg, w, () => otherUnit("aliases='{}'"));
      expect(await scope(msg.id)).toMatchObject({ message: untargeted, opt_ins: 0 });
    } finally {
      await otherUnit("aliases='{}'");
    }
  },
);

it("RF11.R5: destino inequívoco continua registrando o consentimento do convidado", async () => {
  await db.admin.query(
    "update memberships set status='invited' where tenant_id=$1 and user_id=(select id from users where phone_e164=$2)",
    [DEMO_2, DEV_PHONES.twoRestaurants],
  );
  const msg = await world({ extractions: [expense] }).say("paguei no restaurante demo 2");
  await msg.run(0);
  expect(await scope(msg.id)).toMatchObject({
    opt_ins: 1,
    message: { tenant: DEMO_2 },
    memberships: ["active", "active"],
  });
});

const linkMatriz = (phone: string) =>
  db.admin.query(
    `insert into membership_units(id,tenant_id,membership_id,unit_id)
     select $3,$1,id,${unitId("Matriz")} from memberships where tenant_id=$1 and user_id=${person}
     on conflict do nothing`,
    [DEMO, phone, uuidv7()],
  );
const unlinkMatriz = (phone: string) =>
  db.admin.query(
    `delete from membership_units where unit_id=${unitId("Matriz")} and membership_id=(select id
     from memberships where tenant_id=$1 and user_id=${person})`,
    [DEMO, phone],
  );
const defaultUnit = async (phone: string) =>
  (
    await db.admin.query(
      `select u.name from memberships m join units u on u.id=m.default_unit_id
       where m.tenant_id=$1 and m.user_id=${person}`,
      [DEMO, phone],
    )
  ).rows[0]?.name;

/** Lista "1. Matriz, 2. Praia" já enviada ao lançador. */
async function withUnitList(run: (phone: string) => Promise<void>) {
  const phone = DEV_PHONES.staff;
  await linkPraia(phone);
  await defaultTo("Matriz", phone);
  try {
    await (await world({ phone }).say("trocar unidade")).run(0);
    await run(phone);
  } finally {
    await linkMatriz(phone);
    await defaultTo("Matriz", phone);
    await unlinkPraia(phone);
  }
}

const switchedToPraia = "Pronto! Seus próximos lançamentos vão para Praia.";
const supersededText =
  "Sua escolha foi registrada, mas o destino mudou depois. Vale a mudança mais recente.";

it("RF19.CA03: revogar outra opção não cancela a escolha pela posição original", () =>
  withUnitList(async (phone) => {
    await unlinkMatriz(phone);
    const msg = await world({ phone }).say("2");
    await msg.run(0);
    expect(await replies(msg.id)).toEqual([{ purpose: "notice", text: switchedToPraia }]);
    expect(await defaultUnit(phone)).toBe("Praia");
    expect(await openQuestions()).toBe(0);
  }));

it.each([
  ["opção revogada", "2"],
  ["número inválido", "9"],
])("RF19.CA03: %s reapresenta só o que continua acessível", (_label, answer) =>
  withUnitList(async (phone) => {
    await unlinkPraia(phone);
    const msg = await world({ phone }).say(answer);
    await msg.run(0);
    const [sent] = await replies(msg.id);
    expect(sent.text).toContain("1. Matriz");
    expect(sent.text).not.toContain("Praia");
    expect(await defaultUnit(phone)).toBe("Matriz");
    const valid = await world({ phone }).say("1");
    await valid.run(0);
    expect((await replies(valid.id))[0].text).toContain("Matriz");
    expect(await openQuestions()).toBe(0);
  }),
);

it("RF19.CA03: número inválido mantém a numeração original das opções restantes", () =>
  withUnitList(async (phone) => {
    await unlinkMatriz(phone);
    const msg = await world({ phone }).say("9");
    await msg.run(0);
    const [sent] = await replies(msg.id);
    expect(sent.text).toContain("2. Praia");
    expect(sent.text).not.toContain("Matriz");
  }));

it.each(["retry", "F10"])("%s: confirmação pendente não reaplica a escolha de unidade", (mode) =>
  withUnitList(async (phone) => {
    const w = world({ phone });
    const msg = await w.say("2");
    const delivered = await failThen(mode, msg, w, async () => {
      expect(await defaultUnit(phone)).toBe("Praia");
      expect(await openQuestions()).toBe(1);
      await defaultTo("Matriz", phone);
    });
    expect(delivered).toEqual([{ purpose: "notice", text: supersededText }]);
    expect(await defaultUnit(phone)).toBe("Matriz");
    expect(await openQuestions()).toBe(0);
  }),
);

it.each(["retry", "F10"])(
  "%s: confirmação pendente não revela a unidade escolhida que saiu do acesso",
  (mode) =>
    withUnitList(async (phone) => {
      const w = world({ phone });
      const msg = await w.say("2");
      const delivered = await failThen(mode, msg, w, () => unlinkPraia(phone));
      expect(delivered).toEqual([{ purpose: "notice", text: expect.any(String) }]);
      expect(delivered[0]?.text).not.toContain("Praia");
    }),
);

const preferredTenants = async () =>
  (
    await db.admin.query(
      "select tenant_id from memberships where preferred_at is not null and user_id=(select id from users where phone_e164=$1)",
      [DEV_PHONES.twoRestaurants],
    )
  ).rows.map((row) => row.tenant_id);

it.each([
  ["preferência trocada depois", "retry"],
  ["preferência trocada depois", "F10"],
  ["vínculo escolhido revogado", "retry"],
  ["vínculo escolhido revogado", "F10"],
])("escolha de empresa já aplicada: %s (%s)", async (change, mode) => {
  await (await world().say("trocar empresa")).run(0);
  const w = world();
  const msg = await w.say("2");
  const delivered = await failThen(mode, msg, w, async () => {
    expect(await preferredTenants()).toEqual([DEMO_2]);
    if (change === "preferência trocada depois") await preferOnly(DEMO);
    else
      await db.admin.query(
        "update memberships set status='deactivated',deactivated_at=now() where tenant_id=$1",
        [DEMO_2],
      );
  });
  expect(delivered).toHaveLength(1);
  if (change === "preferência trocada depois") {
    expect(delivered[0]?.text).toBe(supersededText);
    expect(await preferredTenants()).toEqual([DEMO]);
  } else expect(delivered[0]?.text).not.toContain("Demo 2");
});

const ambiguousNotice = { purpose: "notice", text: expect.stringContaining("nome da empresa") };
/** Mensagem atribuída por uma versão que ainda não recusava a ambiguidade. */
const assignTo = (id: string, tenantId: string) =>
  db.admin.query(
    `update inbound_messages i set tenant_id=m.tenant_id,user_id=m.user_id,routed_membership_id=m.id
     from memberships m join users u on u.id=m.user_id
     where i.id=$1 and m.tenant_id=$2 and u.phone_e164=$3`,
    [id, tenantId, DEV_PHONES.twoRestaurants],
  );
async function withSharedAlias(run: () => Promise<void>) {
  await otherUnit("aliases='{litoral}'");
  try {
    await run();
  } finally {
    await otherUnit("aliases='{}'");
  }
}

it.each(["retry", "F10"])(
  "%s: R11 mensagem ambígua já atribuída e sem resultado é recusada no destino fixado",
  (mode) =>
    withSharedAlias(async () => {
      const w = world({ extractions: [expense] });
      const msg = await w.say("paguei camarão no litoral");
      await assignTo(msg.id, DEMO);
      const delivered = await failThen(mode, msg, w, () => otherUnit("aliases='{}'"));
      expect(delivered).toEqual([ambiguousNotice]);
      expect(w.extractor.calls).toHaveLength(0);
      expect(await entryState()).toEqual([]);
      expect(await scope(msg.id)).toMatchObject({
        opt_ins: 0,
        message: { tenant: DEMO, blocked: true },
        outbound: [null],
      });
    }),
);

it.each(["retry", "F10"])(
  "%s: R11 mensagem ambígua com recibo gravado só entrega o recibo",
  (mode) =>
    withSharedAlias(async () => {
      const w = world({ extractions: [expense] });
      const msg = await w.say("paguei camarão no litoral");
      await assignTo(msg.id, DEMO);
      await db.admin.query(
        `insert into pending_questions(id,tenant_id,user_id,inbound_message_id,draft,question,status,expires_at)
         select $2,tenant_id,user_id,id,$3::jsonb,'Desfecho gravado.','answered',now()
         from inbound_messages where id=$1`,
        [msg.id, uuidv7(), JSON.stringify({ kind: "correction_delivery", sourceId: null })],
      );
      const delivered = await failThen(mode, msg, w, async () => {});
      expect(delivered).toEqual([{ purpose: "notice", text: "Desfecho gravado." }]);
      expect(w.extractor.calls).toHaveLength(0);
    }),
);

it("R11 mensagem ambígua com lançamento já confirmado repete só a confirmação", () =>
  withSharedAlias(async () => {
    const first = await world({ extractions: [expense] }).say("paguei camarão");
    await first.run(0);
    const w = world({ extractions: [expense] });
    const msg = await w.say("paguei camarão no litoral");
    await assignTo(msg.id, DEMO);
    await db.admin.query("update entries set inbound_message_id=$1", [msg.id]);
    await msg.run(1);
    expect(await replies(msg.id)).toEqual([
      { purpose: "confirmation", text: expect.stringContaining("Camarão") },
    ]);
    expect(w.extractor.calls).toHaveLength(0);
    expect(await entryState()).toHaveLength(1);
  }));

it("R11 resposta citada já atribuída continua decidindo a empresa do texto ambíguo", () =>
  withSharedAlias(async () => {
    const first = await world({ extractions: [expense] }).say("paguei no restaurante demo 2");
    await first.run(0);
    const w = world({ corrections: [correction(40000)] });
    const msg = await w.say("o litoral foi 400", await outboundId(first.id));
    await assignTo(msg.id, DEMO_2);
    await msg.run(1);
    expect(w.corrector.calls).toHaveLength(1);
    expect(await state(msg.id)).toMatchObject({ tenant_id: DEMO_2, write_blocked: false });
  }));

it("R11 DE-26(4): a pergunta fecha depois do envio; a falha ao fechar não reenvia nem reaplica", () =>
  withUnitList(async (phone) => {
    const msg = await world({ phone, failClose: true }).say("2");
    await expect(msg.run(0)).rejects.toThrow();
    expect(await replies(msg.id)).toEqual([{ purpose: "notice", text: switchedToPraia }]);
    expect(await openQuestions()).toBe(1);
    await defaultTo("Matriz", phone);
    await msg.run(1);
    expect(await replies(msg.id)).toHaveLength(1);
    expect(await openQuestions()).toBe(0);
    expect(await defaultUnit(phone)).toBe("Matriz");
  }));

it("R11 nova resposta à lista ainda aberta vale, e a confirmação antiga não anuncia o destino antigo", () =>
  withUnitList(async (phone) => {
    const w = world({ phone });
    const old = await w.say("2");
    w.failNextSend();
    await expect(old.run(0)).rejects.toThrow();
    const recent = await w.say("1");
    await recent.run(0);
    expect((await replies(recent.id))[0].text).toContain("Matriz");
    await old.run(1);
    expect(await replies(old.id)).toEqual([{ purpose: "notice", text: supersededText }]);
    expect(await defaultUnit(phone)).toBe("Matriz");
    expect(await openQuestions()).toBe(0);
  }));

it("R11 troca de unidade fora da empresa preferida diz em qual empresa ela vale", async () => {
  const phone = DEV_PHONES.twoRestaurants;
  try {
    const list = await world().say("trocar unidade");
    await list.run(0);
    const question = await outboundId(list.id);
    await preferOnly(DEMO_2);
    const msg = await world().say("2", question);
    await msg.run(0);
    expect(await replies(msg.id)).toEqual([
      {
        purpose: "notice",
        text: "Pronto! Em Restaurante Demo, seus próximos lançamentos vão para Praia.",
      },
    ]);
  } finally {
    await memberOf("default_unit_id=null", phone);
  }
});

const companyStatus = (tenantId: string, status: string) =>
  status === "somente leitura"
    ? db.admin.query(
        "update tenants set trial_started_at=now()-interval '32 days',trial_ends_at=now()-interval '1 day' where id=$1",
        [tenantId],
      )
    : db.admin.query("update tenants set status=$2 where id=$1", [tenantId, status]);

it.each([
  ["canceled", "retry"],
  ["canceled", "F10"],
  ["closed", "retry"],
  ["closed", "F10"],
  ["somente leitura", "retry"],
  ["somente leitura", "F10"],
])("R11 confirmação de empresa confere a situação do destino: %s (%s)", async (status, mode) => {
  await (await world().say("trocar empresa")).run(0);
  const w = world();
  const msg = await w.say("2");
  const delivered = await failThen(mode, msg, w, () => companyStatus(DEMO_2, status));
  expect(delivered).toHaveLength(1);
  if (status === "somente leitura")
    expect(delivered[0]?.text).toBe(
      "Pronto! Seus próximos lançamentos vão para Restaurante Demo 2.",
    );
  else expect(delivered[0]?.text).not.toContain("Demo");
  expect(await openQuestions()).toBe(0);
});

it.each(["retry", "F10"])(
  "%s: R11 confirmação não nomeia a unidade escolhida que foi inativada",
  (mode) =>
    withUnitList(async (phone) => {
      try {
        const w = world({ phone });
        const msg = await w.say("2");
        const delivered = await failThen(mode, msg, w, () => unitStatus("Praia", "inactive"));
        expect(delivered).toEqual([{ purpose: "notice", text: expect.any(String) }]);
        expect(delivered[0]?.text).not.toContain("Praia");
        expect(await openQuestions()).toBe(0);
      } finally {
        await unitStatus("Praia", "active");
      }
    }),
);

it("retry: R11 confirmação de unidade renomeada não cita o nome antigo", () =>
  withUnitList(async (phone) => {
    const rename = (from: string, to: string) =>
      db.admin.query("update units set name=$3 where tenant_id=$1 and name=$2", [DEMO, from, to]);
    try {
      const w = world({ phone });
      const msg = await w.say("2");
      const delivered = await failThen("retry", msg, w, () => rename("Praia", "Orla"));
      expect(delivered).toEqual([
        { purpose: "notice", text: "Pronto! Sua escolha foi registrada." },
      ]);
    } finally {
      await rename("Orla", "Praia");
    }
  }));

const dropCompany = (how: string) =>
  how === "vínculo revogado"
    ? db.admin.query(
        "update memberships set status='deactivated',deactivated_at=now() where tenant_id=$1 and user_id=(select id from users where phone_e164=$2)",
        [DEMO_2, DEV_PHONES.twoRestaurants],
      )
    : companyStatus(DEMO_2, "canceled");

it.each([
  ["vínculo revogado", "antes do envio"],
  ["empresa cancelada", "antes do envio"],
  ["vínculo revogado", "retry"],
  ["empresa cancelada", "retry"],
  ["empresa cancelada", "F10"],
])("R11 lista de empresas omite a opção que perdeu acesso: %s (%s)", async (how, when) => {
  const now = when === "antes do envio";
  const w = world(now ? { afterOpen: () => dropCompany(how) } : {});
  const msg = await w.say("trocar empresa");
  if (now) await msg.run(0);
  else await failThen(when, msg, w, () => dropCompany(how));
  // Na F10, o aviso da falha definitiva sai antes da lista.
  const sent = (await replies(msg.id)).at(-1);
  expect(sent).toMatchObject({ purpose: "question" });
  expect(sent.text).toContain("1. Restaurante Demo");
  expect(sent.text).not.toContain("Demo 2");
});

it.each(["2", "9"])("R11 resposta %s não reapresenta empresa cancelada", async (answer) => {
  await (await world().say("trocar empresa")).run(0);
  await companyStatus(DEMO_2, "canceled");
  const msg = await world().say(answer);
  await msg.run(0);
  const [sent] = await replies(msg.id);
  expect(sent.text).toContain("1. Restaurante Demo");
  expect(sent.text).not.toContain("Demo 2");
  expect(await preferredTenants()).toEqual([]);
});

it.each(["antes do envio", "retry", "F10"])(
  "R11 lista de unidades omite a opção perdida e mantém o número da restante (%s)",
  async (when) => {
    const phone = DEV_PHONES.staff;
    await linkPraia(phone);
    // A opção perdida não é a padrão: perder a padrão encerra a mensagem como sem acesso.
    await defaultTo("Praia", phone);
    try {
      const now = when === "antes do envio";
      const w = world({ phone, ...(now ? { afterOpen: () => unlinkMatriz(phone) } : {}) });
      const msg = await w.say("trocar unidade");
      if (now) await msg.run(0);
      else await failThen(when, msg, w, () => unlinkMatriz(phone));
      const sent = (await replies(msg.id)).at(-1);
      expect(sent).toMatchObject({ purpose: "question" });
      expect(sent.text).toContain("2. Praia");
      expect(sent.text).not.toContain("Matriz");
      const answer = await world({ phone }).say("2");
      await answer.run(0);
      expect(await replies(answer.id)).toEqual([{ purpose: "notice", text: switchedToPraia }]);
    } finally {
      await linkMatriz(phone);
      await defaultTo("Matriz", phone);
      await unlinkPraia(phone);
    }
  },
);

it("R11 papel que virou contador antes da gravação não recebe a preferência", async () => {
  await (await world().say("trocar empresa")).run(0);
  const mine = "tenant_id=$1 and user_id=(select id from users where phone_e164=$2)";
  const link = [DEMO_2, DEV_PHONES.twoRestaurants];
  const role = (value: string) =>
    db.admin.query(`update memberships set role=$3 where ${mine}`, [...link, value]);
  const { rows } = await db.admin.query(`select role from memberships where ${mine}`, link);
  try {
    const msg = await world({ beforeApply: () => role("accountant") }).say("2");
    await msg.run(0);
    expect(await preferredTenants()).toEqual([]);
    const [sent] = await replies(msg.id);
    expect(sent.text).not.toContain("Demo 2");
  } finally {
    await role(rows[0].role);
  }
});

/** Retomada sem envio anterior pendente: retentativa da fila ou reprocessamento da equipe (F10). */
async function resume(mode: string, msg: { id: string; run: (retry: number) => Promise<unknown> }) {
  if (mode === "F10") {
    await db.admin.query("update inbound_messages set status='failed' where id=$1", [msg.id]);
    await requeue(msg.id);
  }
  return msg.run(mode === "retry" ? 1 : 0);
}
const questionRows = async () =>
  (
    await db.admin.query(
      "select status from pending_questions where draft->>'kind' is null order by created_at",
    )
  ).rows.map((row) => row.status);
const incomplete = () => ({
  result: register([extracted({ total_cents: null, missing_fields: ["amount"] })]),
});

const lateNotice = {
  purpose: "notice",
  text: "Não consegui responder esta mensagem na hora. Se faltou algum lançamento dela, mande de novo.",
};

/** Troca recusada enquanto há pergunta que ainda vale. */
const switchLater = {
  purpose: "notice",
  text: "Há uma pergunta em aberto. Responda ou envie ‘cancelar’ antes de trocar.",
};

it.each([
  ["cancelled", "retry"],
  ["cancelled", "F10"],
  ["answered", "retry"],
  ["answered", "F10"],
  ["vencida", "retry"],
  ["vencida", "F10"],
])("R12 ambígua com pergunta %s não volta à extração (%s)", (status, mode) =>
  withSharedAlias(async () => {
    const w = world({ extractions: [expense] });
    const msg = await w.say("paguei camarão no litoral");
    await assignTo(msg.id, DEMO);
    await db.admin.query(
      `insert into pending_questions(id,tenant_id,user_id,inbound_message_id,draft,question,status,expires_at)
       select $2,tenant_id,user_id,id,'{"originalText":"x"}'::jsonb,'Qual o valor?',$3,now()-interval '1 minute'
       from inbound_messages where id=$1`,
      [msg.id, uuidv7(), status === "vencida" ? "open" : status],
    );
    await resume(mode, msg);
    expect(w.extractor.calls).toHaveLength(0);
    expect(await entryState()).toEqual([]);
    expect(await questionRows()).toHaveLength(1);
    expect(await replies(msg.id)).toEqual(status === "cancelled" ? [] : [lateNotice]);
  }),
);

it.each(["retry", "F10"])(
  "R12 pergunta cancelada não é reaberta na retomada (%s)",
  async (mode) => {
    const w = world({ extractions: [incomplete(), incomplete()] });
    const msg = await w.say("paguei café");
    w.failNextSend();
    await expect(msg.run(mode === "retry" ? 0 : 5)).rejects.toThrow();
    await (await world().say("cancelar")).run(0);
    if (mode === "F10") await requeue(msg.id);
    await msg.run(mode === "retry" ? 1 : 0);
    expect(w.extractor.calls).toHaveLength(1);
    expect(await questionRows()).toEqual(["cancelled"]);
  },
);

it("R12 confirmação devida sai sem IA mesmo com consulta aberta depois", async () => {
  const w = world({ extractions: [expense] });
  const msg = await w.say("paguei camarão");
  w.failNextSend();
  await expect(msg.run(0)).rejects.toThrow();
  const asking = world({
    extractions: [{ result: queryIntent }],
    queries: [{ result: { kind: "ask", question: "De qual período?" } }],
  });
  await (await asking.say("quanto gastei?")).run(0);
  await msg.run(1);
  expect(w.extractor.calls).toHaveLength(1);
  expect(w.interpreter.calls).toHaveLength(0);
  expect((await replies(msg.id)).filter((r) => r.purpose === "confirmation")).toHaveLength(1);
  expect(await entryState()).toHaveLength(1);
});

const appliedText =
  "Sua troca já tinha sido registrada. Para mudar de novo, mande 'trocar unidade' ou 'trocar empresa'.";

it.each(["retry", "F10"])(
  "R12 a confirmação antiga não fecha a lista com resposta mais nova pendente (%s)",
  (mode) =>
    withUnitList(async (phone) => {
      const w = world({ phone });
      const old = await w.say("2");
      w.failNextSend();
      await expect(old.run(mode === "retry" ? 0 : 5)).rejects.toThrow();
      const recent = await w.say("1");
      w.failNextSend();
      await expect(recent.run(mode === "retry" ? 0 : 5)).rejects.toThrow();
      if (mode === "F10") await requeue(old.id);
      await old.run(mode === "retry" ? 1 : 0);
      expect((await replies(old.id)).at(-1)).toEqual({ purpose: "notice", text: supersededText });
      expect(await openQuestions()).toBe(1);
      expect(await defaultUnit(phone)).toBe("Matriz");
      if (mode === "F10") await requeue(recent.id);
      await recent.run(mode === "retry" ? 1 : 0);
      expect((await replies(recent.id)).at(-1)?.text).toContain("Matriz");
      expect(await openQuestions()).toBe(0);
      expect(await defaultUnit(phone)).toBe("Matriz");
    }),
);

it("R12 falha ao fechar a resposta nova: a antiga não fecha no lugar dela", () =>
  withUnitList(async (phone) => {
    const older = await world({ phone, failFirst: true }).say("2");
    await expect(older.run(0)).rejects.toThrow();
    const recent = await world({ phone, failClose: true }).say("1");
    await expect(recent.run(0)).rejects.toThrow();
    await older.run(1);
    expect(await openQuestions()).toBe(1);
    await recent.run(1);
    expect(await replies(recent.id)).toHaveLength(1);
    expect(await openQuestions()).toBe(0);
    expect(await defaultUnit(phone)).toBe("Matriz");
  }));

it.each(["retry", "F10"])(
  "R12 cancelar com a confirmação pendente diz que a troca foi registrada (%s)",
  (mode) =>
    withUnitList(async (phone) => {
      const w = world({ phone });
      const msg = await w.say("2");
      w.failNextSend();
      await expect(msg.run(mode === "retry" ? 0 : 5)).rejects.toThrow();
      const cancel = await world({ phone }).say("cancelar");
      await cancel.run(0);
      expect(await replies(cancel.id)).toEqual([{ purpose: "notice", text: appliedText }]);
      expect(await openQuestions()).toBe(0);
      if (mode === "F10") await requeue(msg.id);
      await msg.run(mode === "retry" ? 1 : 0);
      expect((await replies(msg.id)).at(-1)).toEqual({ purpose: "notice", text: switchedToPraia });
      expect(await defaultUnit(phone)).toBe("Praia");
    }),
);

it.each(["retry", "F10"])(
  "R12 lançamento novo com a confirmação pendente não diz que a troca foi descartada (%s)",
  (mode) =>
    withUnitList(async (phone) => {
      const w = world({ phone });
      const msg = await w.say("2");
      w.failNextSend();
      await expect(msg.run(mode === "retry" ? 0 : 5)).rejects.toThrow();
      const next = await world({ phone, extractions: [expense] }).say("paguei camarão");
      await next.run(0);
      const texts = (await replies(next.id)).map((r) => r.text);
      expect(texts[0]).toBe(appliedText);
      expect(texts[1]).toContain("Praia");
      expect(await openQuestions()).toBe(0);
      if (mode === "F10") await requeue(msg.id);
      await msg.run(mode === "retry" ? 1 : 0);
      expect((await replies(msg.id)).at(-1)).toEqual({ purpose: "notice", text: switchedToPraia });
      expect(await defaultUnit(phone)).toBe("Praia");
      expect(await entryState()).toHaveLength(1);
    }),
);

it("R12 cancelar depois de trocar de empresa não anuncia descarte", async () => {
  await (await world().say("trocar empresa")).run(0);
  const msg = await world({ failFirst: true }).say("2");
  await expect(msg.run(0)).rejects.toThrow();
  const cancel = await world().say("cancelar");
  await cancel.run(0);
  expect(await replies(cancel.id)).toEqual([
    { purpose: "notice", text: "Não há nenhuma pergunta aberta para cancelar." },
  ]);
  await msg.run(1);
  expect(await preferredTenants()).toEqual([DEMO_2]);
});

const blockedNotice = {
  purpose: "notice",
  text: "Não foi possível registrar pela conta no momento.",
};
/** A resposta por número depois de um recorte não confirmado não pode alterar a preferência. */
async function answerAfterwards(phone: string) {
  const extractions = [{ result: { ...queryIntent, intent: "out_of_scope" as const } }];
  await (await world({ phone, extractions }).say("2")).run(0);
}

it.each(["primeiro envio", "retry do aviso"])(
  "R12 recorte indisponível no primeiro envio: aviso neutro e lista descartada (%s)",
  async (when) => {
    const retried = when !== "primeiro envio";
    const w = world({ afterOpen: () => companyStatus(DEMO, "canceled"), failFirst: retried });
    const msg = await w.say("trocar empresa");
    if (retried) {
      await expect(msg.run(0)).rejects.toThrow();
      await msg.run(1);
    } else await msg.run(0);
    expect(await replies(msg.id)).toEqual([blockedNotice]);
    expect(await openQuestions()).toBe(0);
    await companyStatus(DEMO, "active");
    await answerAfterwards(DEV_PHONES.twoRestaurants);
    expect(await preferredTenants()).toEqual([]);
  },
);

it.each(["retry", "F10"])(
  "R12 recorte indisponível na retentativa da lista: aviso neutro e lista descartada (%s)",
  async (mode) => {
    const w = world();
    const msg = await w.say("trocar empresa");
    const delivered = await failThen(mode, msg, w, () => companyStatus(DEMO, "canceled"));
    expect(delivered).toEqual([blockedNotice]);
    expect(await openQuestions()).toBe(0);
  },
);

const statusOf = async (id: string) =>
  (
    await db.admin.query("select status from pending_questions where inbound_message_id=$1", [id])
  ).rows.map((row) => row.status);

it.each(["retry", "F10"])(
  "R13 vínculo perdido antes da retentativa: a lista nunca entregue é descartada (%s)",
  async (mode) => {
    const other = await world({ phone: DEV_PHONES.staff, extractions: [incomplete()] }).say(
      "paguei café",
    );
    await other.run(0);
    const w = world();
    const msg = await w.say("trocar empresa");
    w.failNextSend();
    await expect(msg.run(mode === "retry" ? 0 : 5)).rejects.toThrow();
    await revoke();
    if (mode === "F10") await requeue(msg.id);
    await msg.run(mode === "retry" ? 1 : 0);
    expect(await statusOf(msg.id)).toEqual(["cancelled"]);
    expect(await statusOf(other.id)).toEqual(["open"]);
    expect((await replies(msg.id)).filter((r) => r.purpose === "question")).toEqual([]);

    await db.admin.query("update memberships set status='active',deactivated_at=null");
    const again = await world().say("trocar empresa");
    await again.run(0);
    expect((await replies(again.id)).map((r) => r.purpose)).toEqual(["question"]);
    expect(await statusOf(again.id)).toEqual(["open"]);
    expect(await statusOf(other.id)).toEqual(["open"]);
    expect(await preferredTenants()).toEqual([]);
  },
);

it("R12 número antes de a lista chegar não aplica opção nunca vista", () =>
  withUnitList(async (phone) => {
    await db.admin.query("update pending_questions set status='cancelled'");
    const list = await world({ phone, failFirst: true }).say("trocar unidade");
    await expect(list.run(0)).rejects.toThrow();
    const answer = await world({ phone }).say("2");
    await answer.run(0);
    expect(await defaultUnit(phone)).toBe("Matriz");
    expect((await replies(answer.id))[0].text).toContain("Não consegui trocar");
    await list.run(1);
    expect(await replies(list.id)).toEqual([]);
    expect(await openQuestions()).toBe(0);
  }));

it.each(["150", "2"])(
  "R12 resposta %s já gravada não é relida como opção da lista aberta depois",
  async (answer) => {
    const phone = DEV_PHONES.staff;
    await linkPraia(phone);
    await defaultTo("Matriz", phone);
    try {
      await (await world({ phone, extractions: [incomplete()] }).say("paguei café")).run(0);
      const w = world({ phone, extractions: [expense] });
      const msg = await w.say(answer);
      w.failNextSend();
      await expect(msg.run(0)).rejects.toThrow();
      await (await world({ phone }).say("trocar unidade")).run(0);
      await msg.run(1);
      expect((await replies(msg.id)).map((r) => r.purpose)).toEqual(["confirmation"]);
      expect(w.extractor.calls).toHaveLength(1);
      expect(await defaultUnit(phone)).toBe("Matriz");
      expect(await openQuestions()).toBe(1);
      expect(await entryState()).toHaveLength(1);
    } finally {
      await defaultTo("Matriz", phone);
      await unlinkPraia(phone);
    }
  },
);

const unclear = {
  result: { ...queryIntent, intent: "unclear" as const, question: "O que foi pago?" },
};

it.each(["retry", "F10"])(
  "R12 pergunta nunca entregue e encerrada por outra mensagem avisa sem IA (%s)",
  async (mode) => {
    const w = world({ extractions: [unclear] });
    const msg = await w.say("paguei o fornecedor");
    w.failNextSend();
    await expect(msg.run(mode === "retry" ? 0 : 5)).rejects.toThrow();
    // Outra mensagem que precisa perguntar toma o lugar da que nunca saiu.
    await (await world({ extractions: [incomplete()] }).say("paguei pão")).run(0);
    if (mode === "F10") await requeue(msg.id);
    await msg.run(mode === "retry" ? 1 : 0);
    const sent = (await replies(msg.id)).filter((r) => !r.text.startsWith("Tive um problema"));
    // O aviso de falha definitiva sai sem empresa: não conta como retorno sob a RLS.
    expect(sent).toEqual([lateNotice]);
    await db.admin.query("update inbound_messages set status='processing' where id=$1", [msg.id]);
    await msg.run(2);
    expect((await replies(msg.id)).filter((r) => r.text === lateNotice.text)).toHaveLength(1);
    expect(w.extractor.calls).toHaveLength(1);
    expect(await entryState()).toHaveLength(0);
  },
);

it.each(["retry", "F10"])(
  "R12 ambígua com pergunta aberta e não enviada só reenvia a pergunta (%s)",
  (mode) =>
    withSharedAlias(async () => {
      const w = world({ extractions: [expense] });
      const msg = await w.say("paguei camarão no litoral");
      await assignTo(msg.id, DEMO);
      await db.admin.query(
        `insert into pending_questions(id,tenant_id,user_id,inbound_message_id,draft,question,status,expires_at)
         select $2,tenant_id,user_id,id,'{"originalText":"x"}'::jsonb,'Qual o valor?','open',now()+interval '1 hour'
         from inbound_messages where id=$1`,
        [msg.id, uuidv7()],
      );
      await resume(mode, msg);
      expect(await replies(msg.id)).toEqual([{ purpose: "question", text: "Qual o valor?" }]);
      expect(w.extractor.calls).toHaveLength(0);
    }),
);

/** A primeira tentativa abre a pergunta e o envio falha; na retomada, `meanwhile` roda uma vez. */
async function interruptedQuestion(
  mode: string,
  hook: "afterDecision" | "afterPendingCheck",
  change: (messageId: string, advance: (ms: number) => void) => Promise<unknown>,
  input: "texto" | "áudio" = "texto",
) {
  // O relógio avança mais de um dia: o teste gratuito não pode vencer junto.
  await db.admin.query("update tenants set trial_ends_at=now()+interval '30 days'");
  let offset = 0;
  const script: Script = {
    extractions: [incomplete(), expense],
    transcripts: [{ text: "paguei café" }],
    now: () => new Date(Date.now() + offset),
  };
  const w = world(script);
  const msg = input === "texto" ? await w.say("paguei café") : await w.media("audio");
  w.failNextSend();
  await expect(msg.run(mode === "retry" ? 0 : 5)).rejects.toThrow();
  // Só o consumo desta mensagem: outra, legítima, pode usar IA no meio.
  const usageOf = async () =>
    (await db.admin.query("select id from ai_usage where inbound_message_id=$1", [msg.id]))
      .rowCount;
  const usage = await usageOf();
  let fired = false;
  script[hook] = async () => {
    if (fired) return;
    fired = true;
    await change(msg.id, (ms) => {
      offset += ms;
    });
  };
  const before = w.attempts.length;
  await resume(mode, msg);
  expect(w.extractor.calls).toHaveLength(1);
  expect(await entryState()).toEqual([]);
  expect(await usageOf()).toBe(usage);
  return {
    msg,
    attempted: w.attempts.slice(before),
    sent: (await replies(msg.id)).filter((r) => !r.text.startsWith("Tive um problema")),
  };
}
const PAST_TTL_MS = 25 * 60 * 60 * 1000;
const closeAs = (status: string) => (id: string) =>
  db.admin.query("update pending_questions set status=$2 where inbound_message_id=$1", [
    id,
    status,
  ]);

it.each(["retry", "F10"])(
  "R13 pergunta que vence entre as leituras não volta à extração (%s)",
  async (mode) => {
    const { msg, sent, attempted } = await interruptedQuestion(
      mode,
      "afterDecision",
      async (_, advance) => advance(PAST_TTL_MS),
    );
    // 25 h sem mensagem nova: a janela fechou e nada é tentado (RF15.R3, RF11.R10).
    expect(attempted).toEqual([]);
    expect(sent).toEqual([]);
    expect(await statusOf(msg.id)).toContain("open");
    expect(await inboundStatus(msg.id)).toBe("processed");
  },
);

it.each(["retry", "F10"])(
  "R13 áudio com pergunta que vence não é reinterpretado (%s)",
  async (mode) => {
    const { msg, sent, attempted } = await interruptedQuestion(
      mode,
      "afterDecision",
      async (_, advance) => advance(PAST_TTL_MS),
      "áudio",
    );
    expect(attempted).toEqual([]);
    expect(sent).toEqual([]);
    expect(await inboundStatus(msg.id)).toBe("processed");
  },
);

const inboundStatus = async (id: string) =>
  (await db.admin.query("select status from inbound_messages where id=$1", [id])).rows[0].status;
const expireQuestion = (id: string) =>
  db.admin.query(
    "update pending_questions set expires_at=now()-interval '1 minute' where inbound_message_id=$1",
    [id],
  );
/** Simula a chegada em outro momento: o recebimento é imutável no produto. */
async function receivedIn(id: string, interval: string) {
  const { rows } = await db.admin.query("select now()+$1::interval as at", [interval]);
  await receivedAt(id, rows[0].at);
}
async function receivedAt(id: string, at: Date) {
  await db.admin.query("alter table inbound_messages disable trigger preserve_inbound_route");
  try {
    await db.admin.query("update inbound_messages set received_at=$2 where id=$1", [id, at]);
  } finally {
    await db.admin.query("alter table inbound_messages enable trigger preserve_inbound_route");
  }
}

it.each(["retry", "F10"])("R14 pergunta vencida com a janela aberta avisa (%s)", async (mode) => {
  const { sent } = await interruptedQuestion(mode, "afterDecision", expireQuestion);
  expect(sent).toEqual([lateNotice]);
});

it.each(["retry", "F10"])(
  "R14 mensagem mais nova do mesmo número renova a janela do aviso (%s)",
  async (mode) => {
    const { sent } = await interruptedQuestion(mode, "afterDecision", async (id, advance) => {
      advance(PAST_TTL_MS);
      await expireQuestion(id);
      const newer = await world({ now: () => new Date(Date.now() + PAST_TTL_MS) }).say("ajuda");
      await receivedIn(newer.id, "25 hours");
    });
    expect(sent).toEqual([lateNotice]);
  },
);

it.each(["retry", "F10"])(
  "R14 mensagem de outro número não renova a janela do aviso (%s)",
  async (mode) => {
    const { attempted } = await interruptedQuestion(mode, "afterDecision", async (_, advance) => {
      advance(PAST_TTL_MS);
      const other = await world({
        phone: DEV_PHONES.staff,
        now: () => new Date(Date.now() + PAST_TTL_MS),
      }).say("ajuda");
      await receivedIn(other.id, "25 hours");
    });
    expect(attempted).toEqual([]);
  },
);

it.each(["retry", "F10"])(
  "R14 aviso já preparado não sai se a janela vence antes da entrega (%s)",
  async (mode) => {
    await db.admin.query("update tenants set trial_ends_at=now()+interval '30 days'");
    let offset = 0;
    const script: Script = {
      extractions: [incomplete(), expense],
      now: () => new Date(Date.now() + offset),
    };
    const w = world(script);
    const msg = await w.say("paguei café");
    w.failNextSend();
    await expect(msg.run(0)).rejects.toThrow();
    await expireQuestion(msg.id);
    // O aviso fica preparado e o envio dele também falha.
    w.failNextSend();
    await expect(msg.run(mode === "retry" ? 1 : 5)).rejects.toThrow();
    expect(w.attempts.at(-1)).toBe(lateNotice.text);
    offset = PAST_TTL_MS;
    const before = w.attempts.length;
    if (mode === "F10") await requeue(msg.id);
    await msg.run(mode === "retry" ? 2 : 0);
    expect(w.attempts.slice(before)).toEqual([]);
    expect(await inboundStatus(msg.id)).toBe("processed");
    expect(w.extractor.calls).toHaveLength(1);
    expect(await entryState()).toEqual([]);
  },
);

it.each([
  ["answered", "retry"],
  ["answered", "F10"],
  ["cancelled", "retry"],
  ["cancelled", "F10"],
])("R13 pergunta que fecha entre as leituras (%s, %s) é decisão terminal", async (status, mode) => {
  const { sent } = await interruptedQuestion(mode, "afterDecision", closeAs(status));
  expect(sent).toEqual(status === "cancelled" ? [] : [lateNotice]);
});

it.each(["retry", "F10"])(
  "R13 retomada não responde a pergunta aberta depois por outra mensagem (%s)",
  async (mode) => {
    let later = "";
    const { sent } = await interruptedQuestion(mode, "afterDecision", async () => {
      const next = await world({ extractions: [incomplete()] }).say("paguei pão");
      later = next.id;
      await next.run(0);
    });
    expect(sent.filter((r) => r.purpose !== "notice")).toEqual([]);
    expect(await statusOf(later)).toEqual(["open"]);
  },
);

it("R13 pergunta que fecha depois de conferir a pendência: a resposta segue sozinha", async () => {
  const first = await world({ extractions: [incomplete()] }).say("paguei café");
  await first.run(0);
  let fired = 0;
  const w = world({
    extractions: [gelo],
    afterPendingCheck: async () => {
      fired++;
      await closeAs("answered")(first.id);
    },
  });
  const answer = await w.say("50");
  await answer.run(0);
  expect(fired).toBe(1);
  expect(w.extractor.calls).toEqual([expect.objectContaining({ text: "50" })]);
  expect((await history()).map((row) => row.inbound)).toEqual([answer.id]);
});

it.each(["retry", "F10"])(
  "R13 pergunta própria aberta é entregue uma vez, mesmo com o limite de uso atingido (%s)",
  async (mode) => {
    const script: Script = { extractions: [incomplete()] };
    const w = world(script);
    const msg = await w.say("paguei café");
    w.failNextSend();
    await expect(msg.run(mode === "retry" ? 0 : 5)).rejects.toThrow();
    script.limit = 0;
    await resume(mode, msg);
    await db.admin.query("update inbound_messages set status='processing' where id=$1", [msg.id]);
    await msg.run(2);
    const sent = (await replies(msg.id)).filter((r) => !r.text.startsWith("Tive um problema"));
    expect(sent.map((r) => r.purpose)).toEqual(["question"]);
    expect(w.extractor.calls).toHaveLength(1);
    expect(await statusOf(msg.id)).toEqual(["open"]);
  },
);

it.each(["retry", "F10"])(
  "R13 vínculo perdido entre as leituras não entrega a pergunta nem interpreta (%s)",
  async (mode) => {
    const { msg, sent } = await interruptedQuestion(mode, "afterDecision", () => revoke());
    expect(sent).toEqual([blockedNotice]);
    expect(await statusOf(msg.id)).toEqual(["cancelled"]);
  },
);

const reactivate = () =>
  db.admin.query(
    "update memberships set status='active',deactivated_at=null where tenant_id=$1 and user_id=(select id from users where phone_e164=$2)",
    [DEMO, DEV_PHONES.twoRestaurants],
  );
/** Resposta curta depois do acesso voltar: o rascunho recusado não pode entrar nela. */
async function shortAnswerAfterwards() {
  const before = await history();
  const w = world({ extractions: [gelo] });
  const answer = await w.say("50");
  await answer.run(0);
  // Sozinha: rascunho reaproveitado chegaria junto do JSON dos itens e da pergunta.
  expect(w.extractor.calls).toEqual([expect.objectContaining({ text: "50" })]);
  // Só a mensagem nova grava: nada a mais na origem impedida.
  const added = (await history()).filter((row) => !before.some((old) => old.id === row.id));
  expect(added.map((row) => row.inbound)).toEqual([answer.id]);
  expect((await history()).filter((row) => row.inbound !== answer.id)).toEqual(before);
}
const gelo = { result: register([extracted({ description: "Gelo", total_cents: 5000 })]) };
/** Lançamentos com a origem e a contagem de versões, em ordem estável. */
const history = async () =>
  (
    await db.admin.query(
      `select e.id, e.inbound_message_id as inbound, e.amount_cents, e.version,
         (select count(*)::int from entry_versions v where v.entry_id=e.id) as versions
       from entries e order by e.id`,
    )
  ).rows;

it.each([
  ["texto", "retry"],
  ["texto", "F10"],
  ["áudio", "retry"],
  ["áudio", "F10"],
])("R14 rascunho nunca perguntado morre com o vínculo perdido (%s, %s)", async (input, mode) => {
  const other = await world({ phone: DEV_PHONES.staff, extractions: [incomplete()] }).say(
    "comprei gelo",
  );
  await other.run(0);
  const w = world({ extractions: [incomplete()], transcripts: [{ text: "paguei café" }] });
  const msg = input === "texto" ? await w.say("paguei café") : await w.media("audio");
  w.failNextSend();
  await expect(msg.run(mode === "retry" ? 0 : 5)).rejects.toThrow();
  await revoke();
  if (mode === "F10") await requeue(msg.id);
  await msg.run(mode === "retry" ? 1 : 0);
  expect(await statusOf(msg.id)).toEqual(["cancelled"]);
  expect(await statusOf(other.id)).toEqual(["open"]);
  await reactivate();
  await shortAnswerAfterwards();
  expect(await statusOf(other.id)).toEqual(["open"]);
});

it.each(["retry", "F10"])(
  "R14 pergunta já entregue continua aberta quando o vínculo se perde (%s)",
  async (mode) => {
    const w = world({ extractions: [incomplete()], failMark: true });
    const msg = await w.say("paguei café");
    await expect(msg.run(mode === "retry" ? 0 : 5)).rejects.toThrow();
    await revoke();
    if (mode === "F10") await requeue(msg.id);
    await msg.run(mode === "retry" ? 1 : 0);
    expect(await statusOf(msg.id)).toEqual(["open"]);
  },
);

const partial = () => ({
  result: register([
    extracted({ supplier_hint: "Fornecedor Novo" }),
    extracted({ total_cents: null, missing_fields: ["amount"] }),
  ]),
});

// Só a retentativa da fila: a F10 não reprocessa mensagem com lançamento gravado.
it.each(["vínculo revogado", "empresa cancelada", "empresa cancelada durante a retomada"])(
  "R14 lançamento gravado, pergunta nunca enviada e %s",
  async (how) => {
    const script: Script = { extractions: [partial()] };
    const w = world(script);
    const msg = await w.say("paguei café");
    w.failNextSend();
    await expect(msg.run(0)).rejects.toThrow();
    const lose = () => (how === "vínculo revogado" ? revoke() : companyStatus(DEMO, "canceled"));
    if (how.endsWith("durante a retomada")) script.afterDecision = lose;
    else await lose();
    await msg.run(1);
    expect(await statusOf(msg.id)).toEqual(["cancelled"]);
    expect(await entryState()).toHaveLength(1);
    await reactivate();
    await companyStatus(DEMO, "active");
    await shortAnswerAfterwards();
  },
);

it("R14 acesso perdido entre a confirmação e a pergunta descarta o rascunho", async () => {
  const w = world({
    extractions: [partial()],
    afterSend: async (purpose) => {
      if (purpose === "confirmation") await companyStatus(DEMO, "canceled");
    },
  });
  const msg = await w.say("paguei café");
  await msg.run(0);
  expect((await replies(msg.id)).map((r) => r.purpose)).toEqual(["confirmation", "notice"]);
  expect(await statusOf(msg.id)).toEqual(["cancelled"]);
  await companyStatus(DEMO, "active");
  await shortAnswerAfterwards();
});

it("R14 pergunta de consulta nunca enviada morre se o acesso cai entre as leituras", async () => {
  const script: Script = {
    extractions: [{ result: queryIntent }],
    queries: [{ result: { kind: "ask", question: "De qual período?" } }],
  };
  const w = world(script);
  const msg = await w.say("quanto gastei?");
  w.failNextSend();
  await expect(msg.run(0)).rejects.toThrow();
  script.afterDecision = () => revoke();
  await msg.run(1);
  expect(await statusOf(msg.id)).toContain("cancelled");
  expect(await statusOf(msg.id)).not.toContain("open");
});

it.each([
  ["antes da retentativa", "retry"],
  ["antes da retentativa", "F10"],
  ["entre as leituras", "retry"],
  ["entre as leituras", "F10"],
])("R14 teste vencido %s: a pergunta não sai e o rascunho cai (%s)", async (when, mode) => {
  const script: Script = { extractions: [incomplete()] };
  const w = world(script);
  const msg = await w.say("paguei café");
  w.failNextSend();
  await expect(msg.run(mode === "retry" ? 0 : 5)).rejects.toThrow();
  if (when === "entre as leituras") script.afterDecision = expire;
  else await expire();
  await resume(mode, msg);
  const sent = (await replies(msg.id)).filter((r) => !r.text.startsWith("Tive um problema"));
  expect(sent).toEqual([{ purpose: "notice", text: trialNotice }]);
  expect(await statusOf(msg.id)).toEqual(["cancelled"]);
  await activate();
  await shortAnswerAfterwards();
});

const remainderRefused = (refusal: string) => ({
  purpose: "notice",
  text: `O que já foi registrado continua valendo. O que faltava completar não foi registrado. ${refusal}`,
});
const sentOf = async (id: string) =>
  (await replies(id)).filter((r) => !r.text.startsWith("Tive um problema"));

it.each([
  ["incompleta", incomplete()],
  ["unclear", unclear],
])("R15 D1 %s: vence entre a gravação e o primeiro envio da pergunta", async (_, extraction) => {
  const w = world({ extractions: [extraction], afterRegister: expire });
  const msg = await w.say("paguei café");
  await msg.run(0);
  expect(await sentOf(msg.id)).toEqual([{ purpose: "notice", text: trialNotice }]);
  expect(w.attempts).toEqual([trialNotice]);
  expect(await statusOf(msg.id)).toEqual(["cancelled"]);
  expect(await history()).toEqual([]);
  expect(await state(msg.id)).toMatchObject({ write_blocked: true, status: "processed" });
  await activate();
  await shortAnswerAfterwards();
});

it.each(["antes do retry", "durante a retomada"])(
  "R15 D1 lote parcial, confirmação falhou, vence %s",
  async (when) => {
    const script: Script = { extractions: [partial()] };
    const w = world(script);
    const msg = await w.say("paguei café");
    w.failNextSend();
    await expect(msg.run(0)).rejects.toThrow();
    const saved = await history();
    expect(saved).toHaveLength(1);
    if (when === "antes do retry") await expire();
    else script.afterDecision = expire;
    await msg.run(1);
    const sent = await sentOf(msg.id);
    expect(sent.map((r) => r.purpose)).toEqual(["confirmation", "notice"]);
    expect(sent[1]).toEqual(remainderRefused(trialNotice));
    expect(await statusOf(msg.id)).toEqual(["cancelled"]);
    expect(await history()).toEqual(saved);
    expect(w.extractor.calls).toHaveLength(1);
    await activate();
    await shortAnswerAfterwards();
  },
);

it("R15 D1 lote parcial: vence entre a confirmação e a pergunta", async () => {
  const w = world({
    extractions: [partial()],
    afterSend: async (purpose) => {
      if (purpose === "confirmation") await expire();
    },
  });
  const msg = await w.say("paguei café");
  await msg.run(0);
  const sent = await sentOf(msg.id);
  expect(sent.map((r) => r.purpose)).toEqual(["confirmation", "notice"]);
  expect(sent[1]).toEqual(remainderRefused(trialNotice));
  expect(await statusOf(msg.id)).toEqual(["cancelled"]);
  await activate();
  await shortAnswerAfterwards();
});

it("R15 D1 o aviso do restante é entregue no retry se o envio dele falhar, uma vez", async () => {
  const w = world({
    extractions: [partial()],
    afterSend: async (purpose) => {
      if (purpose !== "confirmation") return;
      await expire();
      w.failNextSend();
    },
  });
  const msg = await w.say("paguei café");
  await expect(msg.run(0)).rejects.toThrow();
  await activate();
  await msg.run(1);
  await db.admin.query("update inbound_messages set status='processing' where id=$1", [msg.id]);
  await msg.run(2);
  const sent = await sentOf(msg.id);
  expect(sent.map((r) => r.purpose)).toEqual(["confirmation", "notice"]);
  expect(sent[1]).toEqual(remainderRefused(trialNotice));
  expect(await statusOf(msg.id)).toEqual(["cancelled"]);
});

it.each(["retry", "F10"])(
  "R15 D1 controle: pergunta de consulta sai em somente leitura (%s)",
  async (mode) => {
    const w = world({
      extractions: [{ result: queryIntent }],
      queries: [{ result: { kind: "ask", question: "De qual período?" } }],
    });
    const msg = await w.say("quanto gastei?");
    w.failNextSend();
    await expect(msg.run(mode === "retry" ? 0 : 5)).rejects.toThrow();
    await expire();
    await resume(mode, msg);
    expect((await sentOf(msg.id)).map((r) => r.purpose)).toEqual(["question"]);
    expect(await statusOf(msg.id)).toContain("open");
  },
);

it("R15 D1 controle: a confirmação do que foi gravado sai depois do vencimento", async () => {
  const w = world({ extractions: [expense] });
  const msg = await w.say("paguei camarão");
  w.failNextSend();
  await expect(msg.run(0)).rejects.toThrow();
  await expire();
  await msg.run(1);
  expect((await sentOf(msg.id)).map((r) => r.purpose)).toEqual(["confirmation"]);
});

/** A abre a pergunta de lançamento e o envio falha; a conta vence antes da retentativa. */
async function blockedDraft(script: Script = {}) {
  Object.assign(script, { extractions: [incomplete()] });
  const w = world(script);
  const msg = await w.say("paguei café");
  w.failNextSend();
  await expect(msg.run(0)).rejects.toThrow();
  await expire();
  return { w, msg };
}

it("R15 D2 resposta entre a decisão de bloqueio e a continuação não recebe o rascunho", async () => {
  const script: Script = {};
  const { msg } = await blockedDraft(script);
  let fired = 0;
  script.afterDecision = async () => {
    if (fired++) return;
    expect(await statusOf(msg.id)).toEqual(["cancelled"]);
    await activate();
    await shortAnswerAfterwards();
  };
  await msg.run(1);
  expect(fired).toBeGreaterThan(0);
  expect((await sentOf(msg.id)).map((r) => r.text)).toEqual([trialNotice]);
});

it("R15 D2 queda do worker depois da decisão: o rascunho já não vale", async () => {
  const script: Script = {};
  const { msg } = await blockedDraft(script);
  script.afterDecision = async () => {
    throw new Error("queda do worker");
  };
  await expect(msg.run(1)).rejects.toThrow("queda do worker");
  script.afterDecision = undefined;
  expect(await statusOf(msg.id)).toEqual(["cancelled"]);
  await activate();
  await shortAnswerAfterwards();
  await msg.run(2);
  expect((await sentOf(msg.id)).map((r) => r.text)).toEqual([trialNotice]);
});

it("R15 D2 pergunta que perde a validade antes do commit da resposta não grava nada dela", async () => {
  const first = await world({ extractions: [incomplete()] }).say("paguei café");
  await first.run(0);
  let fired = 0;
  const w = world({
    extractions: [expense, { result: { ...queryIntent, intent: "out_of_scope" } }],
    afterExtraction: async () => {
      if (fired++) return;
      await closeAs("cancelled")(first.id);
    },
  });
  const answer = await w.say("50");
  await expect(answer.run(0)).rejects.toThrow();
  expect(await history()).toEqual([]);
  expect(
    (await db.admin.query("select id from suppliers where name='Fornecedor Novo'")).rows,
  ).toEqual([]);
  expect(await replies(answer.id)).toEqual([]);
  const usage = async () =>
    (await db.admin.query("select id from ai_usage where inbound_message_id=$1", [answer.id]))
      .rowCount;
  expect(await usage()).toBe(1);
  await answer.run(1);
  expect(w.extractor.calls[1]).toMatchObject({ text: "50" });
  expect(await history()).toEqual([]);
  expect(await usage()).toBe(2);
});

it("R15 D2 sem impedimento: resposta não usa pergunta não entregue, e a reentrega continua", async () => {
  const a = world({ extractions: [incomplete()] });
  const msg = await a.say("paguei café");
  a.failNextSend();
  await expect(msg.run(0)).rejects.toThrow();
  await shortAnswerAfterwards();
  expect(await statusOf(msg.id)).toEqual(["open"]);
  await msg.run(1);
  expect((await sentOf(msg.id)).map((r) => r.purpose)).toEqual(["question"]);
});

it("R15 D2 pergunta nova substitui a não entregue, e a retomada antiga não volta por cima", async () => {
  const a = world({ extractions: [incomplete()] });
  const msg = await a.say("paguei café");
  a.failNextSend();
  await expect(msg.run(0)).rejects.toThrow();
  const b = world({ extractions: [incomplete()] });
  const newer = await b.say("paguei pão");
  await newer.run(0);
  expect(b.extractor.calls).toEqual([expect.objectContaining({ text: "paguei pão" })]);
  await msg.run(1);
  expect(await statusOf(newer.id)).toEqual(["open"]);
  // A segunda linha é o recibo do aviso tardio.
  expect(await statusOf(msg.id)).toEqual(["expired", "answered"]);
  expect(await sentOf(msg.id)).toEqual([lateNotice]);
});

it("R15 D2 mensagem antiga que falhou não responde a pergunta aberta depois", async () => {
  const a = world({ extractions: [expense] });
  const old = await a.say("paguei camarão");
  const b = await world({ extractions: [incomplete()] }).say("paguei pão");
  await b.run(0);
  await old.run(0);
  expect(a.extractor.calls).toEqual([expect.objectContaining({ text: "paguei camarão" })]);
  expect(await statusOf(b.id)).toEqual(["open"]);
});

it("R15 D2 troca de empresa com pergunta não entregue não a cala em silêncio", async () => {
  const a = world({ extractions: [incomplete()] });
  const msg = await a.say("paguei café");
  a.failNextSend();
  await expect(msg.run(0)).rejects.toThrow();
  const change = await world().say("trocar empresa");
  await change.run(0);
  // R18 F3: a pergunta ainda vai sair, então quem espera é a troca (RF15.R5 e R8).
  expect(await sentOf(change.id)).toEqual([switchLater]);
  await msg.run(1);
  expect((await sentOf(msg.id)).map((r) => r.purpose)).toEqual(["question"]);
  expect(await statusOf(msg.id)).toEqual(["open"]);
});

/** Deixa uma saída pendente, avança o relógio e devolve só o que se tentou depois. */
async function pendingQueryQuestion(mode: string, meanwhile: (advance: () => void) => unknown) {
  await db.admin.query("update tenants set trial_ends_at=now()+interval '30 days'");
  let offset = 0;
  const w = world({
    extractions: [{ result: queryIntent }],
    queries: [{ result: { kind: "ask", question: "De qual período?" } }],
    now: () => new Date(Date.now() + offset),
  });
  const msg = await w.say("quanto gastei?");
  w.failNextSend();
  await expect(msg.run(mode === "retry" ? 0 : 5)).rejects.toThrow();
  await meanwhile(() => {
    offset = PAST_TTL_MS;
  });
  const before = w.attempts.length;
  const usage = (await db.admin.query("select id from ai_usage")).rowCount;
  const quota = (await db.admin.query("select id from whatsapp_queries")).rowCount;
  await resume(mode, msg);
  expect((await db.admin.query("select id from ai_usage")).rowCount).toBe(usage);
  expect((await db.admin.query("select id from whatsapp_queries")).rowCount).toBe(quota);
  expect(await inboundStatus(msg.id)).toBe("processed");
  return w.attempts.slice(before);
}
const later = () => new Date(Date.now() + PAST_TTL_MS);

it.each(["retry", "F10"])(
  "R15 D3 aviso de pergunta de consulta vencida não sai fora da janela (%s)",
  async (mode) => {
    expect(await pendingQueryQuestion(mode, (advance) => advance())).toEqual([]);
  },
);
it.each(["retry", "F10"])(
  "R15 D3 mensagem nova do mesmo número reabre a janela (%s)",
  async (mode) => {
    const sent = await pendingQueryQuestion(mode, async (advance) => {
      advance();
      const newer = await world({ now: later }).say("ajuda");
      await receivedIn(newer.id, "25 hours");
    });
    expect(sent).toEqual([QUERY_RESEND_TEXT]);
  },
);
it.each(["retry", "F10"])(
  "R15 D3 mensagem de outro número não reabre a janela (%s)",
  async (mode) => {
    const sent = await pendingQueryQuestion(mode, async (advance) => {
      advance();
      const other = await world({ phone: DEV_PHONES.staff, now: later }).say("ajuda");
      await receivedIn(other.id, "25 hours");
    });
    expect(sent).toEqual([]);
  },
);

it.each(["retry", "F10"])("R15 D3 recusa preparada não sai depois da janela (%s)", async (mode) => {
  await expire();
  let offset = 0;
  const w = world({ extractions: [expense], now: () => new Date(Date.now() + offset) });
  const msg = await w.say("paguei camarão");
  w.failNextSend();
  await expect(msg.run(mode === "retry" ? 0 : 5)).rejects.toThrow();
  expect(w.attempts).toEqual([trialNotice]);
  offset = PAST_TTL_MS;
  await resume(mode, msg);
  expect(w.attempts).toEqual([trialNotice]);
  expect(await inboundStatus(msg.id)).toBe("processed");
  expect(w.extractor.calls).toHaveLength(1);
  expect(await history()).toEqual([]);
});

it.each([
  [24 * 60 * 60 * 1000 - 1, 1],
  [24 * 60 * 60 * 1000, 0],
])("R15 D3 janela contada do envio pela pessoa: %i ms depois", async (age, attempts) => {
  await db.admin.query("update tenants set trial_ends_at=now()+interval '30 days'");
  let at: number | null = null;
  const w = world({ now: () => (at === null ? new Date() : new Date(at)) });
  const msg = await w.say("ajuda");
  const sent = await db.admin.query(
    "select raw #>> '{message,timestamp}' as ts from inbound_messages where id=$1",
    [msg.id],
  );
  at = Number(sent.rows[0].ts) * 1000 + age;
  await msg.run(0);
  expect(w.attempts).toHaveLength(attempts);
  expect(await inboundStatus(msg.id)).toBe("processed");
});

it("R15 D3 aviso de falha definitiva não sai fora da janela", async () => {
  let offset = 0;
  const script: Script = { now: () => new Date(Date.now() + offset) };
  const w = world(script);
  const msg = await w.say("paguei café");
  offset = PAST_TTL_MS;
  script.afterDecision = async () => {
    throw new Error("falha");
  };
  await expect(msg.run(5)).rejects.toThrow("falha");
  expect(w.attempts).toEqual([]);
  expect(await inboundStatus(msg.id)).toBe("failed");
});

const supersededNotice = {
  purpose: "notice",
  text: "O que já foi registrado continua valendo. O que faltava completar não foi registrado. Mande esse lançamento de novo.",
};
/** Cai depois de identificar o remetente, antes de qualquer efeito. */
async function failedBeforeAnything(text: string, script: Script = {}) {
  script.afterDecision = async () => {
    throw new Error("queda");
  };
  const w = world(script);
  const msg = await w.say(text);
  await expect(msg.run(0)).rejects.toThrow("queda");
  script.afterDecision = undefined;
  return { w, msg };
}
async function newerQuestion() {
  const msg = await world({ extractions: [incomplete()] }).say("paguei pão");
  await msg.run(0);
  return msg;
}
async function newerList() {
  const msg = await world().say("trocar empresa");
  await msg.run(0);
  return msg;
}

it("R15 número de outro país continua recebendo a resposta padrão (RF11.R8)", async () => {
  const w = world({ phone: "+14155550123" });
  const msg = await w.say("oi");
  await msg.run(0);
  expect(w.attempts).toEqual([expect.stringContaining("Não encontrei este número")]);
});

it("R15 troca antiga retomada não cancela pergunta mais nova já entregue", async () => {
  const { msg } = await failedBeforeAnything("trocar empresa");
  const newer = await newerQuestion();
  await msg.run(1);
  expect(await statusOf(newer.id)).toEqual(["open"]);
  expect(await statusOf(msg.id)).not.toContain("open");
  expect((await sentOf(msg.id)).map((r) => r.purpose)).toEqual(["notice"]);
});

it.each(["2", "paguei gás", "cancelar"])(
  "R15 mensagem antiga (%s) não responde nem fecha a lista posterior",
  async (text) => {
    const { msg } = await failedBeforeAnything(text, { extractions: [expense] });
    const newer = await newerList();
    const preferred = () =>
      db.admin.query(
        "select tenant_id from memberships where preferred_at is not null and user_id=(select id from users where phone_e164=$1)",
        [DEV_PHONES.twoRestaurants],
      );
    await msg.run(1);
    expect(await statusOf(newer.id)).toEqual(["open"]);
    expect((await preferred()).rows).toEqual([]);
  },
);

it("R15 cancelar antigo não fecha pergunta aberta depois", async () => {
  const { msg } = await failedBeforeAnything("cancelar");
  const newer = await newerQuestion();
  await msg.run(1);
  expect(await statusOf(newer.id)).toEqual(["open"]);
});

it("R15 lote parcial com a pergunta substituída avisa o que ficou de fora, uma vez", async () => {
  const w = world({
    extractions: [partial()],
    afterSend: async (purpose) => {
      if (purpose === "confirmation") w.failNextSend();
    },
  });
  const msg = await w.say("paguei café");
  await expect(msg.run(0)).rejects.toThrow();
  await newerQuestion();
  await msg.run(1);
  await db.admin.query("update inbound_messages set status='processing' where id=$1", [msg.id]);
  await msg.run(2);
  expect((await sentOf(msg.id)).slice(1)).toEqual([supersededNotice]);
});

it("R15 lote parcial antigo processado com pergunta mais nova aberta avisa", async () => {
  const { msg } = await failedBeforeAnything("paguei café", { extractions: [partial()] });
  const newer = await newerQuestion();
  await msg.run(1);
  expect((await sentOf(msg.id)).map((r) => r.purpose)).toEqual(["confirmation", "notice"]);
  expect((await sentOf(msg.id))[1]).toEqual(supersededNotice);
  expect(await statusOf(newer.id)).toEqual(["open"]);
});

it("R15 recorte muda entre a gravação e a confirmação: não diz que nada foi registrado", async () => {
  const change = (permissions: string) =>
    db.admin.query(
      "update memberships set permissions=$3::jsonb where tenant_id=$1 and user_id=(select id from users where phone_e164=$2)",
      [DEMO, DEV_PHONES.twoRestaurants, permissions],
    );
  const before = (
    await db.admin.query(
      "select permissions from memberships where tenant_id=$1 and user_id=(select id from users where phone_e164=$2)",
      [DEMO, DEV_PHONES.twoRestaurants],
    )
  ).rows[0].permissions;
  try {
    const w = world({
      extractions: [partial()],
      afterRegister: () => change('["EXPORTAR_DADOS"]'),
    });
    const msg = await w.say("paguei café");
    await msg.run(0);
    expect((await sentOf(msg.id)).map((r) => r.text)).not.toContain(blockedNotice.text);
    expect((await sentOf(msg.id)).map((r) => r.text)).toEqual([
      `O que já foi registrado continua valendo. O que faltava completar não foi registrado. ${blockedNotice.text}`,
    ]);
    expect(await statusOf(msg.id)).toEqual(["cancelled"]);
    expect(await history()).toHaveLength(1);
  } finally {
    await change(JSON.stringify(before));
  }
});

it("R15 pergunta de consulta não descarta em silêncio a lista ainda não entregue", async () => {
  const w = world();
  const msg = await w.say("trocar empresa");
  w.failNextSend();
  await expect(msg.run(0)).rejects.toThrow();
  const query = await world({
    extractions: [{ result: queryIntent }],
    queries: [{ result: { kind: "ask", question: "De qual período?" } }],
  }).say("quanto gastei?");
  await query.run(0);
  await msg.run(1);
  expect((await sentOf(msg.id)).map((r) => r.purpose)).toEqual(["question"]);
});

it("R15 troca não é recusada por pergunta mais nova que já venceu", async () => {
  const { msg } = await failedBeforeAnything("trocar empresa");
  const newer = await newerQuestion();
  await expireQuestion(newer.id);
  await msg.run(1);
  expect(await statusOf(msg.id)).toEqual(["open"]);
  expect((await sentOf(msg.id)).map((r) => r.purpose)).toEqual(["question"]);
});

it("R15 recorte muda e o aviso do restante falha: a retentativa ainda avisa", async () => {
  const where = "where tenant_id=$1 and user_id=(select id from users where phone_e164=$2)";
  const who = [DEMO, DEV_PHONES.twoRestaurants];
  const before = (await db.admin.query(`select permissions from memberships ${where}`, who)).rows[0]
    .permissions;
  const change = (permissions: string) =>
    db.admin.query(`update memberships set permissions=$3::jsonb ${where}`, [...who, permissions]);
  try {
    const w = world({
      extractions: [partial()],
      afterRegister: async () => {
        await change('["EXPORTAR_DADOS"]');
        w.failNextSend();
      },
    });
    const msg = await w.say("paguei café");
    await expect(msg.run(0)).rejects.toThrow();
    await msg.run(1);
    await db.admin.query("update inbound_messages set status='processing' where id=$1", [msg.id]);
    await msg.run(2);
    expect((await sentOf(msg.id)).map((r) => r.purpose)).toEqual(["confirmation", "notice"]);
    expect((await sentOf(msg.id))[1]?.text).toContain("O que faltava completar não foi registrado");
  } finally {
    await change(JSON.stringify(before));
  }
});

it("R15 pergunta substituída e recorte mudado: a reentrega não manda um segundo aviso", async () => {
  const where = "where tenant_id=$1 and user_id=(select id from users where phone_e164=$2)";
  const who = [DEMO, DEV_PHONES.twoRestaurants];
  const before = (await db.admin.query(`select permissions from memberships ${where}`, who)).rows[0]
    .permissions;
  const change = (permissions: string) =>
    db.admin.query(`update memberships set permissions=$3::jsonb ${where}`, [...who, permissions]);
  try {
    const { msg } = await failedBeforeAnything("paguei café", {
      extractions: [partial()],
      afterRegister: () => change('["EXPORTAR_DADOS"]'),
    });
    await newerQuestion();
    await msg.run(1);
    await db.admin.query("update inbound_messages set status='processing' where id=$1", [msg.id]);
    await msg.run(2);
    expect((await sentOf(msg.id)).filter((r) => r.purpose === "notice")).toHaveLength(1);
  } finally {
    await change(JSON.stringify(before));
  }
});

it("R15 aviso de outro assunto não cala o aviso do que ficou de fora", async () => {
  await (await world().say("trocar empresa")).run(0);
  const w = world({
    extractions: [partial()],
    afterSend: async (purpose) => {
      if (purpose === "confirmation") w.failNextSend();
    },
  });
  const msg = await w.say("paguei café");
  await expect(msg.run(0)).rejects.toThrow();
  await newerQuestion();
  await msg.run(1);
  await db.admin.query("update inbound_messages set status='processing' where id=$1", [msg.id]);
  await msg.run(2);
  const sent = await sentOf(msg.id);
  expect(sent.map((r) => r.purpose)).toEqual(["notice", "confirmation", "notice"]);
  expect(sent[2]).toEqual(supersededNotice);
});

/** Pergunta que falhou, resposta gravada antes de ela sair e processada depois. */
async function answeredBeforeDelivery(ask: Script, text: string, reply: string, b: Script) {
  const a = world(ask);
  const msg = await a.say(text);
  a.failNextSend();
  await expect(msg.run(0)).rejects.toThrow();
  const w = world(b);
  const answer = await w.say(reply);
  await msg.run(1);
  await answer.run(0);
  return { msg, answer, w };
}

it("R16 A1 resposta mandada antes de a pergunta sair não completa o lançamento", async () => {
  const { msg, answer, w } = await answeredBeforeDelivery(
    { extractions: [incomplete()] },
    "paguei café",
    "50",
    { extractions: [unclear] },
  );
  expect(w.extractor.calls).toEqual([expect.objectContaining({ text: "50" })]);
  expect(await history()).toEqual([]);
  expect(await statusOf(msg.id)).toEqual(["open"]);
  expect((await sentOf(msg.id)).map((r) => r.purpose)).toEqual(["question"]);
  // A dela não toma o lugar da que a pessoa acabou de receber.
  expect(await statusOf(answer.id)).not.toContain("open");
  expect(await sentOf(answer.id)).toEqual([lateNotice]);
});

it("R16 A1 webhook atrasado: vale quando a pessoa mandou, não quando chegou", async () => {
  await (await world({ extractions: [incomplete()] }).say("paguei café")).run(0);
  let offset = -60_000;
  const w = world({ now: () => new Date(Date.now() + offset), extractions: [unclear] });
  const late = await w.say("50");
  offset = 0;
  await late.run(0);
  expect(w.extractor.calls).toEqual([expect.objectContaining({ text: "50" })]);
});

it("R16 A1 número mandado antes de a lista sair não troca a preferência", async () => {
  const preference = async () =>
    (
      await db.admin.query(
        "select tenant_id, preferred_at, default_unit_id from memberships order by id",
      )
    ).rows;
  const before = await preference();
  const { msg, w } = await answeredBeforeDelivery({}, "trocar empresa", "2", {
    extractions: [unclear],
  });
  expect(await preference()).toEqual(before);
  expect(await statusOf(msg.id)).toEqual(["open"]);
  expect(w.extractor.calls).toEqual([expect.objectContaining({ text: "2" })]);
});

it("R16 A1 texto mandado antes de a pergunta da consulta sair não a responde", async () => {
  const { msg, w } = await answeredBeforeDelivery(
    {
      extractions: [{ result: queryIntent }],
      queries: [{ result: { kind: "ask", question: "De qual período?" } }],
    },
    "quanto gastei?",
    "setembro",
    { extractions: [unclear] },
  );
  expect(w.extractor.calls).toEqual([expect.objectContaining({ text: "setembro" })]);
  expect(await statusOf(msg.id)).toContain("open");
});

it("R16 A2 aviso da lista deslocada falha depois de gravar: não diz que nada foi registrado", async () => {
  await (await world().say("trocar empresa")).run(0);
  const w = world({ extractions: [expense] });
  const msg = await w.say("paguei gás");
  w.failNextSend();
  await expect(msg.run(5)).rejects.toThrow();
  const saved = await history();
  expect(saved).toHaveLength(1);
  expect(saved[0]).toMatchObject({ versions: 1 });
  expect(w.attempts.filter((text) => text.startsWith("Tive um problema"))).toEqual([]);
  expect(await state(msg.id)).toMatchObject({ status: "failed" });
  expect((await reprocess(msg.id)).kind).toBe("has_entries");
  expect(await state(msg.id)).toMatchObject({ status: "failed" });
  expect(await history()).toEqual(saved);
});

it("R16 A2 aviso dos itens descartados falha depois de gravar: não diz que nada foi registrado", async () => {
  await (await world({ extractions: [incomplete()] }).say("paguei café")).run(0);
  const w = world({ extractions: [gelo] });
  const msg = await w.say("paguei gelo 50");
  w.failNextSend();
  await expect(msg.run(5)).rejects.toThrow();
  expect(await history()).toHaveLength(1);
  expect(w.attempts[0]).toContain("Deixei de lado");
  expect(w.attempts.filter((text) => text.startsWith("Tive um problema"))).toEqual([]);
});

const DAY = 24 * 60 * 60 * 1000;
const sentAtOf = async (id: string) =>
  Number(
    (
      await db.admin.query(
        "select raw #>> '{message,timestamp}' as ts from inbound_messages where id=$1",
        [id],
      )
    ).rows[0].ts,
  ) * 1000;

it.each([
  ["roteador", "fora"],
  ["roteador", "dentro"],
  ["aviso definitivo", "fora"],
  ["aviso definitivo", "dentro"],
])("R16 A3 janela conferida depois da busca (%s, %s)", async (path, side) => {
  await db.admin.query("update tenants set trial_ends_at=now()+interval '30 days'");
  let at: number | null = null;
  let next: number | null = null;
  let lookups = 0;
  const script: Script = {
    now: () => (at === null ? new Date() : new Date(at)),
    duringWindowLookup: async () => {
      lookups++;
      at = next;
    },
  };
  const w = world(script);
  const msg = await w.say("ajuda");
  const sent = await sentAtOf(msg.id);
  at = sent + DAY - 1000;
  next = sent + DAY + (side === "fora" ? 1000 : -500);
  if (path === "roteador") await msg.run(0);
  else {
    script.afterDecision = async () => {
      throw new Error("falha");
    };
    await expect(msg.run(5)).rejects.toThrow("falha");
  }
  expect(lookups).toBe(1);
  expect(w.attempts).toHaveLength(side === "fora" ? 0 : 1);
});

it.each(["primeira resposta atrasada", "retentativa fora da janela"])(
  "R16 A4 consulta sem resposta por janela fechada não gasta cota (%s)",
  async (how) => {
    await db.admin.query("update tenants set trial_ends_at=now()+interval '30 days'");
    await limitQueries(1);
    let offset = 0;
    const w = world({ now: () => new Date(Date.now() + offset) });
    const first = await w.say("resumo de hoje");
    if (how === "retentativa fora da janela") {
      w.failNextSend();
      await expect(first.run(0)).rejects.toThrow();
      expect(await occupied()).toBe(1);
      offset = PAST_TTL_MS;
      await first.run(1);
    } else {
      offset = PAST_TTL_MS;
      await first.run(0);
    }
    expect(await sentOf(first.id)).toEqual([]);
    expect(await state(first.id)).toMatchObject({ status: "processed" });
    expect(await occupied()).toBe(0);

    const later = world({ now: () => new Date(Date.now() + PAST_TTL_MS) });
    const second = await later.say("resumo de hoje");
    await receivedIn(second.id, "25 hours");
    await second.run(0);
    expect((await sentOf(second.id)).map((r) => r.purpose)).toEqual(["report"]);
    expect(await occupied()).toBe(1);

    const third = await later.say("resumo de hoje");
    await receivedIn(third.id, "25 hours");
    await third.run(0);
    expect((await sentOf(third.id)).map((r) => r.purpose)).toEqual(["notice"]);
    expect((await sentOf(third.id))[0]?.text).toContain("acabaram");
    expect(await occupied()).toBe(1);
  },
);

it("R16 A5 vencimento natural depois da confirmação avisa o restante uma vez", async () => {
  await db.admin.query("update tenants set trial_ends_at=now()+interval '30 days'");
  let offset = 0;
  const now = () => new Date(Date.now() + offset);
  const w = world({
    now,
    extractions: [partial()],
    afterSend: async (purpose) => {
      if (purpose === "confirmation") w.failNextSend();
    },
  });
  const msg = await w.say("paguei café");
  await expect(msg.run(0)).rejects.toThrow();
  const saved = await history();
  expect(saved).toHaveLength(1);
  expect(saved[0]).toMatchObject({ versions: 1 });
  const again = async (retry: number) => {
    await db.admin.query("update inbound_messages set status='processing' where id=$1", [msg.id]);
    await msg.run(retry);
  };
  // Fora da janela nada é tentado.
  offset = PAST_TTL_MS;
  const attempted = w.attempts.length;
  await again(1);
  expect(w.attempts).toHaveLength(attempted);
  // A pessoa volta a escrever: o aviso sai uma vez.
  const help = await world({ now }).say("ajuda");
  await receivedIn(help.id, "25 hours");
  await again(2);
  await again(3);
  expect((await sentOf(msg.id)).map((r) => r.purpose)).toEqual(["confirmation", "notice"]);
  expect((await sentOf(msg.id))[1]).toEqual(supersededNotice);
  // Uma resposta depois não completa o que venceu.
  const answering = world({
    now,
    extractions: [{ result: { ...queryIntent, intent: "out_of_scope" } }],
  });
  const answer = await answering.say("50");
  await receivedIn(answer.id, "25 hours");
  await answer.run(0);
  expect(answering.extractor.calls).toEqual([expect.objectContaining({ text: "50" })]);
  expect(await history()).toEqual(saved);
});

it("R16 Q2 resposta dada dentro do prazo vale mesmo que o prazo passe na extração", async () => {
  const first = await world({ extractions: [incomplete()] }).say("paguei café");
  await first.run(0);
  // Falta uma hora para vencer quando a pessoa responde.
  await db.admin.query("update pending_questions set expires_at=now()+interval '1 hour'");
  let offset = 0;
  const w = world({
    now: () => new Date(Date.now() + offset),
    extractions: [
      { result: register([extracted({ total_cents: 5000, supplier_hint: "Fornecedor Novo" })]) },
    ],
    // O prazo passa (no relógio do processo e no do banco) com a pergunta já carregada.
    afterExtraction: async () => {
      offset = 2 * 60 * 60 * 1000;
      await db.admin.query("update pending_questions set expires_at=now()-interval '1 second'");
    },
  });
  const answer = await w.say("50");
  await answer.run(0);
  const input = w.extractor.calls[0] as { text: string };
  // Vai o rascunho pendente com a resposta, e não a resposta sozinha.
  expect(input.text).toContain('"description":"Camarão"');
  expect(input.text).toContain("Resposta do usuário: 50");
  const rows = (
    await db.admin.query(
      `select e.description, e.amount_cents, e.inbound_message_id as inbound, s.name as supplier,
         (select count(*)::int from entry_versions v where v.entry_id=e.id) as versions
       from entries e left join suppliers s on s.id=e.supplier_id`,
    )
  ).rows;
  expect(rows).toEqual([
    {
      description: "Camarão",
      amount_cents: "5000",
      inbound: answer.id,
      supplier: "Fornecedor Novo",
      versions: 1,
    },
  ]);
  expect(await statusOf(first.id)).toEqual(["answered"]);
  expect((await sentOf(answer.id)).map((r) => r.purpose)).toEqual(["confirmation"]);
  expect(
    (await db.admin.query("select id from ai_usage where inbound_message_id=$1", [answer.id]))
      .rowCount,
  ).toBe(1);
});

it.each(["primeiro envio", "retentativa"])(
  "R16 Q3 teste vence durante a busca da janela: a pergunta não sai (%s)",
  async (how) => {
    let armed = false;
    const script: Script = {
      extractions: [incomplete()],
      duringWindowLookup: async () => {
        if (armed) await expire();
      },
    };
    const w = world(script);
    const msg = await w.say("paguei café");
    if (how === "retentativa") {
      w.failNextSend();
      await expect(msg.run(0)).rejects.toThrow();
      armed = true;
      await msg.run(1);
    } else {
      armed = true;
      await msg.run(0);
    }
    expect(await sentOf(msg.id)).toEqual([{ purpose: "notice", text: trialNotice }]);
    expect(await statusOf(msg.id)).toEqual(["cancelled"]);
  },
);

it("R16 Q3 lote parcial: vence durante a busca da janela da pergunta", async () => {
  let armed = false;
  const w = world({
    extractions: [partial()],
    afterSend: async (purpose) => {
      if (purpose === "confirmation") armed = true;
    },
    duringWindowLookup: async () => {
      if (armed) await expire();
    },
  });
  const msg = await w.say("paguei café");
  await msg.run(0);
  expect((await sentOf(msg.id)).map((r) => r.purpose)).toEqual(["confirmation", "notice"]);
  expect((await sentOf(msg.id))[1]).toEqual(remainderRefused(trialNotice));
  expect(await history()).toHaveLength(1);
});

it("R16 A2 falha antes de chegar aos tratadores, com o lançamento gravado, não nega o registro", async () => {
  const script: Script = { extractions: [expense] };
  const w = world(script);
  const msg = await w.say("paguei gás");
  w.failNextSend();
  await expect(msg.run(4)).rejects.toThrow();
  expect(await history()).toHaveLength(1);
  script.afterDecision = async () => {
    throw new Error("queda na leitura");
  };
  await expect(msg.run(5)).rejects.toThrow("queda na leitura");
  expect(w.attempts.filter((text) => text.startsWith("Tive um problema"))).toEqual([]);
});

it.each(["empresa cancelada", "vínculo revogado"])(
  "R16 A4 resposta que se perde com o acesso não gasta cota (%s)",
  async (how) => {
    const w = world();
    const msg = await w.say("resumo de hoje");
    w.failNextSend();
    await expect(msg.run(0)).rejects.toThrow();
    // Falha de transporte ainda pendente conta uma vez.
    expect(await occupied()).toBe(1);
    await (how === "vínculo revogado" ? revoke() : companyStatus(DEMO, "canceled"));
    await msg.run(1);
    expect((await sentOf(msg.id)).filter((r) => r.purpose === "report")).toEqual([]);
    expect(await occupied()).toBe(0);
  },
);

it("R16 A4 resposta suprimida e depois entregue volta a contar", async () => {
  await db.admin.query("update tenants set trial_ends_at=now()+interval '30 days'");
  let offset = 0;
  const w = world({ now: () => new Date(Date.now() + offset), failMark: true });
  const msg = await w.say("resumo de hoje");
  offset = PAST_TTL_MS;
  await expect(msg.run(0)).rejects.toThrow("queda depois do commit");
  expect(await occupied()).toBe(0);
  const help = await world({ now: () => new Date(Date.now() + offset) }).say("ajuda");
  await receivedIn(help.id, "25 hours");
  await msg.run(1);
  expect((await sentOf(msg.id)).map((r) => r.purpose)).toEqual(["report"]);
  expect(await occupied()).toBe(1);
});

it("R16 Q3 empresa perdida durante a busca da janela sai da lista", async () => {
  let armed = false;
  const w = world({
    duringWindowLookup: async () => {
      if (armed) await companyStatus(DEMO_2, "canceled");
    },
  });
  const msg = await w.say("trocar empresa");
  armed = true;
  await msg.run(0);
  const names = new Map<string, string>(
    (await db.admin.query("select id, name from tenants")).rows.map((r) => [r.id, r.name]),
  );
  const [question] = (
    await db.admin.query(
      "select draft, status from pending_questions where inbound_message_id=$1",
      [msg.id],
    )
  ).rows;
  const kept = availableChoices(question.draft.options, [
    { id: DEMO, label: names.get(DEMO) ?? "" },
  ]);
  expect(kept).toHaveLength(1);
  expect(await sentOf(msg.id)).toEqual([{ purpose: "question", text: choiceText("tenant", kept) }]);
  expect(w.attempts.filter((text) => text.includes(names.get(DEMO_2) ?? ""))).toEqual([]);
  expect(question.status).toBe("open");
  expect(await preferredTenants()).toEqual([]);
  expect(await state(msg.id)).toMatchObject({ status: "processed" });
});

it("R16 Q3 acesso perdido durante a busca: o recibo do desfazer não sai", async () => {
  await (await world({ extractions: [expense] }).say("paguei camarão")).run(0);
  let armed = false;
  const w = world({
    duringWindowLookup: async () => {
      if (armed) await companyStatus(DEMO, "canceled");
    },
  });
  const undo = await w.say("desfazer");
  armed = true;
  await undo.run(0);
  expect(w.attempts.filter((text) => /desfiz|50,00|R\$/i.test(text))).toEqual([]);
  expect((await db.admin.query("select id from entries where deleted_at is null")).rowCount).toBe(
    0,
  );
});

it.each(["na retomada", "entre o registro e o envio"])(
  "R16 A4 acesso perdido durante a execução não gasta cota (%s)",
  async (when) => {
    let armed = false;
    const lose = async () => {
      if (armed) await companyStatus(DEMO, "canceled");
    };
    const script: Script = { duringWindowLookup: when === "na retomada" ? undefined : lose };
    const w = world(script);
    const msg = await w.say("resumo de hoje");
    if (when === "na retomada") {
      w.failNextSend();
      await expect(msg.run(0)).rejects.toThrow();
      script.afterDecision = lose;
      armed = true;
      await msg.run(1);
    } else {
      armed = true;
      await msg.run(0);
    }
    expect((await sentOf(msg.id)).filter((r) => r.purpose === "report")).toEqual([]);
    expect(await occupied()).toBe(0);
  },
);

// R17: achados da revisão independente da R16.

/** Arma uma perda de acesso que só acontece na próxima busca da janela. */
function losingInLookup(how: string) {
  const loss = { armed: false };
  const lose = () =>
    how === "vínculo revogado"
      ? revoke()
      : how === "empresa cancelada"
        ? companyStatus(DEMO, "canceled")
        : Promise.resolve();
  return {
    loss,
    duringWindowLookup: async () => {
      if (loss.armed) await lose();
    },
  };
}
const losses = ["acesso vigente", "vínculo revogado", "empresa cancelada"];

it.each(losses)("R17 C1 aviso da importação sob %s", async (how) => {
  const { loss, duringWindowLookup } = losingInLookup(how);
  const w = world({ duringWindowLookup });
  const msg = await w.document();
  loss.armed = true;
  await msg.run(0);
  const leaked = w.attempts.filter((text) => text.includes("/importacoes/"));
  expect(leaked).toHaveLength(how === "acesso vigente" ? 1 : 0);
  expect((await db.admin.query("select id from imports")).rowCount).toBe(1);
});

it.each(losses)("R17 C1 aviso dos itens descartados sob %s", async (how) => {
  await (await world({ extractions: [incomplete()] }).say("paguei café")).run(0);
  const { loss, duringWindowLookup } = losingInLookup(how);
  const w = world({ extractions: [gelo], duringWindowLookup });
  const msg = await w.say("paguei gelo 50");
  loss.armed = true;
  await msg.run(0);
  const leaked = w.attempts.filter((text) => text.includes("Deixei de lado"));
  expect(leaked).toHaveLength(how === "acesso vigente" ? 1 : 0);
  if (how !== "acesso vigente") expect(w.attempts.join("\n")).not.toContain("R$");
  expect(await history()).toHaveLength(1);
});

const unknownUnit: WhatsappQuery = {
  query: "summary",
  period: { kind: "today" },
  unit: { kind: "named", name: "Inexistente" },
};

it.each(losses)("R17 C1 pergunta de consulta enviada como aviso sob %s", async (how) => {
  await (await world().say("trocar empresa")).run(0);
  const { loss, duringWindowLookup } = losingInLookup(how);
  const w = world({
    extractions: [{ result: queryIntent }],
    queries: [{ result: { kind: "query", query: unknownUnit } }],
    duringWindowLookup,
  });
  const msg = await w.say("quanto vendi na Inexistente?");
  loss.armed = true;
  await msg.run(0);
  const leaked = w.attempts.filter((text) => text.includes("\n- "));
  expect(leaked).toHaveLength(how === "acesso vigente" ? 1 : 0);
});

it.each([
  ["planilha", "contas.csv", "text/csv"],
  ["extrato", "extrato.ofx", "application/x-ofx"],
  ["XML", "nota.xml", "text/xml"],
  ["áudio", "audio", ""],
  ["foto", "image", ""],
])("R17 M1 conta vence antes do download: %s não é baixada", async (_name, file, mime) => {
  let fired = false;
  const w = world({
    afterDecision: async () => {
      if (fired) return;
      fired = true;
      await expire();
    },
  });
  const msg =
    file === "audio" || file === "image" ? await w.media(file) : await w.document(file, mime);
  await msg.run(0);
  expect({
    downloads: w.downloads,
    jobs: w.jobs,
    imports: (await db.admin.query("select id from imports")).rowCount,
    transcriptions: w.transcriber.calls.length,
    extractions: w.extractor.calls.length,
  }).toEqual({ downloads: [], jobs: [], imports: 0, transcriptions: 0, extractions: 0 });
  expect(await history()).toEqual([]);
  expect(await state(msg.id)).toMatchObject({
    status: "processed",
    write_blocked: true,
    media_key: null,
  });
  expect((await replies(msg.id)).map((r) => r.text)).toEqual([
    file === "audio" ? `${trialNotice} Para consultar, envie a pergunta por texto.` : trialNotice,
  ]);
});

it.each(["audio", "image", "contas.csv", "nota.xml"])(
  "R17 M1 conta vence durante o download: %s não é guardada nem analisada",
  async (file) => {
    const w = world({ afterDownload: expire });
    const msg =
      file === "audio" || file === "image"
        ? await w.media(file)
        : await w.document(file, file.endsWith("csv") ? "text/csv" : "text/xml");
    await msg.run(0);
    expect(w.downloads).toHaveLength(1);
    expect(w.transcriber.calls).toHaveLength(0);
    expect(w.extractor.calls).toHaveLength(0);
    expect(await state(msg.id)).toMatchObject({ media_key: null, write_blocked: true });
    expect((await db.admin.query("select id from imports")).rowCount).toBe(0);
  },
);

const draftStatuses = async (id: string) =>
  (
    await db.admin.query(
      `select status from pending_questions where inbound_message_id=$1
       and (draft->>'kind' is null or draft->>'kind'='query') order by created_at`,
      [id],
    )
  ).rows.map((row) => row.status);
const asking = (): Script => ({
  extractions: [{ result: queryIntent }],
  queries: [{ result: { kind: "ask", question: "De qual período?" } }],
});

it("R17 C2 consulta não toma o lugar da pergunta de lançamento que não saiu", async () => {
  const a = world({ extractions: [incomplete()] });
  const entry = await a.say("paguei café");
  a.failNextSend();
  await expect(entry.run(0)).rejects.toThrow();
  const query = await world(asking()).say("quanto gastei?");
  await query.run(0);
  expect(await draftStatuses(entry.id)).toEqual(["open"]);
  expect((await sentOf(query.id)).map((r) => r.purpose)).toEqual(["notice"]);
  expect((await sentOf(query.id))[0]?.text).toContain("De qual período?");
  await entry.run(1);
  expect((await sentOf(entry.id)).map((r) => r.purpose)).toEqual(["question"]);
  expect(await openQuestions()).toBe(1);
  expect(await history()).toEqual([]);
});

it.each(["incompleto", "lote parcial"])(
  "R17 C2 lançamento %s não toma o lugar da pergunta de consulta que não saiu",
  async (kind) => {
    const a = world(asking());
    const query = await a.say("quanto gastei?");
    a.failNextSend();
    await expect(query.run(0)).rejects.toThrow();
    const full = kind === "lote parcial";
    const b = world({ extractions: [full ? partial() : incomplete()] });
    const entry = await b.say("paguei café");
    await entry.run(0);
    expect(await draftStatuses(query.id)).toEqual(["open"]);
    expect((await sentOf(entry.id)).map((r) => r.purpose)).toEqual(
      full ? ["confirmation", "notice"] : ["notice"],
    );
    expect((await sentOf(entry.id)).at(-1)).toEqual(full ? supersededNotice : lateNotice);
    await query.run(1);
    expect((await sentOf(query.id)).map((r) => r.purpose)).toEqual(["question"]);
    expect(await openQuestions()).toBe(1);
    expect(await history()).toHaveLength(full ? 1 : 0);
    expect((await db.admin.query("select id from ai_usage")).rowCount).toBeGreaterThan(1);
  },
);

const preferences = async () =>
  (
    await db.admin.query(
      "select tenant_id, preferred_at, default_unit_id from memberships order by id",
    )
  ).rows;

it.each(["empresa", "unidade"])(
  "R17 QL1 lista de %s encerrada por outro consumidor antes do envio não sai",
  async (target) => {
    const run = async (phone: string) => {
      const before = await preferences();
      const other = world({ phone });
      let armed = false;
      const w = world({
        phone,
        duringWindowLookup: async () => {
          if (!armed) return;
          armed = false;
          await (await other.say("2")).run(0);
        },
      });
      const msg = await w.say(`trocar ${target}`);
      armed = true;
      await msg.run(0);
      expect(await sentOf(msg.id)).toEqual([]);
      expect(await openQuestions()).toBe(0);
      expect(await preferences()).toEqual(before);
    };
    if (target === "empresa") return run(DEV_PHONES.twoRestaurants);
    const phone = DEV_PHONES.staff;
    await linkPraia(phone);
    try {
      await run(phone);
    } finally {
      await unlinkPraia(phone);
    }
  },
);

it("R17 QL1 lista entregue entre a leitura e o fechamento continua valendo", async () => {
  const a = world();
  const list = await a.say("trocar empresa");
  a.failNextSend();
  await expect(list.run(0)).rejects.toThrow();
  let fired = false;
  const b = world({
    extractions: [{ result: { ...queryIntent, intent: "out_of_scope" } }],
    beforeAbandon: async () => {
      if (fired) return;
      fired = true;
      await list.run(1);
    },
  });
  const answer = await b.say("2");
  await answer.run(0);
  expect(fired).toBe(true);
  expect(await statusOf(list.id)).toEqual(["open"]);
  expect((await sentOf(list.id)).map((r) => r.purpose)).toEqual(["question"]);
  expect(b.extractor.calls).toEqual([expect.objectContaining({ text: "2" })]);
  expect(await preferredTenants()).toEqual([]);
});

it.each(["completo", "parcial"])(
  "R17 QL1 lançamento %s lento não fecha a lista entregue depois dele",
  async (kind) => {
    const a = world();
    const list = await a.say("trocar empresa");
    a.failNextSend();
    await expect(list.run(0)).rejects.toThrow();
    const b = world({
      extractions: [kind === "parcial" ? partial() : expense],
      afterExtraction: () => list.run(1),
    });
    const entry = await b.say("paguei camarão");
    await entry.run(0);
    expect(await statusOf(list.id)).toEqual(["open"]);
    expect(b.attempts.filter((text) => text.includes("Deixei a troca"))).toEqual([]);
    expect(await history()).toHaveLength(1);
    expect((await sentOf(entry.id)).map((r) => r.purpose)).toEqual(
      kind === "parcial" ? ["confirmation", "notice"] : ["confirmation"],
    );
  },
);

it.each(["lançamento", "consulta", "lista", "lote parcial"])(
  "R17 QL2 cancelar mandado antes da origem não fecha a pergunta (%s)",
  async (kind) => {
    const script: Script =
      kind === "consulta"
        ? asking()
        : kind === "lista"
          ? {}
          : { extractions: [kind === "lançamento" ? incomplete() : partial()] };
    const origin = await world(script).say(kind === "lista" ? "trocar empresa" : "paguei café");
    await origin.run(0);
    // Saiu do celular um minuto antes da origem; o webhook só chegou agora.
    const cancel = await world({ now: () => new Date(Date.now() - 60_000) }).say("cancelar");
    await cancel.run(0);
    expect(await openQuestions()).toBe(1);
    expect((await sentOf(cancel.id)).map((r) => r.text)).toEqual([
      "Não há nenhuma pergunta aberta para cancelar.",
    ]);
  },
);

it("R17 QL2 cancelar depois de a pergunta sair descarta o rascunho", async () => {
  await (await world({ extractions: [incomplete()] }).say("paguei café")).run(0);
  await (await world().say("cancelar")).run(0);
  expect(await openQuestions()).toBe(0);
});

const complete = async (messageId: string) => {
  const [lot] = (
    await db.admin.query("select id from imports where inbound_message_id=$1", [messageId])
  ).rows;
  await db.admin.query(
    "update entries set inbound_message_id=null, import_id=$1 where inbound_message_id is not null",
    [lot.id],
  );
  await db.admin.query("update imports set status='completed' where id=$1", [lot.id]);
};
/** Planilha recebida cujo aviso falhou; opcionalmente já aplicada pelo painel. */
async function receivedFile(applied: boolean) {
  await (await world({ extractions: [expense] }).say("paguei camarão")).run(0);
  const w = world();
  const msg = await w.document();
  w.failNextSend();
  await expect(msg.run(0)).rejects.toThrow();
  if (applied) await complete(msg.id);
  return { w, msg };
}
const denials = (texts: string[]) =>
  texts.filter((text) => /NÃO registrei|Nada foi lançado|Não foi possível registrar/.test(text));

it.each(["em análise", "aplicado"])(
  "R17 C3 falha definitiva com o lote %s não nega o registro",
  async (when) => {
    const { w, msg } = await receivedFile(when === "aplicado");
    const before = w.attempts.length;
    const failing = world({
      afterDecision: async () => {
        throw new Error("queda");
      },
    });
    await expect(failing.rerun(msg, 5)).rejects.toThrow("queda");
    expect(w.attempts.length).toBe(before);
    expect(failing.attempts).toEqual([
      "Recebi o seu arquivo, mas não consegui responder aqui. Confira as importações no painel.",
    ]);
  },
);

it("R17 C3 falha definitiva sem efeito gravado continua avisando", async () => {
  const w = world({
    afterDecision: async () => {
      throw new Error("queda");
    },
  });
  const msg = await w.document();
  await expect(msg.run(5)).rejects.toThrow("queda");
  expect(w.attempts).toEqual([expect.stringContaining("NÃO registrei")]);
});

it.each(["retry", "F10 recusada", "teste vencido"])(
  "R17 C3 retomada com o lote aplicado não diz que nada foi lançado (%s)",
  async (mode) => {
    const { w, msg } = await receivedFile(true);
    const before = w.attempts.length;
    if (mode === "teste vencido") await expire();
    if (mode === "F10 recusada") {
      await db.admin.query("update inbound_messages set status='failed' where id=$1", [msg.id]);
      expect((await reprocess(msg.id)).kind).toBe("has_entries");
      return;
    }
    await msg.run(1);
    expect(denials(w.attempts.slice(before))).toEqual([]);
    expect(await state(msg.id)).toMatchObject({ status: "processed" });
    expect((await db.admin.query("select id from imports")).rowCount).toBe(1);
    expect(await history()).toHaveLength(1);
  },
);

/** Vagas tomadas em qualquer mês: cobradas mais reservadas, como a admissão conta. */
const occupied = () =>
  createWhatsappQueryStore(createDatabase(db.app)).countOccupied(DEMO, {
    from: new Date(0),
    to: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
  });
const usedInternally = async (at = new Date()) => {
  const report = await createInternalReader(createDatabase(db.internal)).usageByMonth(
    currentBusinessMonth(at),
  );
  return report.items.find((item) => item.tenant.id === DEMO)?.queriesUsed;
};
/** O número que o dono vê, pela rota real. Só a sessão é falsa: o login tem os testes dele. */
async function usedByOwner(at = new Date()) {
  const { rows } = await db.admin.query("select id from users where phone_e164=$1", [
    DEV_PHONES.owner,
  ]);
  const appDb = createDatabase(db.app);
  const deps = {
    clock: { ...createSystemClock(), now: () => at },
    checkSession: async () => ({ ok: true, session: { userId: rows[0].id }, setCookies: [] }),
    access: createPanelAccessStore(createDatabase(db.auth), appDb),
    appDb,
    secure: false,
    queries: createWhatsappQueryStore(appDb),
    quotaFor: createQueriesQuotaFor(createTenantLimitsStore(appDb)),
  } as unknown as UsageRoutesDeps;
  const app = Fastify();
  try {
    await app.register(usageRoutes, { deps });
    const context = `${DEMO}.all`;
    const response = await app.inject({
      url: "/api/usage/queries",
      headers: { cookie: `fr_ctx=${context}`, "x-context": context },
    });
    expect(response.statusCode, response.body).toBe(200);
    return queryQuotaSchema.parse(response.json()).used;
  } finally {
    await app.close();
  }
}
/** Dono, equipe e admissão, cada um pela sua leitura real. */
const consumption = async (at?: Date) => ({
  owner: await usedByOwner(at),
  team: await usedInternally(at),
  admission: await occupied(),
});

async function withReportPermission(run: () => Promise<void>) {
  const where = "where tenant_id=$1 and user_id=(select id from users where phone_e164=$2)";
  const who = [DEMO, DEV_PHONES.staff];
  const before = (await db.admin.query(`select permissions from memberships ${where}`, who)).rows[0]
    .permissions;
  const set = (permissions: string) =>
    db.admin.query(`update memberships set permissions=$3::jsonb ${where}`, [...who, permissions]);
  await set('["CONSULTAR_RELATORIOS_WHATSAPP"]');
  try {
    await run();
  } finally {
    await set(JSON.stringify(before));
  }
}

it.each(["retentativa", "falha definitiva"])(
  "R17 C4 permissão de relatório retirada: a vaga não é cobrada (%s)",
  (mode) =>
    withReportPermission(async () => {
      const w = world({ phone: DEV_PHONES.staff });
      const msg = await w.say("resumo hoje");
      w.failNextSend();
      await expect(msg.run(0)).rejects.toThrow();
      expect(await occupied()).toBe(1);
      await db.admin.query(
        "update memberships set permissions='[]'::jsonb where user_id=(select id from users where phone_e164=$1)",
        [DEV_PHONES.staff],
      );
      if (mode === "falha definitiva") w.failNextSend();
      if (mode === "falha definitiva") await expect(msg.run(5)).rejects.toThrow();
      else await msg.run(1);
      expect((await sentOf(msg.id)).filter((r) => r.purpose === "report")).toEqual([]);
      expect(await occupied()).toBe(0);
    }),
);

it("R17 C4 falha de transporte: reserva enquanto pende, nada depois de desistir", async () => {
  const w = world();
  const msg = await w.say("resumo hoje");
  w.failNextSend();
  await expect(msg.run(0)).rejects.toThrow();
  expect(await occupied()).toBe(1);
  w.failNextSend();
  await expect(msg.run(5)).rejects.toThrow();
  expect(await occupied()).toBe(0);
  expect(await usedInternally()).toBe(0);
});

const reports = async () =>
  (await db.admin.query("select id from outbound_messages where purpose='report'")).rowCount;

it("R17 C5 vaga liberada e ocupada por outra consulta não paga dois relatórios", async () => {
  await db.admin.query("update tenants set trial_ends_at=now()+interval '30 days'");
  await limitQueries(1);
  let offset = 0;
  const now = () => new Date(Date.now() + offset);
  const w = world({ now, failMark: true });
  const first = await w.say("resumo de hoje");
  offset = PAST_TTL_MS;
  await expect(first.run(0)).rejects.toThrow("queda depois do commit");
  expect(await occupied()).toBe(0);
  const second = await world({ now }).say("resumo de hoje");
  await receivedIn(second.id, "25 hours");
  await second.run(0);
  expect(await occupied()).toBe(1);
  await first.run(1);
  expect(await occupied()).toBe(1);
  expect(await reports()).toBe(1);
  expect((await sentOf(first.id)).map((r) => r.purpose)).toEqual(["notice"]);
  expect(await usedInternally(now())).toBe(1);
});

it("R17 C5 duas consultas disputando a última vaga: sai um relatório só", async () => {
  await limitQueries(1);
  let waiting = 0;
  let open: () => void = () => {};
  const both = new Promise<void>((resolve) => {
    open = resolve;
  });
  const script = (): Script => ({
    extractions: [{ result: queryIntent }],
    queries: [{ result: { kind: "query", query: summary("today") } }],
    afterQuery: async () => {
      if (++waiting === 2) open();
      await both;
    },
  });
  const a = await world(script()).say("quanto vendi hoje?");
  const b = await world(script()).say("quanto gastei hoje?");
  await Promise.all([a.run(0), b.run(0)]);
  expect(waiting).toBe(2);
  expect(await reports()).toBe(1);
  expect(await occupied()).toBe(1);
  expect((await db.admin.query("select id from ai_usage")).rowCount).toBeGreaterThanOrEqual(2);
});

it("R17 C5 consulta pendente segura a vaga e a retomada dela entrega", async () => {
  await limitQueries(1);
  const w = world();
  const first = await w.say("resumo hoje");
  w.failNextSend();
  await expect(first.run(0)).rejects.toThrow();
  const second = await world().say("resumo hoje");
  await second.run(0);
  expect((await sentOf(second.id)).map((r) => r.purpose)).toEqual(["notice"]);
  await first.run(1);
  expect((await sentOf(first.id)).map((r) => r.purpose)).toEqual(["report"]);
  expect(await occupied()).toBe(1);
});

it("R17 C6 dono e equipe veem o mesmo consumo depois de suprimir e de entregar", async () => {
  const w = world();
  const msg = await w.say("resumo hoje");
  w.failNextSend();
  await expect(msg.run(0)).rejects.toThrow();
  await companyStatus(DEMO, "canceled");
  await msg.run(1);
  expect([await occupied(), await usedInternally()]).toEqual([0, 0]);
  await companyStatus(DEMO, "active");
  expect(await consumption()).toEqual({ owner: 0, team: 0, admission: 0 });
  await (await world().say("resumo hoje")).run(0);
  expect(await consumption()).toEqual({ owner: 1, team: 1, admission: 1 });
});

// R17: achados da revisão interna.
it.each(["consulta", "lançamento"])(
  "R17 A1 pergunta de %s que falhou em definitivo não bloqueia o outro fluxo",
  async (dead) => {
    const a = world(dead === "consulta" ? asking() : { extractions: [incomplete()] });
    const first = await a.say(dead === "consulta" ? "quanto gastei?" : "paguei café");
    a.failNextSend();
    await expect(first.run(5)).rejects.toThrow();
    const b = world(dead === "consulta" ? { extractions: [incomplete()] } : asking());
    const second = await b.say(dead === "consulta" ? "paguei café" : "quanto gastei?");
    await second.run(0);
    expect((await sentOf(second.id)).map((r) => r.purpose)).toEqual(["question"]);
    expect(await statusOf(second.id)).toContain("open");
    expect(await statusOf(first.id)).not.toContain("open");
    expect(await openQuestions()).toBe(1);
  },
);

it("R17 A2 arquivo que a análise recusou antes da retentativa ainda recebe resposta", async () => {
  const w = world();
  const msg = await w.document();
  w.failNextSend();
  await expect(msg.run(0)).rejects.toThrow();
  await db.admin.query("update imports set status='failed' where inbound_message_id=$1", [msg.id]);
  await msg.run(1);
  expect((await sentOf(msg.id)).map((r) => r.text)).toEqual([
    expect.stringContaining("não consegui importar"),
  ]);
  // Não manda confirmar um lote que o painel já recusou.
  expect(w.attempts.at(-1)).not.toContain("confirme no painel");
});

it.each(["acesso vigente", "empresa cancelada", "vínculo revogado"])(
  "R17 A3 relatório que saiu e não foi cobrado continua contando (%s)",
  async (how) => {
    const w = world({ failMark: true });
    const msg = await w.say("resumo hoje");
    await expect(msg.run(0)).rejects.toThrow("queda depois do commit");
    // Queda entre o envio e a cobrança.
    await db.admin.query("delete from whatsapp_queries");
    if (how === "empresa cancelada") await companyStatus(DEMO, "canceled");
    if (how === "vínculo revogado") await revoke();
    await msg.run(1);
    expect(await reports()).toBe(1);
    expect(await occupied()).toBe(1);
    expect(await usedInternally()).toBe(1);
  },
);

it.each(["foto", "XML", "áudio"])(
  "R17 A5 conta vence depois de guardar ou transcrever: não chama mais a IA (%s)",
  async (kind) => {
    let armed = true;
    const script: Script = {
      extractions: [expense],
      transcripts: [{ text: "paguei camarão" }],
      afterStored: async () => {
        if (armed && kind !== "áudio") await expire();
      },
      afterTranscription: async () => {
        if (armed) await expire();
      },
    };
    const w = world(script);
    const msg =
      kind === "foto"
        ? await w.media("image")
        : kind === "XML"
          ? await w.document("nota.xml")
          : await w.media("audio");
    await msg.run(0);
    armed = false;
    expect(w.extractor.calls).toEqual([]);
    expect(await history()).toEqual([]);
    expect(await state(msg.id)).toMatchObject({ write_blocked: true });
  },
);

it("R17 N1 lista que falhou em definitivo não segura a pergunta da consulta", async () => {
  const list = await world().say("trocar empresa");
  const failing = world();
  failing.failNextSend();
  await expect(failing.rerun(list, 5)).rejects.toThrow();
  const query = await world(asking()).say("quanto gastei?");
  await query.run(0);
  expect((await sentOf(query.id)).map((r) => r.purpose)).toEqual(["question"]);
  expect(await statusOf(query.id)).toContain("open");
  expect(await statusOf(list.id)).toEqual(["expired"]);
});

it("R17 N2 acesso perdido na retentativa de um áudio gravado não sai recusa", async () => {
  let armed = false;
  const w = world({
    transcripts: [{ text: "paguei camarão" }],
    extractions: [expense],
    afterDecision: async () => {
      if (!armed) return;
      armed = false;
      await companyStatus(DEMO, "canceled");
    },
  });
  const msg = await w.media("audio");
  w.failNextSend();
  await expect(msg.run(0)).rejects.toThrow();
  expect(await history()).toHaveLength(1);
  const before = w.attempts.length;
  armed = true;
  await msg.run(1);
  expect(w.attempts.slice(before)).toEqual([]);
  expect(await history()).toHaveLength(1);
});

// R18: a decisão que autoriza o envio é a última espera antes dele.

/** Guarda e devolve o vínculo e as unidades de uma pessoa na empresa demo. */
async function keepingMembership(phone: string, run: () => Promise<void>) {
  const { rows } = await db.admin.query(
    `select m.* from memberships m where m.tenant_id=$1 and m.user_id=${person}`,
    [DEMO, phone],
  );
  const [link] = rows;
  try {
    await run();
  } finally {
    await db.admin.query(
      `update memberships set role=$2, permissions=$3::jsonb, status=$4, deactivated_at=$5,
         all_units=$6, default_unit_id=$7 where id=$1`,
      [
        link.id,
        link.role,
        JSON.stringify(link.permissions),
        link.status,
        link.deactivated_at,
        link.all_units,
        link.default_unit_id,
      ],
    );
  }
}

/**
 * Outra conexão segura `lock`. Quando `waiting` conexões param nela, `change` é confirmado e a trava
 * é solta. Devolve dentro de um objeto o fim disso, para quem chama não o esperar com a trava presa.
 */
async function holding(lock: string, change: () => Promise<unknown>, waiting = 1) {
  const blocker = await db.admin.connect();
  const {
    rows: [{ pid }],
  } = await blocker.query("select pg_backend_pid() pid");
  await blocker.query("begin");
  await blocker.query(lock);
  const release = async () => {
    try {
      await expect
        .poll(
          async () =>
            (
              await db.admin.query(
                "select 1 from pg_stat_activity a where wait_event_type='Lock' and $1=any(pg_blocking_pids(a.pid))",
                [pid],
              )
            ).rowCount,
        )
        .toBeGreaterThanOrEqual(waiting);
      await change();
    } finally {
      await blocker.query("commit");
      blocker.release();
    }
  };
  return { done: release() };
}

/** Para a próxima releitura com o vínculo já lido e a decisão esperando a trava da assinatura. */
function pausedRefresh(change: () => Promise<unknown>) {
  const barrier = { armed: false, held: false, done: Promise.resolve() };
  return {
    barrier,
    arm: async () => {
      barrier.armed = true;
    },
    afterMemberships: async () => {
      if (!barrier.armed) return;
      barrier.armed = false;
      const lock = `select 1 from subscriptions where tenant_id='${DEMO}' for update`;
      ({ done: barrier.done } = await holding(lock, change));
      barrier.held = true;
    },
  };
}
const nothing = async () => {};

/** Folha lançada pelo gerente, para o relatório dele levar o valor restrito. */
async function payrollEntry() {
  const salary = extracted({
    description: "Folha restrita",
    category_hint: "Salários",
    total_cents: 123400,
  });
  const w = world({
    phone: DEV_PHONES.manager,
    extractions: [{ result: register([salary, extracted()]) }],
  });
  await (await w.say("paguei salário e camarão")).run(0);
}

it.each(["VER_FOLHA retirada", "acesso vigente"])(
  "R18 F1 relatório com folha pronto e vínculo já lido: %s",
  (how) =>
    keepingMembership(DEV_PHONES.manager, async () => {
      await memberOf(`permissions='["VER_FOLHA"]'::jsonb`, DEV_PHONES.manager);
      await payrollEntry();
      const lost = how !== "acesso vigente";
      const pause = pausedRefresh(() =>
        lost ? memberOf("permissions='[]'::jsonb", DEV_PHONES.manager) : nothing(),
      );
      const w = world({
        phone: DEV_PHONES.manager,
        afterMemberships: pause.afterMemberships,
        afterAdmission: pause.arm,
      });
      const msg = await w.say("resumo mês");
      await msg.run(0);
      await pause.barrier.done;
      expect(pause.barrier.held).toBe(true);
      expect(w.attempts.filter((text) => text.includes("1.684,00"))).toHaveLength(lost ? 0 : 1);
      expect((await sentOf(msg.id)).map((r) => r.purpose)).toEqual([lost ? "notice" : "report"]);
      expect(await occupied()).toBe(lost ? 0 : 1);
    }),
);

const staffLoses: Record<string, () => Promise<unknown>> = {
  "CONSULTAR_RELATORIOS_WHATSAPP retirada": () =>
    memberOf("permissions='[]'::jsonb", DEV_PHONES.staff),
  "vínculo desativado": () =>
    memberOf("status='deactivated', deactivated_at=now()", DEV_PHONES.staff),
  "papel mudado": () => memberOf("role='manager'", DEV_PHONES.staff),
  "unidade perdida": () => unlinkPraia(DEV_PHONES.staff),
  "conta cancelada": () => companyStatus(DEMO, "canceled"),
  "acesso vigente": nothing,
};
/** Lançador com relatório e duas unidades, para cada perda ser só a que o caso nomeia. */
const withReportingStaff = (run: () => Promise<void>) =>
  keepingMembership(DEV_PHONES.staff, async () => {
    await memberOf(`permissions='["CONSULTAR_RELATORIOS_WHATSAPP"]'::jsonb`, DEV_PHONES.staff);
    await linkPraia(DEV_PHONES.staff);
    try {
      await run();
    } finally {
      await unlinkPraia(DEV_PHONES.staff);
    }
  });

it.each(Object.keys(staffLoses))("R18 F1 relatório parado na trava da assinatura: %s", (how) =>
  withReportingStaff(async () => {
    const pause = pausedRefresh(staffLoses[how] ?? nothing);
    const w = world({
      phone: DEV_PHONES.staff,
      afterMemberships: pause.afterMemberships,
      afterAdmission: pause.arm,
    });
    const msg = await w.say("resumo hoje");
    await msg.run(0);
    await pause.barrier.done;
    expect(pause.barrier.held).toBe(true);
    const kept = how === "acesso vigente";
    expect((await sentOf(msg.id)).filter((r) => r.purpose === "report")).toHaveLength(kept ? 1 : 0);
    expect(w.attempts).toHaveLength(1);
    expect(await occupied()).toBe(kept ? 1 : 0);
  }),
);

it.each(Object.keys(staffLoses))("R18 F1 relatório com a última decisão já tomada: %s", (how) =>
  withReportingStaff(async () => {
    let armed = false;
    const w = world({
      phone: DEV_PHONES.staff,
      afterAdmission: async () => {
        armed = true;
      },
      afterDecision: async () => {
        if (!armed) return;
        armed = false;
        await staffLoses[how]?.();
      },
    });
    const msg = await w.say("resumo hoje");
    await msg.run(0);
    const kept = how === "acesso vigente";
    expect((await sentOf(msg.id)).filter((r) => r.purpose === "report")).toHaveLength(kept ? 1 : 0);
    expect(w.attempts).toHaveLength(1);
    expect(await occupied()).toBe(kept ? 1 : 0);
  }),
);

const links = ["vínculo desativado", "acesso vigente"];
/** Perde (ou não) o vínculo com a empresa da mensagem durante a pausa. */
const pausedLink = (how: string) => pausedRefresh(how === "acesso vigente" ? nothing : revoke);

it.each(links)("R18 F1 aviso com descrições, vínculo já lido: %s", async (how) => {
  await (await world({ extractions: [incomplete()] }).say("paguei café")).run(0);
  const pause = pausedLink(how);
  const w = world({
    extractions: [gelo],
    afterMemberships: pause.afterMemberships,
    afterRegister: pause.arm,
  });
  await (await w.say("paguei gelo 50")).run(0);
  await pause.barrier.done;
  expect(pause.barrier.held).toBe(true);
  expect(w.attempts.filter((text) => text.includes("Deixei de lado"))).toHaveLength(
    how === "acesso vigente" ? 1 : 0,
  );
  expect(await history()).toHaveLength(1);
});

it.each(links)("R18 F1 confirmação de lançamento, vínculo já lido: %s", async (how) => {
  const pause = pausedLink(how);
  const w = world({
    extractions: [expense],
    afterMemberships: pause.afterMemberships,
    afterRegister: pause.arm,
  });
  const msg = await w.say("paguei camarão");
  await msg.run(0);
  await pause.barrier.done;
  expect(pause.barrier.held).toBe(true);
  expect((await sentOf(msg.id)).map((r) => r.purpose)).toEqual(
    how === "acesso vigente" ? ["confirmation"] : [],
  );
  // O lançamento permanece, e ninguém diz que nada foi registrado.
  expect(await history()).toHaveLength(1);
  expect(denials(w.attempts)).toEqual([]);
});

it.each(["reclassificado para folha", "sem mudança"])(
  "R18 F1 confirmação com a leitura do lote já feita: %s",
  (how) =>
    keepingMembership(DEV_PHONES.manager, async () => {
      let armed = false;
      const w = world({
        phone: DEV_PHONES.manager,
        extractions: [expense],
        afterRegister: async () => {
          armed = true;
        },
        afterDecision: async () => {
          if (!armed) return;
          armed = false;
          if (how === "sem mudança") return;
          await db.admin.query(
            "update entries set category_id=(select id from categories where is_sensitive order by id limit 1)",
          );
        },
      });
      const msg = await w.say("paguei camarão");
      await msg.run(0);
      expect((await sentOf(msg.id)).map((r) => r.purpose)).toEqual(
        how === "sem mudança" ? ["confirmation"] : [],
      );
    }),
);

it("R18 F1 lote reclassificado no meio da própria conferência final não é confirmado", () =>
  keepingMembership(DEV_PHONES.manager, async () => {
    let armed = false;
    let done: Promise<void> | undefined;
    const w = world({
      phone: DEV_PHONES.manager,
      extractions: [expense],
      afterRegister: async () => {
        armed = true;
      },
      afterDecision: async () => {
        if (!armed) return;
        armed = false;
        // A conferência lê o lote e para nos nomes do catálogo; a leitura final vem depois.
        ({ done } = await holding("lock table payment_methods in access exclusive mode", () =>
          db.admin.query(
            "update entries set category_id=(select id from categories where is_sensitive order by id limit 1)",
          ),
        ));
      },
    });
    const msg = await w.say("paguei camarão");
    await msg.run(0);
    expect(done).toBeDefined();
    await done;
    expect(await sentOf(msg.id)).toEqual([]);
  }));

it.each(links)("R18 F1 aviso de importação, vínculo já lido: %s", async (how) => {
  const pause = pausedLink(how);
  const w = world({ afterMemberships: pause.afterMemberships, afterEnqueue: pause.arm });
  await (await w.document()).run(0);
  await pause.barrier.done;
  expect(pause.barrier.held).toBe(true);
  expect(w.attempts.filter((text) => text.includes("/importacoes/"))).toHaveLength(
    how === "acesso vigente" ? 1 : 0,
  );
  expect((await db.admin.query("select id from imports")).rowCount).toBe(1);
});

it.each(links)("R18 F1 pergunta de lançamento, vínculo já lido: %s", async (how) => {
  const pause = pausedLink(how);
  const w = world({
    extractions: [incomplete()],
    afterMemberships: pause.afterMemberships,
    afterRegister: pause.arm,
  });
  const msg = await w.say("paguei café");
  await msg.run(0);
  await pause.barrier.done;
  expect(pause.barrier.held).toBe(true);
  const kept = how === "acesso vigente";
  expect((await sentOf(msg.id)).map((r) => r.purpose)).toEqual([kept ? "question" : "notice"]);
  expect(await openQuestions()).toBe(kept ? 1 : 0);
});

it("R18 F1 teste vence com a última decisão da pergunta já tomada: recusa, sem perguntar", async () => {
  let armed = false;
  const w = world({
    extractions: [incomplete()],
    afterRegister: async () => {
      armed = true;
    },
    afterDecision: async () => {
      if (!armed) return;
      armed = false;
      await expire();
    },
  });
  const msg = await w.say("paguei café");
  await msg.run(0);
  expect(await sentOf(msg.id)).toEqual([{ purpose: "notice", text: trialNotice }]);
  expect(await statusOf(msg.id)).toEqual(["cancelled"]);
});

it("R18 F1 pergunta cujo estado muda a cada tentativa sobe para o job repetir", async () => {
  let armed = false;
  const w = world({
    extractions: [incomplete()],
    afterRegister: async () => {
      armed = true;
    },
    // Fecha depois de cada decisão e reabre antes da seguinte.
    afterMemberships: async () => {
      if (armed) await db.admin.query("update pending_questions set status='open'");
    },
    afterDecision: async () => {
      if (armed) await db.admin.query("update pending_questions set status='cancelled'");
    },
  });
  const msg = await w.say("paguei café");
  await expect(msg.run(0)).rejects.toThrow();
  expect(w.attempts).toEqual([]);
  armed = false;
  await db.admin.query("update pending_questions set status='open'");
  await msg.run(1);
  expect((await sentOf(msg.id)).map((r) => r.purpose)).toEqual(["question"]);
});

it.each([
  ["vínculo desativado", revoke, null],
  ["destino perdido", () => dropCompany("vínculo revogado"), "fallback"],
  ["destino cancelado", () => dropCompany("empresa cancelada"), "fallback"],
  ["preferência mudada", () => preferOnly(DEMO), supersededText],
  ["acesso vigente", nothing, "Pronto! Seus próximos lançamentos vão para Restaurante Demo 2."],
])("R18 F1 recibo de escolha, vínculo já lido: %s", async (_how, change, expected) => {
  await (await world().say("trocar empresa")).run(0);
  const pause = pausedRefresh(change);
  const w = world({ afterMemberships: pause.afterMemberships, afterApply: pause.arm });
  const msg = await w.say("2");
  await msg.run(0);
  await pause.barrier.done;
  expect(pause.barrier.held).toBe(true);
  const texts = (await sentOf(msg.id)).map((r) => r.text);
  if (expected === "fallback") {
    expect(texts).toHaveLength(1);
    expect(texts[0]).not.toContain("Demo");
  } else expect(texts).toEqual(expected === null ? [] : [expected]);
});

/** Lista gravada; na releitura seguinte, outro consumidor age antes de ela sair. */
async function listMeanwhile(target: string, phone: string, act: string) {
  const other = world({ phone });
  let armed = false;
  let fired = false;
  const w = world({
    phone,
    afterOpen: async () => {
      armed = true;
    },
    afterMemberships: async () => {
      if (!armed) return;
      armed = false;
      fired = true;
      await (await other.say(act)).run(0);
    },
  });
  const msg = await w.say(`trocar ${target}`);
  await msg.run(0);
  expect(fired).toBe(true);
  return msg;
}
const withList = async (target: string, run: (phone: string) => Promise<void>) => {
  if (target === "empresa") return run(DEV_PHONES.twoRestaurants);
  await linkPraia(DEV_PHONES.staff);
  try {
    await run(DEV_PHONES.staff);
  } finally {
    await unlinkPraia(DEV_PHONES.staff);
  }
};

it.each([
  ["empresa", "cancelar"],
  ["unidade", "cancelar"],
  ["empresa", "2"],
  ["unidade", "2"],
  ["empresa", "ajuda"],
  ["unidade", "ajuda"],
])("R18 L1 lista de %s com a busca dos lugares parada e outro consumidor em '%s'", (target, act) =>
  withList(target, async (phone) => {
    const msg = await listMeanwhile(target, phone, act);
    const kept = act === "ajuda";
    expect((await sentOf(msg.id)).map((r) => r.purpose)).toEqual(kept ? ["question"] : []);
    expect(await openQuestions()).toBe(kept ? 1 : 0);
  }),
);

it.each(["escolha aplicada", "sem mudança"])(
  "R18 L1 lista reapresentada a um número inválido: %s",
  async (how) => {
    await (await world().say("trocar empresa")).run(0);
    // A escolha é gravada e o recibo sai, mas a queda antes de fechar deixa a lista aberta.
    const other = world({ failClose: true });
    let armed = false;
    const w = world({
      duringWindowLookup: async () => {
        if (!armed) return;
        armed = false;
        if (how === "escolha aplicada")
          await expect((await other.say("2")).run(0)).rejects.toThrow();
      },
    });
    const msg = await w.say("9");
    armed = true;
    await msg.run(0);
    expect(armed).toBe(false);
    expect((await sentOf(msg.id)).map((r) => r.purpose)).toEqual(
      how === "escolha aplicada" ? [] : ["question"],
    );
  },
);

it("R18 L1 empresa perdida durante a busca dos lugares não aparece na lista", async () => {
  let armed = false;
  const w = world({
    afterOpen: async () => {
      armed = true;
    },
    afterDecision: async () => {
      if (!armed) return;
      armed = false;
      await dropCompany("vínculo revogado");
    },
  });
  const msg = await w.say("trocar empresa");
  await msg.run(0);
  const [sent] = await sentOf(msg.id);
  expect(sent).toMatchObject({ purpose: "question" });
  expect(sent?.text).toContain("1. Restaurante Demo");
  expect(sent?.text).not.toContain("Demo 2");
});

// R18 F2: a permissão de analisar mídia é a última espera antes de cada chamada de IA.

type World = ReturnType<typeof world>;
type Sent = { id: string; run: (retry?: number) => Promise<unknown> };
type AiAdapter = "extractor" | "transcriber" | "corrector" | "interpreter" | "categorizer";
interface AiPoint {
  readonly adapter: AiAdapter;
  /** O mundo que chega à chamada, com `at` na última espera do tratador antes dela. */
  readonly script: (at: () => Promise<unknown>) => Script;
  readonly send: (w: World) => Promise<Sent>;
  /** Registros de uso que têm de existir quando a chamada é barrada: só o que já aconteceu. */
  readonly measured: number;
  readonly audio?: boolean;
}
const firstRun = (msg: { id: string; run: (n: number) => Promise<unknown> }): Sent => ({
  id: msg.id,
  run: (retry = 0) => msg.run(retry),
});
/** A primeira tentativa transcreve e cai na chamada seguinte; a retentativa acha o texto guardado. */
const transcribedBefore = async (w: World, replyTo?: string): Promise<Sent> => {
  const msg = await world({ transcripts: [{ text: "foi 400" }] }).media("audio", replyTo);
  await expect(msg.run(0)).rejects.toThrow("sem resposta roteirizada");
  return { id: msg.id, run: (retry = 0) => w.rerun(msg, retry + 1) };
};
const todaySummary: Script["queries"] = [{ result: { kind: "query", query: summary("today") } }];
const validNfe = () =>
  new Uint8Array(readFileSync(new URL("./fixtures/nfe/nfe-simples.xml", import.meta.url)));

const aiPoints: Record<string, AiPoint> = {
  "foto, cadastro lido antes da extração": {
    adapter: "extractor",
    script: (at) => ({ extractions: [expense], afterCatalog: at }),
    send: async (w) => firstRun(await w.media("image")),
    measured: 0,
  },
  "foto com QR, busca da nota repetida": {
    adapter: "extractor",
    script: (at) => ({
      extractions: [expense],
      qr: "NFCe 35261012345678000190650010000001231000001235 fim",
      afterFiscalLookup: at,
    }),
    send: async (w) => firstRun(await w.media("image")),
    measured: 0,
  },
  "áudio convertido, antes de transcrever": {
    adapter: "transcriber",
    script: (at) => ({
      transcripts: [{ text: "paguei camarão" }],
      extractions: [expense],
      afterConversion: at,
    }),
    send: async (w) => firstRun(await w.media("audio")),
    measured: 0,
    audio: true,
  },
  "áudio transcrito, antes da extração": {
    adapter: "extractor",
    script: (at) => ({
      transcripts: [{ text: "paguei camarão" }],
      extractions: [expense],
      afterCatalog: at,
    }),
    send: async (w) => firstRun(await w.media("audio")),
    measured: 1,
    audio: true,
  },
  "transcrição já guardada, antes da extração": {
    adapter: "extractor",
    script: (at) => ({ extractions: [expense], afterCatalog: at }),
    send: (w) => transcribedBefore(w),
    measured: 1,
    audio: true,
  },
  "áudio de correção recém-transcrito": {
    adapter: "corrector",
    script: (at) => ({
      transcripts: [{ text: "foi 400" }],
      corrections: [correction(40000)],
      afterTranscriptSaved: at,
    }),
    send: async (w) => firstRun(await w.media("audio", await ownConfirmation())),
    // A extração do lançamento original e a transcrição.
    measured: 2,
    audio: true,
  },
  "áudio de correção com transcrição já guardada": {
    adapter: "corrector",
    script: (at) => ({ corrections: [correction(40000)], afterCachedTranscript: at }),
    send: async (w) => transcribedBefore(w, await ownConfirmation()),
    measured: 2,
    audio: true,
  },
  "áudio que virou consulta": {
    adapter: "interpreter",
    script: (at) => ({
      transcripts: [{ text: "quanto gastei hoje?" }],
      extractions: [{ result: queryIntent }],
      queries: todaySummary,
      afterQuota: at,
    }),
    send: async (w) => firstRun(await w.media("audio")),
    // A transcrição e a extração, que ainda estava em memória.
    measured: 2,
    audio: true,
  },
  "áudio em resposta à pergunta de uma consulta": {
    adapter: "interpreter",
    script: (at) => ({ queries: todaySummary, afterQuota: at }),
    send: async (w) => {
      await (await world(asking()).say("quanto gastei?")).run(0);
      return firstRun(await w.media("audio"));
    },
    // A extração e a interpretação da pergunta original.
    measured: 2,
    audio: true,
  },
  "foto com legenda que virou consulta": {
    adapter: "interpreter",
    script: (at) => ({
      extractions: [{ result: queryIntent }],
      queries: todaySummary,
      afterQuota: at,
    }),
    send: async (w) => firstRun(await w.media("image", undefined, "quanto gastei hoje?")),
    measured: 1,
  },
  "XML, busca da nota repetida": {
    adapter: "categorizer",
    script: (at) => ({
      file: validNfe(),
      categorizations: [["Mercearia"]],
      afterFiscalLookup: at,
    }),
    send: async (w) => firstRun(await w.document("nota.xml", "text/xml")),
    measured: 0,
  },
};
const aiCalls = (w: World) => ({
  extractor: w.extractor.calls.length,
  transcriber: w.transcriber.calls.length,
  corrector: w.corrector.calls.length,
  interpreter: w.interpreter.calls.length,
  categorizer: w.categorizer.calls.length,
});
/**
 * A permissão termina na leitura final: nada pode começar entre ela e a IA. Vale para qualquer
 * espera, porque `steps` recebe toda chamada a repositório e mídia do mundo.
 */
const expectReadJustBefore = (steps: readonly string[], ai: (step: string) => boolean) => {
  const before = steps.flatMap((step, i) => (ai(step) ? [steps[i - 1]] : []));
  expect(before.length).toBeGreaterThan(0);
  expect(new Set(before)).toEqual(new Set(["conversation.confirmDelivery"]));
};
const usageRows = async () =>
  (await db.admin.query("select count(*)::int as n from ai_usage")).rows[0].n;
const mediaRefusal = (audio: boolean | undefined, reason = trialNotice) => [
  {
    purpose: "notice",
    text: audio ? `${reason} Para consultar, envie a pergunta por texto.` : reason,
  },
];

it.each(
  Object.keys(aiPoints).flatMap((point) => [
    [point, "na espera anterior"],
    [point, "entre a releitura e a leitura final"],
  ]),
)("R18 F2 %s: conta que vence %s não chega à IA", async (name, when) => {
  const point = aiPoints[name] as AiPoint;
  let armed = false;
  let atExpiry: ReturnType<typeof aiCalls> | null = null;
  const lapse = async () => {
    if (atExpiry) return;
    atExpiry = aiCalls(w);
    await expire();
  };
  const w: World = world({
    ...point.script(async () => {
      if (when === "na espera anterior") await lapse();
      else armed = true;
    }),
    afterDecision: async () => {
      if (armed) await lapse();
    },
  });
  const msg = await point.send(w);
  const before = await history();
  await msg.run();
  expect(atExpiry).not.toBeNull();
  expect(aiCalls(w)).toEqual(atExpiry);
  expect(aiCalls(w)[point.adapter]).toBe(0);
  expect(await usageRows()).toBe(point.measured);
  expect(await sentOf(msg.id)).toEqual(mediaRefusal(point.audio));
  expect(w.attempts).toHaveLength(1);
  expect(await history()).toEqual(before);
  expect(await state(msg.id)).toMatchObject({ status: "processed", write_blocked: true });
});

it.each(Object.keys(aiPoints))("R18 F2 %s: com a conta em dia a IA é chamada", async (name) => {
  const point = aiPoints[name] as AiPoint;
  let reached = false;
  const w = world(
    point.script(async () => {
      reached = true;
    }),
  );
  const msg = await point.send(w);
  await msg.run();
  expect(reached).toBe(true);
  expect(aiCalls(w)[point.adapter]).toBe(1);
  expectReadJustBefore(w.steps, (step) => step.startsWith("ai."));
  expect(await usageRows()).toBeGreaterThan(point.measured);
  expect(await state(msg.id)).toMatchObject({ status: "processed", write_blocked: false });
});

it("R18 F2 impedimento gravado na mensagem barra a IA mesmo com a conta em dia", async () => {
  let id = "";
  const w = world({
    extractions: [expense],
    afterCatalog: () =>
      db.admin.query("update inbound_messages set write_blocked=true where id=$1", [id]),
  });
  const msg = await w.media("image");
  id = msg.id;
  await msg.run(0);
  expect(w.extractor.calls).toEqual([]);
  expect(await sentOf(msg.id)).toEqual(
    mediaRefusal(false, "Não foi possível registrar pela conta no momento."),
  );
  expect(await effects()).toMatchObject({ entries: 0, usage: 0 });
});

it("R18 F2 aviso que falha não perde a medição nem volta à IA na retentativa", async () => {
  const w = world({
    transcripts: [{ text: "quanto gastei hoje?" }],
    extractions: [{ result: queryIntent }],
    queries: todaySummary,
    afterQuota: expire,
    failFirst: true,
  });
  const msg = await w.media("audio");
  await expect(msg.run(0)).rejects.toThrow();
  expect(await usageRows()).toBe(2);
  await activate();
  await msg.run(1);
  expect(aiCalls(w)).toMatchObject({ transcriber: 1, extractor: 1, interpreter: 0 });
  expect(await usageRows()).toBe(2);
  expect(await sentOf(msg.id)).toEqual(mediaRefusal(true));
});

it("R18 F2 consulta por texto segue chamando a IA em somente leitura", async () => {
  await expire();
  const w = world({ extractions: [{ result: queryIntent }], queries: todaySummary });
  const msg = await w.say("quanto gastei hoje?");
  await msg.run(0);
  expect(aiCalls(w)).toMatchObject({ extractor: 1, interpreter: 1 });
  expect((await sentOf(msg.id)).map((r) => r.purpose)).toEqual(["report"]);
});

/** Nota válida com 101 itens: o categorizador precisa de dois blocos. */
const longNfe = () => {
  const xml = readFileSync(new URL("./fixtures/nfe/nfe-simples.xml", import.meta.url), "utf8");
  const [det = ""] = xml.match(/<det .*?<\/det>/s) ?? [];
  const items = Array.from({ length: 101 }, (_, i) =>
    det.replace('nItem="1"', `nItem="${i + 1}"`).replace("100.00", "1.00"),
  ).join("");
  return new TextEncoder().encode(xml.replace(det, items).replaceAll("100.00<", "101.00<"));
};
interface SecondCall {
  readonly responses: Parameters<typeof createFakeLlmClient>[0];
  readonly script?: Script;
  readonly send: (w: World) => Promise<Sent>;
  /** Usos medidos quando a segunda chamada é barrada, com os que vieram antes dela. */
  readonly measured: number;
  readonly audio?: boolean;
}
const secondCalls: Record<string, () => SecondCall> = {
  "foto com saída inválida": () => ({
    responses: [{ text: "não é json" }, { json: expense.result }],
    send: async (w) => firstRun(await w.media("image")),
    measured: 1,
  }),
  "foto que o modelo não entendeu": () => ({
    responses: [{ json: unclear.result }, { json: expense.result }],
    send: async (w) => firstRun(await w.media("image")),
    measured: 1,
  }),
  "áudio de correção com saída inválida": () => ({
    responses: [{ text: "não é json" }, { json: correction(40000) }],
    script: { transcripts: [{ text: "foi 400" }] },
    send: async (w) => firstRun(await w.media("audio", await ownConfirmation())),
    measured: 3,
    audio: true,
  }),
  "XML com mais de 100 itens": () => ({
    responses: [{ json: { results: [] } }, { json: { results: [] } }],
    script: { file: longNfe() },
    send: async (w) => firstRun(await w.document("nota.xml", "text/xml")),
    measured: 1,
  }),
};
/** `during` roda dentro da primeira chamada ao modelo, já paga e ainda sem resposta. */
function secondCallWorld(point: SecondCall, during: () => Promise<unknown>, extra: Script = {}) {
  const fake = createFakeLlmClient(point.responses);
  const w: World = world({
    ...point.script,
    ...extra,
    llm: {
      chooseTool: fake.chooseTool,
      async complete(request) {
        w.steps.push("llm");
        const response = await fake.complete(request);
        if (fake.requests.length === 1) await during();
        return response;
      },
    },
  });
  return { w, requests: fake.requests };
}

it.each(Object.keys(secondCalls))(
  "R18 F2 %s: conta que vence na primeira chamada barra a segunda",
  async (name) => {
    const point = (secondCalls[name] as () => SecondCall)();
    const { w, requests } = secondCallWorld(point, expire);
    const msg = await point.send(w);
    const before = await history();
    await msg.run();
    expect(requests).toHaveLength(1);
    expect(await usageRows()).toBe(point.measured);
    expect(await sentOf(msg.id)).toEqual(mediaRefusal(point.audio));
    expect(w.attempts).toHaveLength(1);
    expect(await history()).toEqual(before);
    expect(await state(msg.id)).toMatchObject({ status: "processed", write_blocked: true });
  },
);

it.each(Object.keys(secondCalls))(
  "R18 F2 %s: com a conta em dia a segunda chamada acontece",
  async (name) => {
    const point = (secondCalls[name] as () => SecondCall)();
    const { w, requests } = secondCallWorld(point, nothing);
    const msg = await point.send(w);
    await msg.run();
    expect(requests).toHaveLength(2);
    // A primeira vem logo depois do próprio adaptador; a segunda, da leitura final.
    expectReadJustBefore(w.steps.slice(w.steps.indexOf("llm") + 1), (step) => step === "llm");
    expect(await usageRows()).toBe(point.measured + 1);
    expect(await sentOf(msg.id)).toEqual([
      expect.objectContaining({ purpose: point.audio ? "notice" : "confirmation" }),
    ]);
    expect(await state(msg.id)).toMatchObject({ write_blocked: false });
  },
);

it.each(Object.keys(secondCalls))(
  "R18 F2 %s: segunda chamada barrada e aviso que falha medem uma vez só",
  async (name) => {
    const point = (secondCalls[name] as () => SecondCall)();
    const { w, requests } = secondCallWorld(point, expire, { failFirst: true });
    const msg = await point.send(w);
    await expect(msg.run()).rejects.toThrow();
    expect(await usageRows()).toBe(point.measured);
    await activate();
    await msg.run(1);
    expect(requests).toHaveLength(1);
    expect(await sentOf(msg.id)).toEqual(mediaRefusal(point.audio));
    expect(await usageRows()).toBe(point.measured);
  },
);

// RNF08.R1: a leitura que autoriza a repetição pode cair, e a resposta já paga é medida mesmo assim.
it("R19 R18-05 foto com saída inválida: a guarda da repetição cai e a primeira chamada fica medida", async () => {
  const point = (secondCalls["foto com saída inválida"] as () => SecondCall)();
  const outage = new Error("queda na leitura da autorização");
  let armed = false;
  const { w, requests } = secondCallWorld(
    point,
    async () => {
      armed = true;
    },
    {
      afterMemberships: async () => {
        if (!armed) return;
        armed = false;
        throw outage;
      },
    },
  );
  const msg = await point.send(w);
  const before = await history();
  const measured = async () =>
    (
      await db.admin.query(
        `select tenant_id, inbound_message_id, provider, model, input_tokens, output_tokens,
           cache_read_tokens, cache_write_tokens, audio_seconds, cost_usd_micros::int as cost
         from ai_usage order by created_at, id`,
      )
    ).rows;
  // 1.000 tokens de entrada e 200 de saída no Haiku.
  const firstCall = {
    tenant_id: DEMO,
    inbound_message_id: msg.id,
    provider: "anthropic",
    model: "claude-haiku-5-5",
    input_tokens: 1000,
    output_tokens: 200,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    audio_seconds: 0,
    cost: 200,
  };

  await expect(msg.run()).rejects.toBe(outage);
  expect(armed).toBe(false);
  expect(requests).toHaveLength(1);
  expect(await measured()).toEqual([firstCall]);
  expect(await history()).toEqual(before);
  expect(await effects()).toMatchObject({ entries: 0, versions: 0, suppliers: 0, pending: 0 });
  expect(w.attempts).toEqual([]);
  expect(await replies(msg.id)).toEqual([]);
  expect(await state(msg.id)).toMatchObject({ tenant_id: DEMO, write_blocked: false });

  // A retentativa chama o modelo de novo, e só essa chamada acrescenta uso.
  await msg.run(1);
  expect(requests).toHaveLength(2);
  expect(await measured()).toEqual([firstCall, firstCall]);
  expect(await effects()).toMatchObject({ entries: 1, versions: 1 });
  expect((await sentOf(msg.id)).map((r) => r.purpose)).toEqual(["confirmation"]);
});

// R18 I4: o SDK repete sozinho a falha passageira, e a repetição também precisa da permissão.

const llmAnswer = (block: unknown) =>
  Response.json({
    id: "msg",
    type: "message",
    role: "assistant",
    model: "claude-haiku-5-5",
    content: [block],
    stop_reason: "end_turn",
    usage: { input_tokens: 10, output_tokens: 5 },
  });
const jsonAnswer = (json: unknown) => llmAnswer({ type: "text", text: JSON.stringify(json) });
interface Repeated extends Omit<SecondCall, "responses"> {
  /** Respostas boas, em ordem. A última chega depois de uma falha passageira. */
  readonly answers: readonly (() => Response)[];
}
const repeatedCalls: Record<string, () => Repeated> = {
  foto: () => ({
    answers: [() => jsonAnswer(expense.result)],
    script: { fileType: "image/jpeg" },
    send: async (w) => firstRun(await w.media("image")),
    measured: 0,
  }),
  "áudio de correção": () => ({
    answers: [() => jsonAnswer(correction(40000))],
    script: { transcripts: [{ text: "foi 400" }] },
    send: async (w) => firstRun(await w.media("audio", await ownConfirmation())),
    measured: 2,
    audio: true,
  }),
  "XML de nota": () => ({
    answers: [() => jsonAnswer({ results: [] })],
    script: { file: validNfe() },
    send: async (w) => firstRun(await w.document("nota.xml", "text/xml")),
    measured: 0,
  }),
  "áudio que virou consulta": () => ({
    answers: [
      () => jsonAnswer(queryIntent),
      () =>
        llmAnswer({
          type: "tool_use",
          id: "t",
          name: "resumo",
          input: { period: { kind: "today" }, unit: { kind: "current" } },
        }),
    ],
    script: { transcripts: [{ text: "quanto gastei hoje?" }] },
    send: async (w) => firstRun(await w.media("audio")),
    measured: 2,
    audio: true,
  }),
};
/** Cliente real do SDK sobre um `fetch` falso. `during` roda dentro da tentativa que falha. */
function repeatedWorld(point: Repeated, during: () => Promise<unknown>, extra: Script = {}) {
  let sent = 0;
  const failing = point.answers.length - 1;
  const w: World = world({
    ...point.script,
    ...extra,
    llm: createAnthropicLlmClient("chave-de-teste", {
      fetch: async () => {
        const index = sent++;
        w.steps.push("http");
        if (index === failing) {
          await during();
          // Espera mínima: o tempo da repetição é provado no teste do cliente.
          return Response.json({}, { status: 529, headers: { "retry-after-ms": "1" } });
        }
        const answer = point.answers[index < failing ? index : index - 1];
        if (!answer) throw new Error("requisição a mais");
        return answer();
      },
    }),
  });
  return { w, requests: () => sent, blocked: point.answers.length };
}

it.each(Object.keys(repeatedCalls))(
  "R18 I4 %s: conta que vence na tentativa que falhou barra a repetição",
  async (name) => {
    const point = (repeatedCalls[name] as () => Repeated)();
    const { w, requests, blocked } = repeatedWorld(point, expire);
    const msg = await point.send(w);
    const before = await history();
    await msg.run();
    expect(requests()).toBe(blocked);
    expect(await usageRows()).toBe(point.measured);
    expect(await sentOf(msg.id)).toEqual(mediaRefusal(point.audio));
    expect(w.attempts).toHaveLength(1);
    expect(await history()).toEqual(before);
    expect(await state(msg.id)).toMatchObject({ status: "processed", write_blocked: true });
  },
);

it.each(Object.keys(repeatedCalls))(
  "R18 I4 %s: com a conta em dia a falha passageira é repetida",
  async (name) => {
    const point = (repeatedCalls[name] as () => Repeated)();
    const { w, requests, blocked } = repeatedWorld(point, nothing);
    const msg = await point.send(w);
    await msg.run();
    expect(requests()).toBe(blocked + 1);
    const failedAt = w.steps.lastIndexOf("http", w.steps.lastIndexOf("http") - 1);
    expectReadJustBefore(w.steps.slice(failedAt + 1), (step) => step === "http");
    expect(await usageRows()).toBe(point.measured + 1);
    expect(await state(msg.id)).toMatchObject({ status: "processed", write_blocked: false });
  },
);

it("R18 I4 consulta por texto repete a falha passageira em somente leitura", async () => {
  await expire();
  const point = (repeatedCalls["áudio que virou consulta"] as () => Repeated)();
  const { w, requests } = repeatedWorld(point, nothing);
  const msg = await w.say("quanto gastei hoje?");
  await msg.run(0);
  expect(requests()).toBe(3);
  expect((await sentOf(msg.id)).map((r) => r.purpose)).toEqual(["report"]);
});

// R18 M2: a IA já paga é medida mesmo que a gravação caia, e uma vez só.

const crash = async () => {
  throw new Error("queda na gravação");
};
const failedWrites: Record<string, { script: Script; text: string; usage: number }> = {
  "lançamento que colide no índice único": {
    script: {
      extractions: [expense],
      // O fornecedor nasce por outro caminho depois de o cadastro ter sido lido.
      beforeRegister: () =>
        db.admin.query(
          "insert into suppliers(id,tenant_id,name,origin) values($1,$2,'Fornecedor Novo','panel')",
          [uuidv7(), DEMO],
        ),
    },
    text: "paguei camarão",
    usage: 1,
  },
  "pergunta sobre o que não foi entendido": {
    script: { extractions: [unclear], beforeRegister: crash },
    text: "paguei o fornecedor",
    usage: 1,
  },
  "pergunta de consulta": {
    script: { ...asking(), beforeRegister: crash },
    text: "quanto gastei?",
    usage: 2,
  },
  "resposta de consulta": {
    script: {
      extractions: [{ result: queryIntent }],
      queries: todaySummary,
      beforeAdmission: crash,
    },
    text: "quanto gastei hoje?",
    usage: 2,
  },
};
it.each(Object.keys(failedWrites))("R18 M2 %s: a IA fica medida uma vez", async (name) => {
  const { script, text, usage } = failedWrites[name] as (typeof failedWrites)[string];
  const w = world(script);
  const msg = await w.say(text);
  await expect(msg.run(0)).rejects.toThrow();
  expect(await usageRows()).toBe(usage);
  expect(await effects()).toMatchObject({ entries: 0, versions: 0, pending: 0 });
  expect(w.attempts).toEqual([]);
});

it("R18 M2 recusa na gravação, que já mede, não é medida de novo", async () => {
  const w = world({ extractions: [expense], beforeRegister: expire });
  const msg = await w.say("paguei camarão");
  await msg.run(0);
  expect(await usageRows()).toBe(1);
  expect(await sentOf(msg.id)).toEqual(mediaRefusal(false));
});

// R18 F3: a troca espera a pergunta que ainda pode ser entregue.

type Asked = "lançamento" | "lote parcial" | "consulta";
const askScript = (kind: Asked): Script =>
  kind === "consulta"
    ? asking()
    : { extractions: [kind === "lançamento" ? incomplete() : partial()] };
/** Pergunta gravada cujo envio falhou; `retry` 5 encerra a origem. */
async function unsentQuestion(kind: Asked, retry = 0) {
  const phone = DEV_PHONES.twoRestaurants;
  const script = askScript(kind);
  const w = world({
    ...script,
    phone,
    // No lote parcial a confirmação sai e só a pergunta falha.
    afterSend: async (purpose) => {
      if (purpose === "confirmation") w.failNextSend();
    },
  });
  const msg = await w.say(kind === "consulta" ? "quanto gastei?" : "paguei café");
  if (kind !== "lote parcial") w.failNextSend();
  await expect(msg.run(retry)).rejects.toThrow();
  expect(await draftStatuses(msg.id)).toEqual(["open"]);
  return msg;
}
const newSuppliers = async () =>
  (await db.admin.query("select id from suppliers where name='Fornecedor Novo'")).rowCount;
const purposes = async (id: string) => (await sentOf(id)).map((r) => r.purpose);

it.each(
  (["lançamento", "lote parcial", "consulta"] as const).flatMap((kind) =>
    (["empresa", "unidade"] as const).map((target) => [kind, target] as const),
  ),
)(
  "R18 F3 pergunta de %s ainda por entregar não perde o lugar para trocar %s",
  async (kind, target) => {
    const saved = kind === "lote parcial" ? 1 : 0;
    const before = await preferences();
    const origin = await unsentQuestion(kind);
    const w = world();
    const change = await w.say(`trocar ${target}`);
    await change.run(0);
    // O job da troca repete: o aviso já saiu e nada é decidido de novo.
    await db.admin.query("update inbound_messages set status='processing' where id=$1", [
      change.id,
    ]);
    await change.run(1);
    expect(await sentOf(change.id)).toEqual([switchLater]);
    expect(await draftStatuses(origin.id)).toEqual(["open"]);
    expect(await openQuestions()).toBe(1);
    expect(await history()).toHaveLength(saved);

    await origin.run(1);
    expect(await purposes(origin.id)).toEqual([...(saved ? ["confirmation"] : []), "question"]);

    const b = world(
      kind === "consulta"
        ? { queries: [{ result: { kind: "query", query: summary() } }] }
        : { extractions: [expense] },
    );
    const answer = await b.say(kind === "consulta" ? "este mês" : "450");
    await answer.run(0);
    await db.admin.query("update inbound_messages set status='processing' where id=$1", [
      answer.id,
    ]);
    await answer.run(1);
    expect(await draftStatuses(origin.id)).toEqual(["answered"]);
    if (kind === "consulta") {
      expect(b.interpreter.calls).toHaveLength(1);
      expect(b.interpreter.calls[0]?.text).toContain("quanto gastei?");
      expect(await purposes(answer.id)).toEqual(["report"]);
      expect(await history()).toEqual([]);
    } else {
      expect(b.extractor.calls).toEqual([
        expect.objectContaining({ text: expect.stringContaining("Resposta do usuário: 450") }),
      ]);
      expect(await purposes(answer.id)).toEqual(["confirmation"]);
      const rows = await history();
      expect(rows.filter((row) => row.inbound === answer.id)).toHaveLength(1);
      expect(rows).toHaveLength(saved + 1);
      expect(rows.map((row) => row.versions)).toEqual(rows.map(() => 1));
      expect(await newSuppliers()).toBe(1);
    }
    expect(await preferences()).toEqual(before);

    // Respondida a pergunta, a troca volta a abrir a lista.
    const again = await world().say(`trocar ${target}`);
    await again.run(0);
    expect(await purposes(again.id)).toEqual(["question"]);
  },
);

it("R18 F3 aviso da troca que falha sai uma vez, mesmo com a pergunta já entregue", async () => {
  const origin = await unsentQuestion("lançamento");
  const change = await world({ failFirst: true }).say("trocar empresa");
  await expect(change.run(0)).rejects.toThrow();
  await origin.run(1);
  await change.run(1);
  await db.admin.query("update inbound_messages set status='processing' where id=$1", [change.id]);
  await change.run(2);
  expect(await sentOf(change.id)).toEqual([switchLater]);
  expect(await draftStatuses(origin.id)).toEqual(["open"]);
});

it("R18 F3 o caminho que o aviso indica funciona: cancelar e trocar", async () => {
  const origin = await unsentQuestion("lançamento");
  await (await world().say("trocar empresa")).run(0);
  await (await world().say("cancelar")).run(0);
  expect(await draftStatuses(origin.id)).toEqual(["cancelled"]);
  const again = await world().say("trocar empresa");
  await again.run(0);
  expect(await purposes(again.id)).toEqual(["question"]);
  await origin.run(1);
  expect(await sentOf(origin.id)).toEqual([]);
  expect(await history()).toEqual([]);
});

it.each(["lançamento", "consulta"] as const)(
  "R18 F3 pergunta de %s cuja origem falhou em definitivo não segura a troca",
  async (kind) => {
    const origin = await unsentQuestion(kind, 5);
    expect(await inboundStatus(origin.id)).toBe("failed");
    const change = await world().say("trocar empresa");
    await change.run(0);
    expect(await purposes(change.id)).toEqual(["question"]);
    expect(await draftStatuses(origin.id)).toEqual(["expired"]);
    expect(await openQuestions()).toBe(1);
  },
);

it("R18 F3 origem devolvida à fila pela equipe volta a segurar a troca", async () => {
  const origin = await unsentQuestion("lançamento", 5);
  await requeue(origin.id);
  const change = await world().say("trocar empresa");
  await change.run(0);
  expect(await sentOf(change.id)).toEqual([switchLater]);
  await origin.run(0);
  expect(await purposes(origin.id)).toEqual(["question"]);
  expect(await draftStatuses(origin.id)).toEqual(["open"]);
});

// R18 F4, F5 e L3: a cota é admitida, cobrada e lida pela mesma regra.
const unseen = { owner: 0, team: 0, admission: 0 };
const seenOnce = { owner: 1, team: 1, admission: 1 };

it("R18 F4 resposta que sai na última tentativa conta igual para dono e equipe, mesmo sem a cobrança avulsa", async () => {
  const w = world({ failCharge: true });
  const msg = await w.say("resumo hoje");
  w.failNextSend();
  await expect(msg.run(0)).rejects.toThrow();
  expect(await consumption()).toEqual({ owner: 0, team: 0, admission: 1 });
  await expect(msg.run(5)).rejects.toThrow("queda na cobrança");
  // Nenhuma outra execução: a falha é definitiva e a resposta já chegou.
  expect(await state(msg.id)).toMatchObject({ status: "failed" });
  expect((await sentOf(msg.id)).map((r) => r.purpose)).toEqual(["report"]);
  expect(await consumption()).toEqual(seenOnce);
});

it.each(["nova execução", "F10"])(
  "R18 F4 %s depois da resposta: uma saída e uma cobrança",
  async (how) => {
    const w = world({ failCharge: true });
    const msg = await w.say("resumo hoje");
    await expect(msg.run(how === "F10" ? 5 : 0)).rejects.toThrow("queda na cobrança");
    if (how === "F10") {
      await requeue(msg.id);
      expect(await consumption()).toEqual(seenOnce);
    }
    const again = world();
    expect(await again.rerun(msg, 1)).toBe("processed");
    expect(again.attempts).toEqual([]);
    expect(await reports()).toBe(1);
    expect(await consumption()).toEqual(seenOnce);
  },
);

it("R18 F4 falha final sem resposta não conta para ninguém, e a F10 entrega e cobra uma vez", async () => {
  const w = world();
  const msg = await w.say("resumo hoje");
  w.failNextSend();
  await expect(msg.run(5)).rejects.toThrow();
  expect(await consumption()).toEqual(unseen);
  await requeue(msg.id);
  expect(await consumption()).toEqual(unseen);
  await msg.run(0);
  expect(await reports()).toBe(1);
  expect(await consumption()).toEqual(seenOnce);
});

it("R18 F4 falha na transação do registro: nem saída nem cobrança, e a retentativa entrega", async () => {
  const w = world();
  const msg = await w.say("resumo hoje");
  await db.admin.query(
    "alter table whatsapp_queries add constraint r18_down check (false) not valid",
  );
  try {
    await expect(msg.run(0)).rejects.toThrow();
  } finally {
    await db.admin.query("alter table whatsapp_queries drop constraint r18_down");
  }
  expect(await sentOf(msg.id)).toEqual([]);
  expect(await consumption()).toEqual({ owner: 0, team: 0, admission: 1 });
  await msg.run(1);
  expect((await sentOf(msg.id)).map((r) => r.purpose)).toEqual(["report"]);
  expect(await consumption()).toEqual(seenOnce);
});

const quotaTurn = `select pg_advisory_xact_lock(hashtext('quota:${DEMO}'))`;
const askingToday = (): Script => ({
  extractions: [{ result: queryIntent }],
  queries: [{ result: { kind: "query", query: summary("today") } }],
});

it.each(["reduzido a zero", "mantido"])(
  "R18 F5 limite %s enquanto a consulta espera a vez",
  async (how) => {
    await limitQueries(1);
    const cut = how === "reduzido a zero";
    let turn = { done: Promise.resolve() };
    const w = world({
      ...askingToday(),
      beforeAdmission: async () => {
        turn = await holding(quotaTurn, () =>
          cut
            ? db.admin.query("update tenant_limit_overrides set whatsapp_queries_per_month=0")
            : nothing(),
        );
      },
    });
    const msg = await w.say("quanto vendi hoje?");
    await msg.run(0);
    await turn.done;
    expect((await sentOf(msg.id)).map((r) => r.purpose)).toEqual([cut ? "notice" : "report"]);
    if (cut) expect((await sentOf(msg.id))[0]?.text).toContain("acabaram");
    expect(await consumption()).toEqual(cut ? unseen : seenOnce);
    // A IA rodou de todo jeito: extração e interpretação ficam medidas.
    expect(await usageRows()).toBe(2);
  },
);

it("R18 F5 duas consultas paradas na mesma vez disputam a última vaga: uma responde, as duas são medidas", async () => {
  await limitQueries(1);
  const a = await world(askingToday()).say("quanto vendi hoje?");
  const b = await world(askingToday()).say("quanto gastei hoje?");
  const turn = await holding(quotaTurn, nothing, 2);
  await Promise.all([a.run(0), b.run(0)]);
  await turn.done;
  const answers = await Promise.all(
    [a, b].map(async ({ id }) => (await sentOf(id)).map((row) => row.purpose)),
  );
  expect(answers.flat().toSorted()).toEqual(["notice", "report"]);
  expect(await consumption()).toEqual(seenOnce);
  const { rows } = await db.admin.query(
    "select inbound_message_id id, count(*)::int n from ai_usage group by 1",
  );
  expect(rows).toHaveLength(2);
  expect(rows).toEqual(expect.arrayContaining([a, b].map(({ id }) => ({ id, n: 2 }))));
});

it("R18 L3 consulta que espera a vez pela virada do mês conta no mês novo para todos", async () => {
  // A próxima virada de verdade em São Paulo: a mensagem não pode ser anterior ao vínculo do seed.
  await db.admin.query("update tenants set trial_ends_at=now()+interval '60 days'");
  const newMonth = quotaMonthAt(new Date()).to;
  const lastInstant = new Date(newMonth.getTime() - 1);
  let at = lastInstant;
  let turn = { done: Promise.resolve() };
  const w = world({
    now: () => at,
    beforeAdmission: async () => {
      turn = await holding(quotaTurn, async () => {
        at = newMonth;
      });
    },
  });
  const msg = await w.say("resumo hoje");
  await receivedAt(msg.id, new Date(newMonth.getTime() - 60_000));
  await msg.run(0);
  await turn.done;
  expect((await sentOf(msg.id)).map((r) => r.purpose)).toEqual(["report"]);
  expect([await usedByOwner(lastInstant), await usedInternally(lastInstant)]).toEqual([0, 0]);
  expect([await usedByOwner(newMonth), await usedInternally(newMonth)]).toEqual([1, 1]);
  expect((await db.admin.query("select created_at from whatsapp_queries")).rows).toEqual([
    { created_at: newMonth },
  ]);
});

// R18 F6: confirmação, aviso de descarte e pergunta são três entregas, cada uma com a sua retomada.

const shrimpDropped = { purpose: "notice", text: "Deixei de lado o lançamento do(a) Camarão." };
const listDropped = {
  purpose: "notice",
  text: "Deixei a troca de lado. Para trocar depois, mande 'trocar unidade' ou 'trocar empresa'.",
};
const listApplied = { purpose: "notice", text: appliedText };
/** O descarte continua dito, sem citar o que a pessoa já não poderia ver. */
const droppedUnnamed = {
  purpose: "notice",
  text: "Deixei de lado o lançamento que esperava a sua resposta.",
};
const isDrop = (text: string) => text.startsWith("Deixei");

const ice = (missing = false) =>
  extracted({
    description: "Gelo",
    supplier_hint: "Fornecedor Novo",
    total_cents: missing ? null : 5000,
    missing_fields: missing ? ["amount"] : [],
  });
/** A mensagem nova, sem relação com o que esperava resposta. */
const replacing = {
  completo: { result: register([ice()]) },
  "lote parcial": {
    result: register([
      ice(),
      extracted({ description: "Carvão", total_cents: null, missing_fields: ["amount"] }),
    ]),
  },
  "só pergunta": { result: register([ice(true)]) },
  "pergunta aberta": unclear,
};
type Replacing = keyof typeof replacing;
const wanted: Record<Replacing, string[]> = {
  completo: ["confirmation"],
  "lote parcial": ["confirmation", "question"],
  "só pergunta": ["question"],
  "pergunta aberta": ["question"],
};
type Waiting = "lançamento" | "lista";
/** Deixa uma pergunta entregue esperando resposta. */
async function waitingAnswer(what: Waiting, phone?: string) {
  const w = world({
    ...(phone ? { phone } : {}),
    ...(what === "lista" ? {} : { extractions: [incomplete()] }),
  });
  const msg = await w.say(what === "lista" ? "trocar empresa" : "paguei café");
  await msg.run(0);
  expect(await purposes(msg.id)).toEqual(["question"]);
  return msg;
}
const dropOf = (what: Waiting) => (what === "lista" ? listDropped : shrimpDropped);
const drops = async (id: string) => (await sentOf(id)).filter((r) => isDrop(r.text));
/** O job repete uma mensagem que já tinha terminado. */
async function again(msg: { id: string; run: (n: number) => Promise<unknown> }, retry: number) {
  await db.admin.query("update inbound_messages set status='processing' where id=$1", [msg.id]);
  return msg.run(retry);
}
/** Falha só uma das três entregas, enquanto `script.failSend` estiver posto. */
const failingOnly = (purpose: string) => (sent: string, text: string) =>
  purpose === "aviso" ? isDrop(text) : sent === purpose;

const dropCases = (["lançamento", "lista"] as const).flatMap((what) =>
  (Object.keys(replacing) as Replacing[])
    // Mensagem ainda sem lançamento reconhecido leva o rascunho antigo junto: nada é descartado.
    .filter((kind) => what === "lista" || kind !== "pergunta aberta")
    .map((kind) => [what, kind] as const),
);

it.each(dropCases)(
  "R18 F6 aviso de descarte falha (%s; mensagem nova: %s): o resto sai e só ele volta, uma vez",
  async (what, kind) => {
    const old = await waitingAnswer(what);
    const script: Script = { extractions: [replacing[kind]], failSend: failingOnly("aviso") };
    const w = world(script);
    const msg = await w.say("paguei gelo 50");
    await expect(msg.run(0)).rejects.toThrow();
    expect(await purposes(msg.id)).toEqual(wanted[kind]);
    expect(await statusOf(old.id)).toEqual(["cancelled"]);
    const saved = await history();
    expect(saved).toHaveLength(wanted[kind].includes("confirmation") ? 1 : 0);

    script.failSend = undefined;
    const before = w.attempts.length;
    await msg.run(1);
    expect(w.attempts.slice(before)).toEqual([dropOf(what).text]);
    await again(msg, 2);
    expect(w.attempts).toHaveLength(before + 1);
    expect(await drops(msg.id)).toEqual([dropOf(what)]);
    expect(await purposes(msg.id)).toEqual([...wanted[kind], "notice"]);
    expect(w.extractor.calls).toHaveLength(1);
    expect(await history()).toEqual(saved);
    expect(saved.map((row) => row.versions)).toEqual(saved.map(() => 1));
    expect(await newSuppliers()).toBe(saved.length);
  },
);

it.each(
  dropCases.flatMap(([what, kind]) => wanted[kind].map((failed) => [what, kind, failed] as const)),
)(
  "R18 F6 aviso entregue (%s; mensagem nova: %s) e %s falha: o aviso não se repete",
  async (what, kind, failed) => {
    await waitingAnswer(what);
    const script: Script = { extractions: [replacing[kind]], failSend: failingOnly(failed) };
    const w = world(script);
    const msg = await w.say("paguei gelo 50");
    await expect(msg.run(0)).rejects.toThrow();
    expect(await drops(msg.id)).toEqual([dropOf(what)]);
    const saved = await history();
    script.failSend = undefined;
    const before = w.attempts.length;
    await msg.run(1);
    expect(w.attempts.slice(before).filter(isDrop)).toEqual([]);
    expect((await purposes(msg.id)).toSorted()).toEqual([...wanted[kind], "notice"].toSorted());
    expect(w.extractor.calls).toHaveLength(1);
    expect(await history()).toEqual(saved);
  },
);

it("R18 F6 as três entregas falham juntas e cada uma sai uma vez na retomada", async () => {
  await waitingAnswer("lançamento");
  const script: Script = { extractions: [replacing["lote parcial"]], failSend: () => true };
  const w = world(script);
  const msg = await w.say("paguei gelo 50");
  await expect(msg.run(0)).rejects.toThrow();
  await expect(msg.run(1)).rejects.toThrow();
  expect(await sentOf(msg.id)).toEqual([]);
  script.failSend = undefined;
  await msg.run(2);
  expect(await purposes(msg.id)).toEqual(["notice", "confirmation", "question"]);
  expect(await drops(msg.id)).toEqual([shrimpDropped]);
  expect(await history()).toHaveLength(1);
});

it("R18 F6 queda logo depois de gravar: a retomada entrega o aviso e a confirmação", async () => {
  await waitingAnswer("lançamento");
  const script: Script = {
    extractions: [replacing.completo],
    afterRegister: async () => {
      throw new Error("queda");
    },
  };
  const w = world(script);
  const msg = await w.say("paguei gelo 50");
  await expect(msg.run(0)).rejects.toThrow("queda");
  await msg.run(1);
  expect(await purposes(msg.id)).toEqual(["notice", "confirmation"]);
  expect(await drops(msg.id)).toEqual([shrimpDropped]);
});

it.each(["audio", "image"] as const)(
  "R18 F6 lançamento por %s: o aviso volta sem nova IA nem novo arquivo",
  async (kind) => {
    await waitingAnswer("lista");
    const script: Script = {
      extractions: [replacing.completo],
      transcripts: [{ text: "paguei gelo 50" }],
      failSend: failingOnly("aviso"),
    };
    const w = world(script);
    const msg = await w.media(kind);
    await expect(msg.run(0)).rejects.toThrow();
    script.failSend = undefined;
    await msg.run(1);
    expect(await sentOf(msg.id)).toEqual([
      expect.objectContaining({ purpose: "confirmation" }),
      listDropped,
    ]);
    expect(w.downloads).toHaveLength(1);
    expect(w.extractor.calls).toHaveLength(1);
    expect(w.transcriber.calls).toHaveLength(kind === "audio" ? 1 : 0);
  },
);

it.each(["respondida", "cancelada", "substituída", "vencida"])(
  "R18 F6 pergunta nova já %s quando o aviso é retomado",
  async (how) => {
    await waitingAnswer("lançamento");
    const sentFirst = how !== "substituída" && how !== "vencida";
    const script: Script = {
      extractions: [replacing["só pergunta"]],
      failSend: sentFirst ? failingOnly("aviso") : () => true,
    };
    const w = world(script);
    const msg = await w.say("paguei gelo");
    await expect(msg.run(0)).rejects.toThrow();
    if (how === "respondida")
      await (await world({ extractions: [replacing.completo] }).say("50")).run(0);
    if (how === "cancelada") await (await world().say("cancelar")).run(0);
    if (how === "substituída") await newerQuestion();
    if (how === "vencida") await expireQuestion(msg.id);
    // O recibo de "não consegui responder" também falha antes de sair.
    script.failSend = (_, text) => !isDrop(text);
    if (!sentFirst) await expect(msg.run(1)).rejects.toThrow();
    script.failSend = undefined;
    await msg.run(2);
    await again(msg, 3);
    expect(await sentOf(msg.id)).toEqual(
      sentFirst
        ? [expect.objectContaining({ purpose: "question" }), shrimpDropped]
        : [shrimpDropped, lateNotice],
    );
  },
);

it("R18 F6 teste vence depois do descarte: aviso e recusa saem", async () => {
  await waitingAnswer("lançamento");
  const script: Script = {
    extractions: [replacing["só pergunta"]],
    afterRegister: expire,
    failSend: () => true,
  };
  const w = world(script);
  const msg = await w.say("paguei gelo");
  await expect(msg.run(0)).rejects.toThrow();
  script.failSend = undefined;
  await msg.run(1);
  expect(await sentOf(msg.id)).toEqual([shrimpDropped, { purpose: "notice", text: trialNotice }]);
});

it.each(
  ["vínculo revogado", "empresa cancelada"].flatMap((how) =>
    ["antes da retomada", "com o envio já preparado"].map((when) => [how, when] as const),
  ),
)("R18 F6 %s %s: nada sai", async (how, when) => {
  await waitingAnswer("lançamento");
  const script: Script = { extractions: [replacing.completo], failSend: failingOnly("aviso") };
  const w = world(script);
  const msg = await w.say("paguei gelo 50");
  await expect(msg.run(0)).rejects.toThrow();
  script.failSend = undefined;
  const before = w.attempts.length;
  const lose = () => (how === "vínculo revogado" ? revoke() : companyStatus(DEMO, "canceled"));
  let lost = false;
  if (when === "antes da retomada") await lose();
  // Vínculo e conta já relidos; falta só a conferência final do próprio envio.
  else
    script.duringWindowLookup = async () => {
      if (!lost) await lose();
      lost = true;
    };
  await msg.run(1);
  expect(lost).toBe(when !== "antes da retomada");
  expect(w.attempts.slice(before).filter(isDrop)).toEqual([]);
  expect(await history()).toHaveLength(1);
});

it.each(["VER_FOLHA retirada", "sem mudança"])(
  "R18 F6 recorte na retomada, %s: o que foi descartado só é citado no mesmo recorte",
  (how) =>
    keepingMembership(DEV_PHONES.manager, async () => {
      const phone = DEV_PHONES.manager;
      await memberOf(`permissions='["VER_FOLHA"]'::jsonb`, phone);
      await waitingAnswer("lançamento", phone);
      const script: Script = {
        phone,
        extractions: [replacing.completo],
        failSend: failingOnly("aviso"),
      };
      const w = world(script);
      const msg = await w.say("paguei gelo 50");
      await expect(msg.run(0)).rejects.toThrow();
      if (how !== "sem mudança") await memberOf("permissions='[]'::jsonb", phone);
      script.failSend = undefined;
      const before = w.attempts.length;
      await msg.run(1);
      await again(msg, 2);
      const expected = how === "sem mudança" ? shrimpDropped : droppedUnnamed;
      expect(w.attempts.slice(before)).toEqual([expected.text]);
      expect(await drops(msg.id)).toEqual([expected]);
    }),
);

it("R18 F6 recorte muda com o primeiro envio já preparado: sai sem citar o item", () =>
  keepingMembership(DEV_PHONES.manager, async () => {
    const phone = DEV_PHONES.manager;
    await memberOf(`permissions='["VER_FOLHA"]'::jsonb`, phone);
    await waitingAnswer("lançamento", phone);
    const pause = pausedRefresh(() => memberOf("permissions='[]'::jsonb", phone));
    const w = world({
      phone,
      extractions: [replacing.completo],
      afterMemberships: pause.afterMemberships,
      afterRegister: pause.arm,
    });
    const msg = await w.say("paguei gelo 50");
    await msg.run(0);
    await pause.barrier.done;
    expect(pause.barrier.held).toBe(true);
    expect(await drops(msg.id)).toEqual([droppedUnnamed]);
  }));

it("R18 F6 fora da janela o aviso não sai, e a mensagem termina", async () => {
  await db.admin.query("update tenants set trial_ends_at=now()+interval '30 days'");
  await waitingAnswer("lançamento");
  let offset = 0;
  const script: Script = {
    now: () => new Date(Date.now() + offset),
    extractions: [replacing.completo],
    failSend: failingOnly("aviso"),
  };
  const w = world(script);
  const msg = await w.say("paguei gelo 50");
  await expect(msg.run(0)).rejects.toThrow();
  script.failSend = undefined;
  offset = PAST_TTL_MS;
  const before = w.attempts.length;
  await msg.run(1);
  expect(w.attempts.slice(before)).toEqual([]);
  expect(await state(msg.id)).toMatchObject({ status: "processed" });
});

it.each(["lançamento", "lista"] as const)(
  "R18 F6 última tentativa, só o aviso (%s) falha: a confirmação sai e nada é negado",
  async (what) => {
    await waitingAnswer(what);
    const w = world({ extractions: [replacing.completo], failSend: failingOnly("aviso") });
    const msg = await w.say("paguei gelo 50");
    await expect(msg.run(5)).rejects.toThrow();
    expect(await state(msg.id)).toMatchObject({ status: "failed" });
    expect(await purposes(msg.id)).toEqual(["confirmation"]);
    expect(denials(w.attempts)).toEqual([]);
    expect(await history()).toHaveLength(1);
  },
);

it("R18 F6 última tentativa com tudo falhando e lançamento gravado: nada é negado", async () => {
  await waitingAnswer("lançamento");
  const w = world({ extractions: [replacing["lote parcial"]], failSend: () => true });
  const msg = await w.say("paguei gelo 50");
  await expect(msg.run(5)).rejects.toThrow();
  // Só as entregas devidas foram tentadas: nenhum aviso de falha, qualquer que seja o texto dele.
  expect(w.attempts).toEqual([shrimpDropped.text, expect.stringContaining("Gelo")]);
  expect(await history()).toHaveLength(1);
});

it("R18 F6 mensagem que só abriu pergunta, falhada e reprocessada pela equipe: aviso e pergunta", async () => {
  await waitingAnswer("lançamento");
  const script: Script = { extractions: [replacing["só pergunta"]], failSend: () => true };
  const w = world(script);
  const msg = await w.say("paguei gelo");
  await expect(msg.run(5)).rejects.toThrow();
  await requeue(msg.id);
  script.failSend = undefined;
  await msg.run(0);
  expect(await purposes(msg.id)).toEqual(["notice", "question"]);
  expect(await drops(msg.id)).toEqual([shrimpDropped]);
  expect(w.extractor.calls).toHaveLength(1);
});

it("R18 F6 escolha gravada enquanto o lançamento era lido: a frase é a da troca registrada, e a retomada a repete igual", async () => {
  await waitingAnswer("lista");
  const script: Script = {
    extractions: [replacing.completo],
    failSend: failingOnly("nenhum"),
    beforeRegister: async () => {
      script.beforeRegister = undefined;
      const other = world({ failFirst: true });
      await expect((await other.say("2")).run(0)).rejects.toThrow();
    },
  };
  script.failSend = (_, text) => text === appliedText;
  const w = world(script);
  const msg = await w.say("paguei gelo 50");
  await expect(msg.run(0)).rejects.toThrow();
  script.failSend = undefined;
  await msg.run(1);
  await again(msg, 2);
  expect(await drops(msg.id)).toEqual([]);
  expect(await sentOf(msg.id)).toEqual([
    expect.objectContaining({ purpose: "confirmation" }),
    listApplied,
  ]);
});

it("R18 F6 lista cancelada pela própria pessoa durante o lançamento: não é anunciada de novo", async () => {
  await waitingAnswer("lista");
  const w = world({
    extractions: [replacing.completo],
    beforeRegister: async () => (await world().say("cancelar")).run(0),
  });
  const msg = await w.say("paguei gelo 50");
  await msg.run(0);
  expect(await purposes(msg.id)).toEqual(["confirmation"]);
});

/** Consulta admitida cuja resposta nunca saiu: falhou em definitivo. */
async function failedReport() {
  const w = world();
  const msg = await w.say("resumo hoje");
  w.failNextSend();
  await expect(msg.run(5)).rejects.toThrow();
  return msg;
}

it("R18 F5 duas consultas falhadas e devolvidas à fila disputam uma vaga: uma responde", async () => {
  const [a, b] = [await failedReport(), await failedReport()];
  await limitQueries(1);
  await requeue(a.id);
  await requeue(b.id);
  // As duas já foram pegas pelo worker e nenhuma foi admitida ainda.
  let seen = -1;
  const turn = await holding(
    quotaTurn,
    async () => {
      seen = await occupied();
    },
    2,
  );
  await Promise.all([a.run(0), b.run(0)]);
  await turn.done;
  const answers = [...(await purposes(a.id)), ...(await purposes(b.id))];
  expect(answers.toSorted()).toEqual(["notice", "report"]);
  expect(seen).toBe(0);
  expect(await consumption()).toEqual(seenOnce);
});

it("R18 F5 retentativa comum, sem a equipe, não perde a vaga para outra consulta", async () => {
  await limitQueries(1);
  const w = world();
  const msg = await w.say("resumo hoje");
  w.failNextSend();
  await expect(msg.run(0)).rejects.toThrow();
  const other = await world().say("resumo hoje");
  await other.run(0);
  expect((await sentOf(other.id))[0]?.text).toContain("acabaram");
  await msg.run(1);
  expect(await purposes(msg.id)).toEqual(["report"]);
  expect(await consumption()).toEqual(seenOnce);
});

it("R18 B pergunta entregue enquanto a gravação nova espera por ela continua valendo", async () => {
  const first = world({ extractions: [incomplete()] });
  const old = await first.say("paguei café");
  first.failNextSend();
  await expect(old.run(0)).rejects.toThrow();
  let turn: Awaited<ReturnType<typeof holding>> | undefined;
  const w = world({
    extractions: [replacing["só pergunta"]],
    // A gravação já segura a assinatura e a mensagem nova quando para na pergunta antiga.
    beforeRegister: async () => {
      turn = await holding(
        `select 1 from pending_questions where inbound_message_id='${old.id}' for update`,
        () =>
          db.admin.query(
            `insert into outbound_messages
               (id, tenant_id, inbound_message_id, wa_message_id, to_wa_id, text, purpose)
             select gen_random_uuid(), tenant_id, id, 'out.' || id, '5511900000000', 'Qual foi o valor?', 'question'
             from inbound_messages where id=$1`,
            [old.id],
          ),
      );
    },
  });
  const msg = await w.say("paguei gelo");
  await msg.run(0);
  await turn?.done;
  expect(turn).toBeDefined();
  expect(await statusOf(old.id)).toEqual(["open"]);
  // Junto da vencida fica o recibo de "não consegui responder".
  expect(await statusOf(msg.id)).toEqual(["expired", "answered"]);
  expect(await sentOf(msg.id)).toEqual([lateNotice]);
});

it("R18 F6 queda na última tentativa, logo depois de gravar: nada é negado", async () => {
  await waitingAnswer("lançamento");
  const w = world({
    extractions: [replacing.completo],
    afterRegister: async () => {
      throw new Error("queda");
    },
  });
  const msg = await w.say("paguei gelo 50");
  await expect(msg.run(5)).rejects.toThrow("queda");
  expect(await state(msg.id)).toMatchObject({ status: "failed" });
  expect(w.attempts).toEqual([]);
  expect(await history()).toHaveLength(1);
});

// R18 I1 a I3: achados da revisão independente.

const toSensitive = () =>
  db.admin.query(
    "update entries set category_id=(select id from categories where is_sensitive order by id limit 1)",
  );
const toPraia = () => db.admin.query(`update entries set unit_id=${unitId("Praia")}`, [DEMO]);
const batchFates: Record<string, () => Promise<unknown>> = {
  "categoria sensível": toSensitive,
  "unidade fora do acesso": toPraia,
  "sem mudança": nothing,
};
const changes = {
  desfazer: { text: "desfazer", receipt: "Pronto, desfiz o lançamento solicitado." },
  correção: { text: "foi 400", receipt: "Pronto, registrei a correção solicitada." },
} as const;
type Change = keyof typeof changes;
const changeCases = (Object.keys(changes) as Change[]).flatMap((change) =>
  Object.keys(batchFates).map((fate) => [change, fate] as const),
);
/** O lançador registra um lançamento e manda a mudança dele, citando a confirmação. */
async function changing(change: Change, script: Script) {
  const phone = DEV_PHONES.staff;
  const origin = await world({ phone, extractions: [expense] }).say("paguei camarão");
  await origin.run(0);
  const w = world({ phone, corrections: [correction(40000)], ...script });
  return { w, msg: await w.say(changes[change].text, await outboundId(origin.id)) };
}
const changed = async (change: Change) => {
  const { rows } = await db.admin.query(
    "select amount_cents::int total,version,deleted_at is not null undone from entries",
  );
  expect(rows).toEqual([
    change === "desfazer"
      ? { total: 45000, version: 2, undone: true }
      : { total: 40000, version: 2, undone: false },
  ]);
};

it.each(changeCases)("R18 I1 %s gravada e o lote muda antes do envio: %s", async (change, fate) => {
  const { w, msg } = await changing(change, {
    afterChange: batchFates[fate],
    failMark: true,
  });
  await expect(msg.run(0)).rejects.toThrow("queda depois do commit");
  await changed(change);
  const { receipt } = changes[change];
  if (fate === "sem mudança") {
    expect(w.attempts).toEqual([expect.stringContaining("Camarão")]);
    expect(w.attempts).not.toEqual([receipt]);
  } else expect(w.attempts).toEqual([receipt]);
  expect(await sentOf(msg.id)).toEqual([{ purpose: "notice", text: w.attempts[0] }]);
  // Retomada com a resposta já entregue: nem o recibo se repete.
  await msg.run(1);
  expect(w.attempts).toHaveLength(1);
});

it.each(Object.keys(changes) as Change[])(
  "R18 I1 %s negada no envio e recibo que falha: a retomada manda o recibo uma vez",
  async (change) => {
    const { w, msg } = await changing(change, { afterChange: toSensitive, failFirst: true });
    await expect(msg.run(0)).rejects.toThrow();
    await msg.run(1);
    const { receipt } = changes[change];
    expect(w.attempts).toEqual([receipt, receipt]);
    expect(await sentOf(msg.id)).toEqual([{ purpose: "notice", text: receipt }]);
    await changed(change);
  },
);

it.each(Object.keys(changes) as Change[])(
  "R18 I1 %s gravada e o vínculo é desativado antes do envio: nada sai",
  (change) =>
    keepingMembership(DEV_PHONES.staff, async () => {
      const { w, msg } = await changing(change, {
        afterChange: () => memberOf("status='deactivated', deactivated_at=now()", DEV_PHONES.staff),
      });
      await msg.run(0);
      expect(w.attempts).toEqual([]);
      await changed(change);
    }),
);

it.each(["perdida", "mantida"])(
  "R18 I2 pergunta que lista o lote de unidade inativa, unidade %s com o envio já preparado",
  async (how) => {
    const phone = DEV_PHONES.staff;
    await linkPraia(phone);
    await defaultTo("Praia", phone);
    try {
      const batch = { result: register([extracted(), extracted({ description: "Carvão" })]) };
      const origin = await world({ phone, extractions: [batch] }).say("paguei camarão e carvão");
      await origin.run(0);
      await unitStatus("Praia", "inactive");
      let looked = false;
      const w = world({
        phone,
        corrections: [correction(40000)],
        duringWindowLookup: async () => {
          looked = true;
          if (how === "perdida") await unlinkPraia(phone);
        },
      });
      const msg = await w.say("foi 400", await outboundId(origin.id));
      await msg.run(0);
      expect(looked).toBe(true);
      expect(w.attempts).toEqual(how === "perdida" ? [] : [expect.stringContaining("Carvão")]);
    } finally {
      await unitStatus("Praia", "active");
      await defaultTo("Matriz", phone);
      await unlinkPraia(phone);
    }
  },
);

const finalFailure = {
  purpose: "notice",
  text: expect.stringMatching(/^Tive um problema/),
};
const runToTheEnd = async (msg: { run: (n: number) => Promise<unknown> }) => {
  for (let retry = 0; retry <= 5; retry++) await expect(msg.run(retry)).rejects.toThrow();
};

it.each(
  (["lançamento", "lista"] as const).flatMap((what) =>
    ["só pergunta", "queda antes da pergunta"].map((how) => [what, how] as const),
  ),
)(
  "R18 I3 só o aviso de descarte (%s) saiu e a mensagem falha até o fim (%s): a pessoa é avisada",
  async (what, how) => {
    await waitingAnswer(what);
    const w = world({
      extractions: [replacing["só pergunta"]],
      ...(how === "só pergunta"
        ? { failSend: failingOnly("question") }
        : {
            afterMemberships: async () => {
              // O aviso já saiu: toda releitura seguinte cai.
              if (w.attempts.length > 0) throw new Error("queda");
            },
          }),
    });
    const msg = await w.say("paguei gelo");
    await runToTheEnd(msg);
    expect(await state(msg.id)).toMatchObject({ status: "failed" });
    expect(await replies(msg.id)).toEqual([dropOf(what), finalFailure]);
    expect(await history()).toEqual([]);
  },
);

it.each([
  ["lote parcial", "question", ["notice", "confirmation"]],
  ["completo", "confirmation", ["notice"]],
] as const)(
  "R18 I3 lançamento gravado (%s) e %s falha até o fim: nada é negado",
  async (kind, failing, delivered) => {
    await waitingAnswer("lançamento");
    const w = world({ extractions: [replacing[kind]], failSend: failingOnly(failing) });
    const msg = await w.say("paguei gelo 50");
    await runToTheEnd(msg);
    expect(await state(msg.id)).toMatchObject({ status: "failed" });
    expect((await replies(msg.id)).map((r) => r.purpose)).toEqual(delivered);
    expect(w.attempts.filter((text) => text.startsWith("Tive um problema"))).toEqual([]);
    expect(await history()).toHaveLength(1);
  },
);

it("R18 I3 aviso e pergunta entregues, queda ao concluir na última tentativa: sem aviso de falha", async () => {
  await waitingAnswer("lançamento");
  const w = world({ extractions: [replacing["só pergunta"]], failMark: true });
  const msg = await w.say("paguei gelo");
  await expect(msg.run(5)).rejects.toThrow("queda depois do commit");
  expect((await replies(msg.id)).map((r) => r.purpose)).toEqual(["notice", "question"]);
});

/** Gerente com Praia inativa entre as unidades de acesso. */
async function withInactivePraia(run: (phone: string) => Promise<void>) {
  const phone = DEV_PHONES.manager;
  await keepingMembership(phone, async () => {
    await memberOf("all_units=false", phone);
    await unlinkPraia(phone);
    await linkPraia(phone);
    await defaultTo("Praia", phone);
    try {
      await run(phone);
    } finally {
      await unitStatus("Praia", "active");
      await defaultTo("Matriz", phone);
      await unlinkPraia(phone);
    }
  });
}
const inactiveLinks = ["perdido", "mantido"];

it.each(inactiveLinks)(
  "R18 I2 consulta que inclui unidade inativa, vínculo com ela %s antes do envio",
  (how) =>
    withInactivePraia(async (phone) => {
      await (await world({ phone, extractions: [expense] }).say("paguei camarão")).run(0);
      await unitStatus("Praia", "inactive");
      let looked = false;
      const w = world({
        phone,
        extractions: [{ result: queryIntent }],
        queries: [
          {
            result: {
              kind: "query",
              query: { query: "summary", period: { kind: "today" }, unit: { kind: "all" } },
            },
          },
        ],
        duringWindowLookup: async () => {
          looked = true;
          if (how === "perdido") await unlinkPraia(phone);
        },
      });
      await (await w.say("quanto gastei hoje em todas?")).run(0);
      expect(looked).toBe(true);
      expect(w.attempts.filter((text) => text.includes("450,00"))).toHaveLength(
        how === "perdido" ? 0 : 1,
      );
    }),
);

it.each(inactiveLinks)(
  "R18 I2 aviso de importação de unidade inativa, vínculo com ela %s antes do envio",
  (how) =>
    withInactivePraia(async (phone) => {
      let armed = false;
      const w = world({
        phone,
        failFirst: true,
        duringWindowLookup: async () => {
          if (armed && how === "perdido") await unlinkPraia(phone);
        },
      });
      const msg = await w.document();
      await expect(msg.run(0)).rejects.toThrow();
      const [first] = w.attempts;
      expect(first).toContain("Praia");
      await unitStatus("Praia", "inactive");
      armed = true;
      await msg.run(1);
      expect(w.attempts.slice(1)).toEqual(how === "perdido" ? [] : [first]);
    }),
);

// RNF08.R1: se a releitura de autorização da consulta lançar após a resposta paga da IA,
// o consumo já gasto é persistido uma vez, sem converter a exceção em recusa ou efeito.
it("falha na revalidação da consulta em relatório: mede os dois usos e retoma sem duplicar", async () => {
  const outage = new Error("queda na releitura da autorização da consulta");
  let arm = true;
  let armed = false;
  const w = world({
    extractions: [{ result: queryIntent }, { result: queryIntent }],
    queries: [
      { result: { kind: "query", query: summary() } },
      { result: { kind: "query", query: summary() } },
    ],
    afterQuery: async () => {
      if (!arm) return;
      arm = false;
      armed = true;
    },
    afterMemberships: async () => {
      if (!armed) return;
      armed = false;
      throw outage;
    },
  });
  const msg = await w.say("quanto vendi?");
  const measured = async () =>
    (
      await db.admin.query(
        "select tenant_id, inbound_message_id from ai_usage order by created_at, id",
      )
    ).rows;
  const expectedRow = { tenant_id: DEMO, inbound_message_id: msg.id };

  await expect(msg.run(0)).rejects.toBe(outage);
  expect(arm).toBe(false);
  expect(armed).toBe(false);
  expect(w.extractor.calls).toHaveLength(1);
  expect(w.interpreter.calls).toHaveLength(1);
  expect(await measured()).toEqual([expectedRow, expectedRow]);
  expect((await db.admin.query("select id from whatsapp_queries")).rows).toEqual([]);
  expect((await db.admin.query("select id from pending_questions")).rows).toEqual([]);
  expect(w.attempts).toEqual([]);
  expect(await replies(msg.id)).toEqual([]);
  expect(await effects()).toMatchObject({
    entries: 0,
    versions: 0,
    suppliers: 0,
    pending: 0,
    usage: 2,
  });
  expect(await state(msg.id)).toMatchObject({ tenant_id: DEMO, write_blocked: false });

  // Na retomada com o vínculo válido, apenas as chamadas novas acrescentam uso.
  await msg.run(1);
  expect(w.extractor.calls).toHaveLength(2);
  expect(w.interpreter.calls).toHaveLength(2);
  expect(await measured()).toEqual([expectedRow, expectedRow, expectedRow, expectedRow]);
  expect(
    (await db.admin.query("select tenant_id, inbound_message_id, query_kind from whatsapp_queries"))
      .rows,
  ).toEqual([{ tenant_id: DEMO, inbound_message_id: msg.id, query_kind: "summary" }]);
  expect((await replies(msg.id)).map((r) => r.purpose)).toEqual(["report"]);
  expect(await effects()).toMatchObject({
    entries: 0,
    versions: 0,
    suppliers: 0,
    pending: 0,
    usage: 4,
  });
});

it("falha na revalidação da consulta em pergunta: mede os dois usos via settle e retoma sem duplicar", async () => {
  const outage = new Error("queda na releitura da autorização na pergunta");
  let arm = true;
  let armed = false;
  const first = asking();
  const second = asking();
  const w = world({
    extractions: [...(first.extractions ?? []), ...(second.extractions ?? [])],
    queries: [...(first.queries ?? []), ...(second.queries ?? [])],
    afterQuery: async () => {
      if (!arm) return;
      arm = false;
      armed = true;
    },
    afterMemberships: async () => {
      if (!armed) return;
      armed = false;
      throw outage;
    },
  });
  const msg = await w.say("quanto gastei?");
  const measured = async () =>
    (
      await db.admin.query(
        "select tenant_id, inbound_message_id from ai_usage order by created_at, id",
      )
    ).rows;
  const expectedRow = { tenant_id: DEMO, inbound_message_id: msg.id };

  await expect(msg.run(0)).rejects.toBe(outage);
  expect(arm).toBe(false);
  expect(armed).toBe(false);
  expect(w.extractor.calls).toHaveLength(1);
  expect(w.interpreter.calls).toHaveLength(1);
  expect(await measured()).toEqual([expectedRow, expectedRow]);
  expect((await db.admin.query("select id from whatsapp_queries")).rows).toEqual([]);
  expect((await db.admin.query("select id from pending_questions")).rows).toEqual([]);
  expect(w.attempts).toEqual([]);
  expect(await replies(msg.id)).toEqual([]);
  expect(await effects()).toMatchObject({
    entries: 0,
    versions: 0,
    suppliers: 0,
    pending: 0,
    usage: 2,
  });
  expect(await state(msg.id)).toMatchObject({ tenant_id: DEMO, write_blocked: false });

  // Na retomada com o vínculo válido, abre a pergunta e soma só as chamadas efetivamente novas.
  await msg.run(1);
  expect(w.extractor.calls).toHaveLength(2);
  expect(w.interpreter.calls).toHaveLength(2);
  expect(await measured()).toEqual([expectedRow, expectedRow, expectedRow, expectedRow]);
  expect((await db.admin.query("select id from whatsapp_queries")).rows).toEqual([]);
  expect((await replies(msg.id)).map((r) => r.purpose)).toEqual(["question"]);
  expect(
    (
      await db.admin.query(
        "select status, draft->>'kind' as kind from pending_questions where draft->>'kind' is distinct from 'query_delivery'",
      )
    ).rows,
  ).toEqual([{ status: "open", kind: "query" }]);
  expect(await effects()).toMatchObject({
    entries: 0,
    versions: 0,
    suppliers: 0,
    pending: 1,
    usage: 4,
  });
});

// RNF08.R1: leituras introduzidas ou ampliadas pela B4 em consultas (busca de pergunta em ask(),
// contagem preliminar de ocupação e saída antecipada para cobrança com relatório já entregue).
it("B4 leituras IA · busca de pergunta em ask(): mede extração e interpretação e retoma sem duplicar", async () => {
  const outage = new Error("queda na busca de pergunta pendente em ask()");
  let arm = true;
  let armed = false;
  const first = asking();
  const second = asking();
  const w = world({
    extractions: [...(first.extractions ?? []), ...(second.extractions ?? [])],
    queries: [...(first.queries ?? []), ...(second.queries ?? [])],
    afterQuery: async () => {
      if (!arm) return;
      arm = false;
      armed = true;
    },
    beforeFindOpenPendingQuestion: () => {
      if (!armed) return;
      armed = false;
      throw outage;
    },
  });
  const msg = await w.say("quanto gastei?");
  const measured = async () =>
    (
      await db.admin.query(
        "select tenant_id, inbound_message_id from ai_usage order by created_at, id",
      )
    ).rows;
  const expectedRow = { tenant_id: DEMO, inbound_message_id: msg.id };

  await expect(msg.run(0)).rejects.toBe(outage);
  expect(arm).toBe(false);
  expect(armed).toBe(false);
  expect(w.extractor.calls).toHaveLength(1);
  expect(w.interpreter.calls).toHaveLength(1);
  expect(await measured()).toEqual([expectedRow, expectedRow]);
  expect((await db.admin.query("select id from whatsapp_queries")).rows).toEqual([]);
  expect((await db.admin.query("select id from pending_questions")).rows).toEqual([]);
  expect(w.attempts).toEqual([]);
  expect(await replies(msg.id)).toEqual([]);
  expect(await effects()).toMatchObject({
    entries: 0,
    versions: 0,
    suppliers: 0,
    pending: 0,
    usage: 2,
  });
  expect(await state(msg.id)).toMatchObject({ tenant_id: DEMO, write_blocked: false });

  // Na retomada, a busca real funciona, soma apenas as duas novas chamadas e abre uma única pergunta.
  await msg.run(1);
  expect(w.extractor.calls).toHaveLength(2);
  expect(w.interpreter.calls).toHaveLength(2);
  expect(await measured()).toEqual([expectedRow, expectedRow, expectedRow, expectedRow]);
  expect((await db.admin.query("select id from whatsapp_queries")).rows).toEqual([]);
  expect((await replies(msg.id)).map((r) => r.purpose)).toEqual(["question"]);
  expect(
    (
      await db.admin.query(
        "select status, draft->>'kind' as kind from pending_questions where draft->>'kind' is distinct from 'query_delivery'",
      )
    ).rows,
  ).toEqual([{ status: "open", kind: "query" }]);
  expect(await effects()).toMatchObject({
    entries: 0,
    versions: 0,
    suppliers: 0,
    pending: 1,
    usage: 4,
  });
});

it("B4 leituras IA · contagem preliminar de ocupação: mede a extração sem interpretar e retoma com relatório", async () => {
  const outage = new Error("queda na contagem preliminar de ocupação");
  let arm = true;
  let armed = false;
  const w = world({
    extractions: [{ result: queryIntent }, { result: queryIntent }],
    queries: [{ result: { kind: "query", query: summary() } }],
    afterExtraction: async () => {
      if (!arm) return;
      arm = false;
      armed = true;
    },
    beforeCountOccupied: () => {
      if (!armed) return;
      armed = false;
      throw outage;
    },
  });
  const msg = await w.say("quanto vendi?");
  const measured = async () =>
    (
      await db.admin.query(
        "select tenant_id, inbound_message_id from ai_usage order by created_at, id",
      )
    ).rows;
  const expectedRow = { tenant_id: DEMO, inbound_message_id: msg.id };

  await expect(msg.run(0)).rejects.toBe(outage);
  expect(arm).toBe(false);
  expect(armed).toBe(false);
  expect(w.extractor.calls).toHaveLength(1);
  expect(w.interpreter.calls).toHaveLength(0);
  expect(await measured()).toEqual([expectedRow]);
  expect((await db.admin.query("select id from whatsapp_queries")).rows).toEqual([]);
  expect((await db.admin.query("select id from pending_questions")).rows).toEqual([]);
  expect(w.attempts).toEqual([]);
  expect(await replies(msg.id)).toEqual([]);
  expect(await effects()).toMatchObject({
    entries: 0,
    versions: 0,
    suppliers: 0,
    pending: 0,
    usage: 1,
  });
  expect(await state(msg.id)).toMatchObject({ tenant_id: DEMO, write_blocked: false });

  // Na retomada, a contagem real libera a consulta: mais uma extração e uma interpretação (3 usos).
  await msg.run(1);
  expect(w.extractor.calls).toHaveLength(2);
  expect(w.interpreter.calls).toHaveLength(1);
  expect(await measured()).toEqual([expectedRow, expectedRow, expectedRow]);
  expect(
    (await db.admin.query("select tenant_id, inbound_message_id, query_kind from whatsapp_queries"))
      .rows,
  ).toEqual([{ tenant_id: DEMO, inbound_message_id: msg.id, query_kind: "summary" }]);
  expect((await replies(msg.id)).map((r) => r.purpose)).toEqual(["report"]);
  expect(await effects()).toMatchObject({
    entries: 0,
    versions: 0,
    suppliers: 0,
    pending: 0,
    usage: 3,
  });
});

it("B4 leituras IA · relatório entregue entre as duas checagens: mede uso fresco da extração e mantém cobrança idempotente", async () => {
  const concurrent = world({
    extractions: [{ result: queryIntent }],
    queries: [{ result: { kind: "query", query: summary() } }],
    failCharge: true,
  });
  let trigger = true;
  let msg!: Awaited<ReturnType<ReturnType<typeof world>["say"]>>;
  const w = world({
    extractions: [{ result: queryIntent }],
    queries: [{ result: { kind: "query", query: summary() } }],
    failMark: true,
    afterExtraction: async () => {
      if (!trigger) return;
      trigger = false;
      // Outro consumidor reivindica a mensagem ainda em processing, envia o relatório e cai antes da cobrança.
      await expect(concurrent.rerun(msg, 0)).rejects.toThrow("queda na cobrança");
    },
  });
  msg = await w.say("quanto vendi esse mês?");
  const measured = async () =>
    (
      await db.admin.query(
        "select tenant_id, inbound_message_id from ai_usage order by created_at, id",
      )
    ).rows;
  const expectedRow = { tenant_id: DEMO, inbound_message_id: msg.id };

  await expect(msg.run(0)).rejects.toThrow("queda depois do commit");
  expect(trigger).toBe(false);
  expect(concurrent.extractor.calls).toHaveLength(1);
  expect(concurrent.interpreter.calls).toHaveLength(1);
  expect(w.extractor.calls).toHaveLength(1);
  expect(w.interpreter.calls).toHaveLength(0);
  expect(await measured()).toEqual([expectedRow, expectedRow, expectedRow]);
  expect(
    (await db.admin.query("select tenant_id, inbound_message_id, query_kind from whatsapp_queries"))
      .rows,
  ).toEqual([{ tenant_id: DEMO, inbound_message_id: msg.id, query_kind: "summary" }]);
  expect((await replies(msg.id)).map((r) => r.purpose)).toEqual(["report"]);
  expect(await effects()).toMatchObject({
    entries: 0,
    versions: 0,
    suppliers: 0,
    pending: 0,
    usage: 3,
  });

  // Retomada normal entra sem uso novo: preserva cobrança idempotente e não duplica medição.
  await msg.run(1);
  expect(w.extractor.calls).toHaveLength(1);
  expect(w.interpreter.calls).toHaveLength(0);
  expect(await measured()).toEqual([expectedRow, expectedRow, expectedRow]);
  expect(
    (await db.admin.query("select tenant_id, inbound_message_id, query_kind from whatsapp_queries"))
      .rows,
  ).toEqual([{ tenant_id: DEMO, inbound_message_id: msg.id, query_kind: "summary" }]);
  expect((await replies(msg.id)).map((r) => r.purpose)).toEqual(["report"]);
  expect(await state(msg.id)).toMatchObject({ status: "processed" });
});
