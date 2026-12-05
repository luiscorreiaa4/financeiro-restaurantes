import { readFileSync } from "node:fs";
import {
  createFakeCorrectionExtractor,
  createFakeEntryExtractor,
  createFakeItemCategorizer,
  createFakeTranscriber,
} from "@app/ai";
import type { ExtractedEntry, ExtractionResult, SenderMembership } from "@app/core";
import {
  type AudioConverter,
  DEFAULT_USAGE_LIMITS,
  DOCUMENT_MAX_BYTES,
  fail,
  MEDIA_TOO_LARGE,
  type MediaDownloader,
  ok,
  type QrCodeReader,
} from "@app/core";
import {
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
import {
  DOCUMENT_TOO_BIG_TEXT,
  IMPORT_COMING_SOON_TEXT,
  MISSING_CNPJ_HINT,
  NFE_ALPHANUMERIC_KEY_TEXT,
  NFE_NOT_AUTHORIZED_TEXT,
  NFE_OUTGOING_TEXT,
  NFE_RECIPIENT_MISMATCH_TEXT,
  NFE_TOO_MANY_ITEMS_TEXT,
  NFE_UNIT_NOT_ACCESSIBLE_TEXT,
  NFE_UNSAFE_XML_TEXT,
  NOT_NFE_TEXT,
  PDF_SEND_XML_TEXT,
  SEND_XML_FORBIDDEN_TEXT,
} from "../src/modules/entries/messages";
import { SupplierDocumentConflictError } from "../src/modules/fiscal/register-nfe-xml";
import { UNSUPPORTED_TYPE_TEXT } from "../src/modules/inbound/messages";
import { createFailureNotifier } from "../src/modules/inbound/notify-failure";
import { createProcessInbound } from "../src/modules/inbound/process-inbound";
import {
  createRouteInbound,
  defaultHandlers,
  type RouteContext,
} from "../src/modules/inbound/route-inbound";

let db: TestDatabase;

const noQueries = { shortcut: async () => {}, freeForm: async () => {} };
const DEMO = "0190a000-0000-7000-8000-000000000001";
const MATRIZ = "0190a000-0000-7000-8000-000000000011";
const PRAIA = "0190a000-0000-7000-8000-000000000013";

// CNPJs das fixtures: emitente 12345678000190, destinatário 98765432000110.
const RESTAURANT_CNPJ = "98765432000110";
const OTHER_CNPJ = "11222333000181";

const fixtureBytes = (name: string) =>
  new Uint8Array(readFileSync(new URL(`./fixtures/nfe/${name}.xml`, import.meta.url)));
const xmlFile = (name: string) => ({ bytes: fixtureBytes(name), contentType: "text/xml" });
const KEY_SIMPLES = "35260112345678000190550010000001011100000010";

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
    "truncate outbound_messages, whatsapp_opt_ins, pending_questions, ai_usage, inbound_messages cascade",
  );
  await db.admin.query("delete from entry_versions");
  await db.admin.query("delete from entries");
  await db.admin.query("delete from fiscal_documents");
  await db.admin.query("update tenants set cnpj = null where id = $1", [DEMO]);
  await db.admin.query("update units set cnpj = null where tenant_id = $1", [DEMO]);
  await db.admin.query("delete from suppliers where tenant_id = $1", [DEMO]);
});

interface Script {
  extractions?: Parameters<typeof createFakeEntryExtractor>[0];
  corrections?: Parameters<typeof createFakeCorrectionExtractor>[0];
  categorizations?: Parameters<typeof createFakeItemCategorizer>[0];
  files?: Record<string, { bytes: Uint8Array; contentType: string }>;
  qr?: string | null;
  /** A primeira consulta de nota repetida não enxerga nada: simula a corrida de dois jobs. */
  blindFirstFiscalLookup?: boolean;
  /** `store.register` falha com este erro (para provar o que acontece com o uso de IA e o erro). */
  registerError?: unknown;
}

function world(script: Script = {}) {
  const logger = createLogger("silent");
  const ingestDb = createDatabase(db.ingest);
  const sender = createDevMessageSender({
    repo: createOutboundMessageRepo(ingestDb),
    nodeEnv: "test",
  });
  const clock = createSystemClock();
  const categorizer = createFakeItemCategorizer(script.categorizations ?? []);
  const mediaStore = createInMemoryMediaStore();
  const downloads: string[] = [];
  const maxBytesAsked: (number | undefined)[] = [];
  const downloader: MediaDownloader = {
    async download(mediaId, options) {
      downloads.push(mediaId);
      maxBytesAsked.push(options?.maxBytes);
      const file = script.files?.[mediaId];
      if (file && options?.maxBytes !== undefined && file.bytes.length > options.maxBytes) {
        return fail("MediaUnavailable", { detail: MEDIA_TOO_LARGE });
      }
      return file ? ok(file) : fail("MediaUnavailable", { detail: "arquivo_ausente" });
    },
  };
  const audioConverter: AudioConverter = {
    async toMp3() {
      return ok({
        bytes: new Uint8Array(80000),
        contentType: "audio/mpeg" as const,
        bitsPerSecond: 32_000,
      });
    },
  };
  const qrReader: QrCodeReader = { read: () => script.qr ?? null };
  const realStore = createEntryStore(createDatabase(db.app));
  let lookups = 0;
  const store = {
    ...realStore,
    async findFiscalDocument(tenantId: string, key: string) {
      lookups += 1;
      return script.blindFirstFiscalLookup && lookups === 1
        ? null
        : realStore.findFiscalDocument(tenantId, key);
    },
    async register(registration: Parameters<typeof realStore.register>[0]) {
      if (script.registerError !== undefined) throw script.registerError;
      return realStore.register(registration);
    },
  };
  const entryHandlers = createEntryHandlers({
    store,
    extractor: createFakeEntryExtractor(script.extractions ?? []),
    correctionExtractor: createFakeCorrectionExtractor(script.corrections ?? []),
    itemCategorizer: categorizer,
    clock,
    media: {
      downloader,
      store: mediaStore,
      inbound: createInboundMediaRepo(ingestDb),
      audioConverter,
      transcriber: createFakeTranscriber([]),
      qrReader,
      limits: DEFAULT_USAGE_LIMITS,
    },
    queries: noQueries,
    newId: uuidv7,
    logger,
  });
  const route = createRouteInbound({
    directory: createSenderDirectory(ingestDb),
    senderRepo: createInboundSenderRepo(ingestDb),
    conversation: createTenantConversationRepo(createDatabase(db.app)),
    sender,
    clock,
    handlers: { ...defaultHandlers(logger), ...entryHandlers },
    supportContact: "suporte@exemplo.com.br",
    logger,
    usageGuard: {
      store: createUsageGuardStore(createDatabase(db.app)),
      limits: DEFAULT_USAGE_LIMITS,
    },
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

  async function receive(payload: unknown) {
    const [message] = parseWebhook(payload).messages;
    if (!message) throw new Error("payload do teste não gerou mensagem");
    const [stored] = await createInboundIngestRepo(ingestDb).saveMessages([message]);
    const id = stored?.id ?? "";
    const run = (retryCount = 0) =>
      processInbound(
        { inboundMessageId: id, waMessageId: message.waMessageId },
        { retryCount, retryLimit: 5 },
      );
    return { id, run, outcome: await run() };
  }
  const sayDocument = (
    waId: string,
    mediaId: string,
    options: { filename?: string; mimeType?: string } = {},
  ) =>
    receive(
      buildMediaWebhookPayload({
        waId,
        waMessageId: `dev.wamid.${uuidv7()}`,
        kind: "document",
        mediaId,
        mimeType: options.mimeType ?? "text/xml",
        filename: options.filename ?? "nota.xml",
        sentAt: new Date(),
      }),
    );
  const say = (waId: string, text: string, replyTo?: string) =>
    receive(
      buildTextWebhookPayload({
        waId,
        waMessageId: `dev.wamid.${uuidv7()}`,
        text,
        replyToWaMessageId: replyTo,
        sentAt: new Date(),
      }),
    );
  const sayImage = (waId: string, mediaId: string) =>
    receive(
      buildMediaWebhookPayload({
        waId,
        waMessageId: `dev.wamid.${uuidv7()}`,
        kind: "image",
        mediaId,
        mimeType: "image/jpeg",
        sentAt: new Date(),
      }),
    );
  return {
    sayDocument,
    say,
    sayImage,
    categorizer,
    mediaStore,
    downloads,
    maxBytesAsked,
    entryHandlers,
  };
}

const OWNER = DEV_PHONES.owner.replace("+", "");
const STAFF = DEV_PHONES.staff.replace("+", "");
const MANAGER = DEV_PHONES.manager.replace("+", "");

const replies = async () =>
  (
    await db.admin.query<{ wa_message_id: string; purpose: string; text: string }>(
      "select wa_message_id, purpose, text from outbound_messages order by created_at, id",
    )
  ).rows;
const lastReply = async () => (await replies()).at(-1);
const entryRows = async () =>
  (
    await db.admin.query<{
      description: string;
      amount_cents: string;
      flags: string[];
      deleted_at: Date | null;
      category_name: string | null;
      supplier_id: string | null;
      unit_id: string;
      occurred_on: string;
      inbound_message_id: string;
      channel: string;
    }>(
      `select e.description, e.amount_cents, e.flags, e.deleted_at, c.name as category_name,
              e.supplier_id, e.unit_id, e.occurred_on::text as occurred_on,
              e.inbound_message_id,
              (select v.channel from entry_versions v where v.entry_id = e.id and v.version = 1) as channel
         from entries e left join categories c on c.id = e.category_id
        order by e.created_at, e.position`,
    )
  ).rows;
const fiscalRows = async () =>
  (
    await db.admin.query<{
      access_key: string;
      source: string;
      issuer_cnpj: string | null;
      total_cents: string | null;
      items: unknown;
      installments: unknown;
      file_key: string | null;
    }>(
      "select access_key, source, issuer_cnpj, total_cents, items, installments, file_key from fiscal_documents",
    )
  ).rows;
const setTenantCnpj = (cnpj: string | null) =>
  db.admin.query("update tenants set cnpj = $2 where id = $1", [DEMO, cnpj]);
const setUnitCnpj = (id: string, cnpj: string | null) =>
  db.admin.query("update units set cnpj = $2 where id = $1", [id, cnpj]);

describe("XML de NF-e pelo WhatsApp (E14a, RF31)", () => {
  it("RF31.CA01: 3 itens em 2 categorias, total igual ao vNF, fornecedor criado com o CNPJ", async () => {
    await setTenantCnpj(RESTAURANT_CNPJ);
    const w = world({
      files: { "dev.media.x1": xmlFile("nfe-frete-desconto") },
      categorizations: [["Mercearia", "Limpeza", "Carnes"]],
    });
    const { id } = await w.sayDocument(OWNER, "dev.media.x1", { filename: "nfe.xml" });

    const rows = await entryRows();
    expect(rows.map((row) => [row.category_name, Number(row.amount_cents)]).sort()).toEqual(
      [
        ["Carnes", 20050],
        ["Limpeza", 5500],
        ["Mercearia", 9000],
      ].sort(),
    );
    expect(rows.reduce((sum, row) => sum + Number(row.amount_cents), 0)).toBe(34550);
    expect(rows.every((row) => row.inbound_message_id === id && row.channel === "whatsapp")).toBe(
      true,
    );
    expect(rows.every((row) => row.occurred_on === "2026-01-15")).toBe(true);

    const suppliers = await db.admin.query<{ name: string; document: string; origin: string }>(
      "select name, document, origin from suppliers where tenant_id = $1",
      [DEMO],
    );
    expect(suppliers.rows).toEqual([
      expect.objectContaining({ document: "12345678000190", origin: "invoice" }),
    ]);
    expect(rows.every((row) => row.supplier_id !== null)).toBe(true);

    const [fiscal] = await fiscalRows();
    expect(fiscal).toMatchObject({
      access_key: "35260112345678000190550010000001021100000026",
      source: "nfe_xml",
      issuer_cnpj: "12345678000190",
      total_cents: "34550",
    });
    expect(fiscal?.items).toHaveLength(3);
    expect(fiscal?.installments).toHaveLength(2);
    expect(w.mediaStore.files.has(fiscal?.file_key ?? "")).toBe(true);

    // O categorizador recebeu só descrições e NCM, nunca valores.
    expect(w.categorizer.calls).toHaveLength(1);
    const call = w.categorizer.calls[0];
    expect(call?.items).toEqual([
      { description: "ARROZ TIPO 1 5KG", ncm: "10063011" },
      { description: "DETERGENTE NEUTRO 5L", ncm: "34022000" },
      { description: "ALCATRA BOV KG", ncm: "02013000" },
    ]);
    expect(JSON.stringify(call)).not.toMatch(/\d{2,}\.\d{2}|valueCents/);

    const usage = await db.admin.query("select inbound_message_id from ai_usage");
    expect(usage.rows).toEqual([{ inbound_message_id: id }]);

    const confirmation = await lastReply();
    expect(confirmation?.purpose).toBe("confirmation");
    expect(confirmation?.text).toContain("🧾 NF-e de FORNECEDOR EXEMPLO & FILHOS LTDA");
    expect(confirmation?.text).toContain("✅ Registrado (Matriz):");
    expect(confirmation?.text).not.toContain(MISSING_CNPJ_HINT);
  });

  it("RF31.CA02: chave já registrada por foto não grava nada e responde como nota repetida", async () => {
    await setTenantCnpj(RESTAURANT_CNPJ);
    const extraction: ExtractionResult = {
      intent: "register",
      entries: [
        {
          type: "expense",
          description: "Mercado",
          occurred_on: null,
          paid_on: null,
          orders: null,
          asset_kind: null,
          asset_decision: null,
          quantity: null,
          quantity_unit: null,
          unit_price_cents: null,
          total_cents: 10000,
          category_hint: null,
          supplier_hint: null,
          payment_method_hint: null,
          sales_channel_hint: null,
          missing_fields: [],
        } satisfies ExtractedEntry,
      ],
      question: null,
      unit_hint: null,
      also_asked_query: false,
    };
    const w = world({
      qr: `https://sefaz.exemplo/qr?chNFe=${KEY_SIMPLES}`,
      extractions: [{ result: extraction }],
      files: {
        "dev.media.p1": { bytes: new Uint8Array([4, 5, 6]), contentType: "image/jpeg" },
        "dev.media.x2": xmlFile("nfe-simples"),
      },
      categorizations: [["Mercearia"]],
    });
    await w.sayImage(OWNER, "dev.media.p1");
    const before = await entryRows();
    expect(before).toHaveLength(1);

    await w.sayDocument(OWNER, "dev.media.x2");
    expect(await entryRows()).toHaveLength(before.length);
    expect(await fiscalRows()).toHaveLength(1);
    expect((await lastReply())?.text).toMatch(/^Essa nota já foi registrada em \d\d\/\d\d por /);
    expect(w.categorizer.calls).toHaveLength(0);
  });

  it("o mesmo XML duas vezes grava uma vez só; reprocessar o mesmo job não duplica nem responde de novo", async () => {
    await setTenantCnpj(RESTAURANT_CNPJ);
    const w = world({
      files: { "dev.media.x3": xmlFile("nfe-simples") },
      categorizations: [["Mercearia"]],
    });
    const first = await w.sayDocument(OWNER, "dev.media.x3");
    expect(await entryRows()).toHaveLength(1);
    const repliesAfterFirst = (await replies()).length;

    // Mesmo job de novo (fila entregou duas vezes): nada novo.
    await first.run(1);
    expect(await entryRows()).toHaveLength(1);
    expect((await replies()).length).toBe(repliesAfterFirst);

    // Mesmo arquivo em outra mensagem: nota repetida.
    await w.sayDocument(OWNER, "dev.media.x3");
    expect(await fiscalRows()).toHaveLength(1);
    expect(await entryRows()).toHaveLength(1);
    expect((await lastReply())?.text).toMatch(/^Essa nota já foi registrada em \d\d\/\d\d por /);
  });

  it("corrida de dois jobs: a chave única perde a disputa e a resposta é a de nota repetida", async () => {
    await setTenantCnpj(RESTAURANT_CNPJ);
    const files = { "dev.media.x4": xmlFile("nfe-simples") };
    const winner = world({ files, categorizations: [["Mercearia"]] });
    await winner.sayDocument(OWNER, "dev.media.x4");
    // O segundo job não vê a nota no 1º lookup, tenta gravar e bate na chave única.
    const loser = world({ files, categorizations: [["Mercearia"]], blindFirstFiscalLookup: true });
    await loser.sayDocument(OWNER, "dev.media.x4");

    expect(await fiscalRows()).toHaveLength(1);
    expect(await entryRows()).toHaveLength(1);
    expect((await lastReply())?.text).toMatch(/^Essa nota já foi registrada em \d\d\/\d\d por /);
    // O uso de IA da tentativa perdedora continua registrado (custo real).
    const usage = await db.admin.query("select 1 from ai_usage");
    expect(usage.rowCount).toBe(2);
  });

  it("Review Focus 4: lançador envia nota de unidade que ele não acessa: recusa, nada gravado", async () => {
    await setUnitCnpj(MATRIZ, OTHER_CNPJ);
    await setUnitCnpj(PRAIA, RESTAURANT_CNPJ);
    const w = world({ files: { "dev.media.x5": xmlFile("nfe-simples") } });
    await w.sayDocument(STAFF, "dev.media.x5");
    expect(await entryRows()).toHaveLength(0);
    expect(await fiscalRows()).toHaveLength(0);
    expect((await lastReply())?.text).toBe(NFE_UNIT_NOT_ACCESSIBLE_TEXT);
    expect(w.categorizer.calls).toHaveLength(0);
  });

  it("gerente com acesso à outra unidade lança nela", async () => {
    await setUnitCnpj(MATRIZ, OTHER_CNPJ);
    await setUnitCnpj(PRAIA, RESTAURANT_CNPJ);
    const w = world({
      files: { "dev.media.x6": xmlFile("nfe-simples") },
      categorizations: [["Mercearia"]],
    });
    await w.sayDocument(MANAGER, "dev.media.x6");
    expect((await entryRows())[0]?.unit_id).toBe(PRAIA);
  });

  it("Review Focus 5: anexo .exe nunca é baixado", async () => {
    const w = world({ files: { "dev.media.e1": xmlFile("nfe-simples") } });
    await w.sayDocument(OWNER, "dev.media.e1", {
      filename: "virus.exe",
      mimeType: "application/xml",
    });
    expect(w.downloads).toEqual([]);
    expect((await lastReply())?.text).toBe(UNSUPPORTED_TYPE_TEXT);
    expect(await entryRows()).toHaveLength(0);
  });

  it("PDF pede o XML; planilha e extrato avisam que chega em breve; nenhum é baixado", async () => {
    const w = world({});
    await w.sayDocument(OWNER, "dev.media.d1", {
      filename: "danfe.pdf",
      mimeType: "application/pdf",
    });
    expect((await lastReply())?.text).toBe(PDF_SEND_XML_TEXT);
    await w.sayDocument(OWNER, "dev.media.d2", { filename: "vendas.csv", mimeType: "text/csv" });
    expect((await lastReply())?.text).toBe(IMPORT_COMING_SOON_TEXT);
    await w.sayDocument(OWNER, "dev.media.d3", {
      filename: "extrato.ofx",
      mimeType: "application/x-ofx",
    });
    expect((await lastReply())?.text).toBe(IMPORT_COMING_SOON_TEXT);
    expect(w.downloads).toEqual([]);
  });

  it("destinatário diferente com CNPJ cadastrado: recusa", async () => {
    await setTenantCnpj(OTHER_CNPJ);
    const w = world({ files: { "dev.media.m1": xmlFile("nfe-simples") } });
    await w.sayDocument(OWNER, "dev.media.m1");
    expect((await lastReply())?.text).toBe(NFE_RECIPIENT_MISMATCH_TEXT);
    expect(await entryRows()).toHaveLength(0);
    expect(await fiscalRows()).toHaveLength(0);
  });

  it("empresa sem CNPJ cadastrado: grava na unidade atual e avisa para cadastrar", async () => {
    const w = world({
      files: { "dev.media.n1": xmlFile("nfe-simples") },
      categorizations: [["Mercearia"]],
    });
    await w.sayDocument(OWNER, "dev.media.n1");
    expect(await entryRows()).toHaveLength(1);
    expect((await lastReply())?.text).toContain(MISSING_CNPJ_HINT);
  });

  it("nota de saída (emitida pela própria empresa): recusa", async () => {
    await setTenantCnpj(RESTAURANT_CNPJ);
    const w = world({ files: { "dev.media.s1": xmlFile("nfe-saida") } });
    await w.sayDocument(OWNER, "dev.media.s1");
    expect((await lastReply())?.text).toBe(NFE_OUTGOING_TEXT);
    expect(await entryRows()).toHaveLength(0);
  });

  it("nota não autorizada: recusa", async () => {
    await setTenantCnpj(RESTAURANT_CNPJ);
    // A fixture já usa o layout real (protocolo irmão de NFe); só troca o status para "denegada".
    const xml = new TextDecoder()
      .decode(fixtureBytes("nfe-simples"))
      .replace("<cStat>100</cStat>", "<cStat>110</cStat>");
    const w = world({
      files: { "dev.media.u1": { bytes: new TextEncoder().encode(xml), contentType: "text/xml" } },
    });
    await w.sayDocument(OWNER, "dev.media.u1");
    expect((await lastReply())?.text).toBe(NFE_NOT_AUTHORIZED_TEXT);
    expect(await entryRows()).toHaveLength(0);
  });

  it("CNPJ alfanumérico na chave: aviso próprio, nada gravado", async () => {
    const xml = new TextDecoder()
      .decode(fixtureBytes("nfe-simples"))
      .replace("NFe35260112345678000190", "NFe3526011234567800AB90");
    const w = world({
      files: { "dev.media.a1": { bytes: new TextEncoder().encode(xml), contentType: "text/xml" } },
    });
    await w.sayDocument(OWNER, "dev.media.a1");
    expect((await lastReply())?.text).toBe(NFE_ALPHANUMERIC_KEY_TEXT);
    expect(await entryRows()).toHaveLength(0);
  });

  it("XML que não é NF-e: recusa", async () => {
    const w = world({
      files: {
        "dev.media.o1": {
          bytes: new TextEncoder().encode("<a><b>1</b></a>"),
          contentType: "text/xml",
        },
        "dev.media.o2": { bytes: new TextEncoder().encode("não é xml"), contentType: "text/xml" },
      },
    });
    await w.sayDocument(OWNER, "dev.media.o1");
    expect((await lastReply())?.text).toBe(NOT_NFE_TEXT);
    await w.sayDocument(OWNER, "dev.media.o2");
    expect((await lastReply())?.text).toBe(NOT_NFE_TEXT);
  });

  it("DOCTYPE e entidades: recusado sem gravar nada", async () => {
    const w = world({ files: { "dev.media.k1": xmlFile("evil-doctype") } });
    await w.sayDocument(OWNER, "dev.media.k1");
    expect((await lastReply())?.text).toBe(NFE_UNSAFE_XML_TEXT);
    expect(await entryRows()).toHaveLength(0);
    expect(await fiscalRows()).toHaveLength(0);
  });

  it("XML acima de 10 MB: recusado, nada guardado", async () => {
    const big = { bytes: new Uint8Array(DOCUMENT_MAX_BYTES + 1), contentType: "text/xml" };
    const w = world({ files: { "dev.media.b1": big } });
    await w.sayDocument(OWNER, "dev.media.b1");
    expect((await lastReply())?.text).toBe(DOCUMENT_TOO_BIG_TEXT);
    expect(w.mediaStore.files.size).toBe(0);
    expect(await entryRows()).toHaveLength(0);
  });

  it("quem não tem a permissão de enviar XML (contador) é barrado sem baixar", async () => {
    const w = world({ files: { "dev.media.c1": xmlFile("nfe-simples") } });
    const sent: string[] = [];
    const sender: SenderMembership = {
      membershipId: uuidv7(),
      tenantId: DEMO,
      tenantName: "Restaurante Demo",
      userId: uuidv7(),
      userName: "Contadora",
      role: "accountant",
      status: "active",
      allUnits: true,
      unitIds: [],
      defaultUnitId: MATRIZ,
      permissions: [],
      panelAccess: true,
      tenantUnitIds: [MATRIZ, PRAIA],
      tenantUnits: [],
    } as unknown as SenderMembership;
    const context: RouteContext = {
      message: {
        id: uuidv7(),
        waMessageId: "dev.wamid.contador",
        waId: null,
        waUserId: null,
        type: "document",
        text: null,
        replyToWaMessageId: null,
        media: { id: "dev.media.c1", mimeType: "text/xml", caption: null, fileName: "nota.xml" },
      },
      sender,
      defaultUnitId: MATRIZ,
      tenantCount: 1,
      citedUnitId: null,
      activeMemberships: [sender],
      async reply(text) {
        sent.push(text);
        return null;
      },
      async ack() {},
    };
    await w.entryHandlers.extract(context);
    expect(sent).toEqual([SEND_XML_FORBIDDEN_TEXT]);
    expect(w.downloads).toEqual([]);
  });

  it("desfazer depois do XML manda todos os lançamentos da nota para a lixeira", async () => {
    await setTenantCnpj(RESTAURANT_CNPJ);
    const w = world({
      files: { "dev.media.z1": xmlFile("nfe-frete-desconto") },
      categorizations: [["Mercearia", "Limpeza", "Carnes"]],
    });
    await w.sayDocument(OWNER, "dev.media.z1");
    expect(await entryRows()).toHaveLength(3);
    await w.say(OWNER, "desfazer");
    const rows = await entryRows();
    expect(rows.every((row) => row.deleted_at !== null)).toBe(true);
    expect((await lastReply())?.text).toContain("↩️ Desfeito:");
  });

  it("correção por resposta à confirmação funciona", async () => {
    await setTenantCnpj(RESTAURANT_CNPJ);
    const w = world({
      files: { "dev.media.r1": xmlFile("nfe-simples") },
      categorizations: [["Mercearia"]],
      corrections: [
        {
          intent: "correct",
          targets: [],
          changes: {
            description: null,
            occurred_on: null,
            quantity: null,
            quantity_unit: null,
            total_cents: 12000,
            category_hint: null,
            payment_method_hint: null,
            sales_channel_hint: null,
          },
          question: null,
        },
      ],
    });
    await w.sayDocument(OWNER, "dev.media.r1");
    const confirmation = await lastReply();
    await w.say(OWNER, "foi 120", confirmation?.wa_message_id);
    expect(Number((await entryRows())[0]?.amount_cents)).toBe(12000);
    expect((await lastReply())?.text).toContain("✏️ Corrigido:");
  });

  it("IA falha: tudo em Outras despesas com o sinal de categoria a revisar", async () => {
    await setTenantCnpj(RESTAURANT_CNPJ);
    const w = world({
      files: { "dev.media.f1": xmlFile("nfe-frete-desconto") },
      categorizations: [{ error: "categorization_failed" }],
    });
    await w.sayDocument(OWNER, "dev.media.f1");
    const rows = await entryRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ category_name: "Outras despesas", amount_cents: "34550" });
    expect(rows[0]?.flags).toContain("category_to_review");
  });

  it("categoria sensível nunca vai ao categorizador e nome fora da lista é ignorado", async () => {
    await setTenantCnpj(RESTAURANT_CNPJ);
    const w = world({
      files: { "dev.media.v1": xmlFile("nfe-simples") },
      // A IA devolve uma categoria sensível que não estava na lista: tratada como sem categoria.
      categorizations: [["Salários"]],
    });
    await w.sayDocument(OWNER, "dev.media.v1");
    const call = w.categorizer.calls[0];
    expect(call?.kind).toBe("expense");
    expect(call?.categories).not.toContain("Salários");
    expect(call?.categories).not.toContain("Pró-labore");
    expect(call?.categories).not.toContain("Vendas");
    expect(call?.categories).toContain("Mercearia");
    const [row] = await entryRows();
    expect(row?.category_name).toBe("Outras despesas");
    expect(row?.flags).toContain("category_to_review");
  });

  it("mais de 990 itens: recusado antes da IA, nada gravado", async () => {
    const text = new TextDecoder().decode(fixtureBytes("nfe-simples"));
    const detXml = text.match(/<det nItem="1">.*?<\/det>/)?.[0] ?? "";
    const huge = text.replace(detXml, detXml.repeat(991));
    const w = world({
      files: { "dev.media.h1": { bytes: new TextEncoder().encode(huge), contentType: "text/xml" } },
    });
    await w.sayDocument(OWNER, "dev.media.h1");
    expect((await lastReply())?.text).toBe(NFE_TOO_MANY_ITEMS_TEXT);
    expect(w.categorizer.calls).toHaveLength(0);
    expect(await entryRows()).toHaveLength(0);
    expect(await fiscalRows()).toHaveLength(0);
  });

  it("descrição longa e nome de emitente longo são truncados antes da IA e do banco", async () => {
    await setTenantCnpj(RESTAURANT_CNPJ);
    const text = new TextDecoder()
      .decode(fixtureBytes("nfe-simples"))
      .replace("ARROZ TIPO 1 5KG", "ARROZ".repeat(100))
      .replace("FORNECEDOR EXEMPLO &amp; FILHOS LTDA", "FORNECEDOR".repeat(20));
    const w = world({
      files: { "dev.media.t1": { bytes: new TextEncoder().encode(text), contentType: "text/xml" } },
      categorizations: [["Mercearia"]],
    });
    await w.sayDocument(OWNER, "dev.media.t1");
    expect(w.categorizer.calls[0]?.items[0]?.description).toHaveLength(120);
    const [fiscal] = await fiscalRows();
    const stored = (fiscal?.items ?? []) as { description: string }[];
    expect(stored[0]?.description).toHaveLength(120);
    const suppliers = await db.admin.query<{ name: string }>(
      "select name from suppliers where tenant_id = $1",
      [DEMO],
    );
    expect(suppliers.rows[0]?.name).toHaveLength(60);
  });

  it("o download do documento pede o teto de 10 MB e corte do downloader vira a recusa de tamanho", async () => {
    const big = { bytes: new Uint8Array(DOCUMENT_MAX_BYTES + 1), contentType: "text/xml" };
    const w = world({ files: { "dev.media.g1": big } });
    await w.sayDocument(OWNER, "dev.media.g1");
    expect(w.maxBytesAsked).toEqual([DOCUMENT_MAX_BYTES]);
    expect((await lastReply())?.text).toBe(DOCUMENT_TOO_BIG_TEXT);
    expect(w.mediaStore.files.size).toBe(0);
  });

  it("nota repetida: nome de quem lançou só para dono e gerente; lançador não vê o nome", async () => {
    await setTenantCnpj(RESTAURANT_CNPJ);
    const files = { "dev.media.q1": xmlFile("nfe-simples") };
    const w = world({ files, categorizations: [["Mercearia"]] });
    await w.sayDocument(OWNER, "dev.media.q1");

    await w.sayDocument(STAFF, "dev.media.q1");
    const staffText = (await lastReply())?.text ?? "";
    expect(staffText).toMatch(/^Essa nota já foi registrada em \d\d\/\d\d\.$/);
    expect(staffText).not.toContain("Dono Demo");

    await w.sayDocument(MANAGER, "dev.media.q1");
    expect((await lastReply())?.text).toMatch(/ por Dono Demo\.$/);
    await w.sayDocument(OWNER, "dev.media.q1");
    expect((await lastReply())?.text).toMatch(/ por Dono Demo\.$/);
  });

  it("corrida do CNPJ do fornecedor: erro nomeado, sem a mensagem do banco (que traz o CNPJ)", async () => {
    await setTenantCnpj(RESTAURANT_CNPJ);
    const pgError = Object.assign(
      new Error("duplicate key: Key (tenant_id, document)=(x, 12345678000190) already exists."),
      { code: "23505", constraint: "suppliers_tenant_document_unique" },
    );
    const w = world({
      files: { "dev.media.w1": xmlFile("nfe-simples") },
      categorizations: [["Mercearia"]],
      registerError: pgError,
    });
    const failure = await w.sayDocument(OWNER, "dev.media.w1").catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SupplierDocumentConflictError);
    const error = failure as SupplierDocumentConflictError;
    expect(error.name).toBe("SupplierDocumentConflictError");
    expect(error.code).toBe("23505");
    expect(error.constraint).toBe("suppliers_tenant_document_unique");
    expect(JSON.stringify([error.message, error.stack, error.cause])).not.toContain(
      "12345678000190",
    );
    expect(error.cause).toBeUndefined();
    // O uso de IA da tentativa continua registrado.
    expect((await db.admin.query("select 1 from ai_usage")).rowCount).toBe(1);
  });

  it("erro qualquer ao gravar: o uso de IA é registrado e o erro sobe", async () => {
    await setTenantCnpj(RESTAURANT_CNPJ);
    const w = world({
      files: { "dev.media.w2": xmlFile("nfe-simples") },
      categorizations: [["Mercearia"]],
      registerError: new Error("queda do banco"),
    });
    await expect(w.sayDocument(OWNER, "dev.media.w2")).rejects.toThrow("queda do banco");
    expect((await db.admin.query("select 1 from ai_usage")).rowCount).toBe(1);
    expect(await entryRows()).toHaveLength(0);
  });
});
