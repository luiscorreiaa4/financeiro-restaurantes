import { createHash } from "node:crypto";
import {
  type AiUsageRecord,
  type AudioConverter,
  accessibleUnitIds,
  buildDrafts,
  type CatalogSnapshot,
  type ClaimedInboundMessage,
  type Clock,
  type CorrectionExtractor,
  can,
  cbrAudioSeconds,
  classifyDocument,
  createEntry,
  DOCUMENT_MAX_BYTES,
  type Entry,
  type EntryChange,
  type EntryExtractor,
  type EntryStore,
  editEntry,
  formatBRL,
  groupReceiptEntries,
  type ImportRecord,
  type ImportRepo,
  type InboundMediaRepo,
  type ItemCategorizer,
  interpretExtraction,
  type JobQueue,
  MEDIA_TOO_LARGE,
  type MediaDownloader,
  type MediaStore,
  MIXED_MESSAGE_HINT,
  normalizeName,
  type PendingEntry,
  type PendingQuestionRecord,
  parseNfceQr,
  pickUnit,
  planCorrection,
  type QrCodeReader,
  RECENT_WINDOW_MS,
  type ReplyTarget,
  senderToActor,
  softDeleteEntry,
  type TenantExtractionContext,
  type Transcriber,
  type UsageLimits,
} from "@app/core";
import { IMPORTS_INBOUND_MESSAGE_UNIQUE, isUniqueViolation } from "@app/db";
import type { JobLogger } from "../../infra/logger";
import { registerNfeXml } from "../fiscal/register-nfe-xml";
import { enqueueAnalyzeImport } from "../imports/queues";
import { whatsappSpreadsheet } from "../imports/whatsapp-file";
import {
  CHOICE_CANCELLED_TEXT,
  OUT_OF_SCOPE_TEXT,
  UNSUPPORTED_TYPE_TEXT,
} from "../inbound/messages";
import type { RouteContext, RouteHandlers } from "../inbound/route-inbound";
import { isQueryDraft, type QueryHandlers } from "../queries/query-handlers";
import {
  ALREADY_UNDONE_TEXT,
  AUDIO_TOO_LONG_TEXT,
  AUDIO_UNINTELLIGIBLE_TEXT,
  askWhichText,
  CANNOT_CHANGE_OTHERS_TEXT,
  CORRECTION_FUTURE_DATE_TEXT,
  CORRECTION_NO_CHANGE_TEXT,
  CORRECTION_STALE_TEXT,
  CORRECTION_UNCLEAR_HINT,
  confirmationText,
  correctionText,
  DOCUMENT_TOO_BIG_TEXT,
  discardedText,
  duplicateReceiptText,
  EXTRACTION_FAILED_TEXT,
  IMAGE_TOO_BIG_TEXT,
  IMPORT_COMING_SOON_TEXT,
  IMPORT_NOT_ALLOWED_TEXT,
  importReceivedText,
  NFE_ALPHANUMERIC_KEY_TEXT,
  NFE_NOT_AUTHORIZED_TEXT,
  NFE_OUTGOING_TEXT,
  NFE_RECIPIENT_MISMATCH_TEXT,
  NFE_TOO_MANY_ITEMS_TEXT,
  NFE_UNIT_NOT_ACCESSIBLE_TEXT,
  NFE_UNREADABLE_TEXT,
  NFE_UNSAFE_XML_TEXT,
  NFE_UNSUPPORTED_PURPOSE_TEXT,
  NOT_NFE_TEXT,
  NOTHING_TO_UNDO_24H_TEXT,
  nfeConfirmationText,
  OPEN_QUESTION_HINT,
  PDF_SEND_XML_TEXT,
  PENDING_DISCARDED_TEXT,
  placeLabel,
  questionText,
  RECEIPT_UNREADABLE_TEXT,
  SEND_XML_FORBIDDEN_TEXT,
  SENSITIVE_CATEGORY_TEXT,
  UNIT_INACTIVE_TEXT,
  UNIT_MISSING_TEXT,
  undoText,
  unresolvedText,
} from "./messages";

/** A pergunta de volta vale por 24 horas; depois nada é gravado (RF15.R3). */
export const PENDING_QUESTION_TTL_MS = 24 * 60 * 60 * 1000;
/** Evita um prompt gigante em restaurante com milhares de fornecedores. */
const MAX_CONTEXT_SUPPLIERS = 200;

export interface EntryHandlerDeps {
  readonly store: EntryStore;
  readonly extractor: EntryExtractor;
  readonly correctionExtractor: CorrectionExtractor;
  /** Categoria dos itens do XML de NF-e (E14a); nulo = tudo em "Outras despesas". */
  readonly itemCategorizer?: ItemCategorizer | null;
  readonly clock: Clock;
  readonly media: {
    readonly downloader: MediaDownloader;
    readonly store: MediaStore;
    readonly inbound: InboundMediaRepo;
    readonly audioConverter: AudioConverter;
    readonly transcriber: Transcriber;
    readonly qrReader: QrCodeReader;
    readonly limits: UsageLimits;
  };
  /** Planilha pelo WhatsApp (E14b): cria o lote, enfileira a análise e manda o link do painel. */
  readonly imports: {
    readonly repo: Pick<ImportRepo, "create" | "findByInboundMessage">;
    readonly queue: JobQueue;
    /** Endereço do painel, sem barra no fim. */
    readonly appUrl: string;
  };
  /** Consultas pelo WhatsApp (E12a): a pergunta livre que a extração reconhece segue para cá. */
  readonly queries: QueryHandlers;
  /** UUID v7. */
  readonly newId: () => string;
  readonly logger: JobLogger;
}

type EntryHandlers = Pick<
  RouteHandlers,
  "undo" | "cancel" | "correction" | "pendingAnswer" | "extract"
>;

function extractionContext(catalog: CatalogSnapshot): TenantExtractionContext {
  return {
    categories: catalog.categories.map((category) => category.name),
    suppliers: catalog.suppliers.slice(0, MAX_CONTEXT_SUPPLIERS).map((supplier) => supplier.name),
    units: catalog.units.map((unit) => unit.name),
    paymentMethods: catalog.paymentMethods.map((method) => method.name),
  };
}

/** Falha ao obter ou converter a mídia: sobe para o job ser retentado e avisar na falha final. */
export class MediaFailedError extends Error {
  constructor(readonly detail: string) {
    super(`falha de mídia: ${detail}`);
    this.name = "MediaFailedError";
  }
}

interface PendingDraft {
  readonly entries?: readonly unknown[];
  readonly originalText?: string;
}

/**
 * Casos de uso do lançamento por mensagem (E7). Tudo que a IA devolve passa pelo `core`
 * (`interpretExtraction`, `buildDrafts`, `planCorrection`): o sistema valida, calcula e grava.
 * Reprocessar a mesma mensagem não duplica lançamento nem resposta (RF16.Obs1).
 */
/** Categoria sensível; id que o cadastro não traz conta como sensível (falha fechado). */
function isSensitiveCategory(catalog: CatalogSnapshot, categoryId: string | null): boolean {
  if (categoryId === null) return false;
  const category = catalog.categories.find((item) => item.id === categoryId);
  return category === undefined || category.isSensitive !== false;
}

/** Nome de quem lançou a nota só para dono e gerente; o lançador não o vê. */
function duplicateAuthor(context: RouteContext, userName: string | null): string | null {
  const { role } = context.sender;
  return role === "owner" || role === "manager" ? userName : null;
}

/** Resposta para cada motivo de recusa do XML (E14a); nada da nota entra no texto. */
function nfeRefusalText(code: string): string {
  switch (code) {
    case "outgoing":
      return NFE_OUTGOING_TEXT;
    case "not_authorized":
      return NFE_NOT_AUTHORIZED_TEXT;
    case "recipient_mismatch":
      return NFE_RECIPIENT_MISMATCH_TEXT;
    case "unsupported_purpose":
      return NFE_UNSUPPORTED_PURPOSE_TEXT;
    case "unit_not_accessible":
      return NFE_UNIT_NOT_ACCESSIBLE_TEXT;
    case "unit_inactive":
      return UNIT_INACTIVE_TEXT;
    case "category_not_allowed":
      return SENSITIVE_CATEGORY_TEXT;
    case "xml_doctype":
      return NFE_UNSAFE_XML_TEXT;
    case "alphanumeric_key":
      return NFE_ALPHANUMERIC_KEY_TEXT;
    case "too_many_items":
      return NFE_TOO_MANY_ITEMS_TEXT;
    case "invalid_amount":
    case "no_items":
      return NFE_UNREADABLE_TEXT;
    default:
      return NOT_NFE_TEXT;
  }
}

export function createEntryHandlers(deps: EntryHandlerDeps): EntryHandlers {
  const { store, clock, logger } = deps;

  const place = (context: RouteContext, catalog: CatalogSnapshot, unitId: string | null) =>
    placeLabel({
      unitName: catalog.units.find((unit) => unit.id === unitId)?.name ?? null,
      tenantName: context.sender.tenantName,
      tenantCount: context.tenantCount,
    });

  /** Reenvia o que faltou depois de uma queda: sem nova chamada de IA e sem duplicar. */
  async function resend(
    context: RouteContext,
    entries: readonly Entry[],
    heard?: string,
    nfe = false,
  ): Promise<void> {
    const { tenantId, userId } = context.sender;
    const messageId = context.message.id;
    if (entries.length > 0 && !(await store.hasOutbound(tenantId, messageId, "confirmation"))) {
      const catalog = await store.loadCatalog(tenantId);
      const issuer = nfe
        ? catalog.suppliers.find((supplier) => supplier.id === entries[0]?.supplierId)?.name
        : undefined;
      const text = confirmationText({
        entries,
        catalog,
        place: place(context, catalog, entries[0]?.unitId ?? null),
        ...(heard ? { heard } : {}),
        ...(issuer ? { header: `🧾 NF-e de ${issuer}` } : {}),
      });
      const waId = await context.reply(text, "confirmation");
      if (waId) await store.setConfirmation(tenantId, messageId, waId);
    }
    const open = await store.findOpenPendingQuestion({ tenantId, userId, now: clock.now() });
    if (
      open?.inboundMessageId === messageId &&
      !(await store.hasOutbound(tenantId, messageId, "question"))
    ) {
      await context.reply(`${open.question}`, "question");
    }
  }

  /**
   * Interpreta um texto (a mensagem, ou a mensagem combinada com a resposta a uma pergunta),
   * grava os lançamentos completos e pergunta só sobre o incompleto (RF15.Obs1).
   */
  async function handleText(
    context: RouteContext,
    input: {
      text?: string;
      image?: { bytes: Uint8Array; contentType: string };
      /** Foto de nota: itens agrupados por categoria e chave de acesso guardada (RF14). */
      receipt?: { accessKey: string | null };
      /** Trecho entendido do áudio, mostrado na confirmação (RF13.Obs2). */
      heard?: string;
      pending?: PendingQuestionRecord;
      /** Texto que a pessoa mandou, quando `text` é o prompt combinado da resposta a uma pergunta. */
      ownText?: string;
    },
  ): Promise<void> {
    const { tenantId, userId } = context.sender;
    const messageId = context.message.id;
    const now = clock.now();

    const existing = await store.findEntriesByInbound(tenantId, messageId);
    const alreadyAsked =
      (await store.findOpenPendingQuestion({ tenantId, userId, now }))?.inboundMessageId ===
      messageId;
    if (existing.length > 0 || alreadyAsked) return resend(context, existing, input.heard);
    // Consulta já respondida: reprocessar não repete a extração nem a resposta (E12a).
    if (await store.hasOutbound(tenantId, messageId, "report")) return;

    const catalog = await store.loadCatalog(tenantId);
    const today = clock.today();
    const usage: AiUsageRecord[] = [];
    const extracted = await deps.extractor.extract({
      ...(input.text === undefined ? {} : { text: input.text }),
      ...(input.image ? { image: input.image } : {}),
      context: extractionContext(catalog),
      today,
      onUsage: (record) => usage.push(record),
    });
    const recordUsage = () =>
      usage.length > 0
        ? store.recordAiUsage({ tenantId, inboundMessageId: messageId, usage })
        : Promise.resolve();

    if (!extracted.ok) {
      await recordUsage();
      logger.warn({ inboundMessageId: messageId, code: extracted.error.code }, "extração falhou");
      await context.reply(EXTRACTION_FAILED_TEXT, "notice");
      return;
    }

    const interpretation = interpretExtraction(extracted.value.result, today);

    // Consulta (E12a): a interpretação, a cota e a resposta são do tratador de consultas, que
    // grava também o uso de IA da extração. Pergunta nunca vem de imagem.
    // O interpretador recebe o texto da pessoa, nunca o prompt combinado da resposta à pergunta.
    if (interpretation.kind === "query" && input.text !== undefined) {
      return deps.queries.freeForm(context, {
        text: input.ownText ?? input.text,
        usage,
        ...(input.pending ? { pending: input.pending } : {}),
      });
    }
    if (interpretation.kind === "out_of_scope" || interpretation.kind === "query") {
      await recordUsage();
      await context.reply(OUT_OF_SCOPE_TEXT, "notice");
      return;
    }

    const expiresAt = new Date(now.getTime() + PENDING_QUESTION_TTL_MS);
    const closeOld = (status: "answered" | "cancelled") =>
      input.pending ? { closePendingQuestion: { id: input.pending.id, status } } : {};

    if (interpretation.kind === "unclear") {
      const question = `${interpretation.question}\n\n${OPEN_QUESTION_HINT}`;
      await store.register({
        tenantId,
        userId,
        inboundMessageId: messageId,
        entries: [],
        newSuppliers: [],
        usage,
        ...closeOld("answered"),
        openPendingQuestion: {
          id: deps.newId(),
          draft: { originalText: input.text ?? "" } satisfies PendingDraft,
          question,
          expiresAt,
        },
      });
      await context.reply(question, "question");
      return;
    }

    // Unidade citada no texto > dica da IA > padrão > primeira de acesso; nunca uma de fora (DE-25).
    const unitId = pickUnit({
      catalog,
      citedUnitId: context.citedUnitId,
      hint: extracted.value.result.unit_hint,
      defaultUnitId: context.defaultUnitId,
      accessibleIds: accessibleUnitIds(context.sender),
    });
    if (unitId === null) {
      await recordUsage();
      await context.reply(UNIT_MISSING_TEXT, "notice");
      return;
    }
    // Unidade inativa não recebe lançamento (RF04.R5, CA03).
    const chosenUnit = catalog.units.find((unit) => unit.id === unitId);
    if (chosenUnit && chosenUnit.status !== "active") {
      await recordUsage();
      await context.reply(UNIT_INACTIVE_TEXT, "notice");
      return;
    }

    // Foto de nota: valor ilegível nunca é inventado (RF14.Obs1, CA05): nada é gravado.
    if (input.receipt && interpretation.pending.length > 0) {
      await recordUsage();
      await context.reply(RECEIPT_UNREADABLE_TEXT, "notice");
      return;
    }
    const ready = input.receipt
      ? groupReceiptEntries(interpretation.ready, catalog)
      : interpretation.ready;

    const recent = await store.findRecentEntries(
      tenantId,
      new Date(now.getTime() - RECENT_WINDOW_MS),
    );
    const plan = buildDrafts(ready, {
      catalog,
      unitId,
      inboundMessageId: messageId,
      recent,
      newId: deps.newId,
    });
    // Categoria sensível sem permissão: nada da mensagem é gravado (RF06.R4, CA06).
    if (
      plan.drafts.some(({ draft }) => !mayUseCategory(context, catalog, unitId, draft.categoryId))
    ) {
      await recordUsage();
      await context.reply(SENSITIVE_CATEGORY_TEXT, "notice");
      return;
    }
    const changes = plan.drafts.map(({ position, draft }) => {
      const created = createEntry(draft, {
        id: deps.newId(),
        tenantId,
        actorId: userId,
        channel: "whatsapp",
        at: now,
      });
      // Erro aqui é falha de programação ou de dado: sobe para o job retentar e cair na DLQ.
      if (!created.ok) throw new Error(`lançamento recusado pelo domínio: ${created.error.code}`);
      return { position, change: created.value };
    });

    // Resposta que não tem relação com a pergunta é um lançamento novo: a pergunta antiga sai.
    const droppedDescriptions = input.pending
      ? discardedDescriptions(input.pending, interpretation.ready, interpretation.pending)
      : [];
    const pendingStatus = droppedDescriptions.length > 0 ? "cancelled" : "answered";

    // Pergunta junto do lançamento: só o lançamento é tratado (E12a, RF20).
    const mixed = interpretation.kind === "register" && interpretation.alsoAskedQuery;
    const hasPending = interpretation.pending.length > 0;
    const asked = hasPending
      ? questionText(interpretation.pending, interpretation.modelQuestion)
      : null;
    // Sem confirmação, a dica da mensagem mista vai no fim da pergunta.
    const question =
      asked !== null && mixed && changes.length === 0 ? `${asked}\n\n${MIXED_MESSAGE_HINT}` : asked;

    await store.register({
      tenantId,
      userId,
      inboundMessageId: messageId,
      entries: changes,
      newSuppliers: plan.newSuppliers,
      usage,
      ...(input.receipt?.accessKey
        ? {
            fiscalDocument: {
              id: deps.newId(),
              accessKey: input.receipt.accessKey,
              // A consulta à SEFAZ ainda não existe: a nota é lida pela IA e fica marcada para
              // nova conferência (RF14.R5).
              source: "ai_reading" as const,
              needsRecheck: true,
            },
          }
        : {}),
      ...closeOld(pendingStatus),
      ...(hasPending && question
        ? {
            openPendingQuestion: {
              id: deps.newId(),
              draft: {
                entries: interpretation.pending.map((entry) => entry.extracted),
                originalText: input.text ?? "",
              } satisfies PendingDraft,
              question,
              expiresAt,
            },
          }
        : {}),
    });

    if (droppedDescriptions.length > 0) {
      await context.reply(discardedText(droppedDescriptions), "notice");
    }
    if (changes.length > 0) {
      const entries = changes.map(({ change }) => change.entry);
      const text = confirmationText({
        entries,
        catalog,
        place: place(context, catalog, unitId),
        ...(input.heard ? { heard: input.heard } : {}),
      });
      const waId = await context.reply(
        mixed
          ? `${text}

${MIXED_MESSAGE_HINT}`
          : text,
        "confirmation",
      );
      if (waId) await store.setConfirmation(tenantId, messageId, waId);
    }
    if (question) await context.reply(question, "question");
  }

  function discardedDescriptions(
    pending: PendingQuestionRecord,
    ready: readonly { description: string }[],
    stillPending: readonly PendingEntry[],
  ): string[] {
    const draft = pending.draft as PendingDraft;
    const old = (draft.entries ?? []) as { description?: string }[];
    if (old.length === 0) return [];
    const now = [
      ...ready.map((e) => e.description),
      ...stillPending.map((e) => e.extracted.description),
    ].map(normalizeName);
    const related = (description: string) =>
      now.some(
        (other) =>
          other.includes(normalizeName(description)) || normalizeName(description).includes(other),
      );
    const unrelated = old
      .map((entry) => entry.description ?? "")
      .filter((d) => d !== "" && !related(d));
    return unrelated.length === old.length ? unrelated : [];
  }

  async function activeEntries(context: RouteContext, inboundMessageId: string) {
    const all = await store.findEntriesByInbound(context.sender.tenantId, inboundMessageId);
    return all.filter((entry) => entry.deletedAt === null);
  }

  /** Staff mexe só nos próprios lançamentos; gerente e dono, nos da unidade (RF17.Obs1). */
  function mayChange(
    context: RouteContext,
    entry: Entry,
    action: "entry:edit" | "entry:delete",
    catalog: CatalogSnapshot,
  ): boolean {
    const { sender } = context;
    return can(senderToActor(sender), action, {
      unitId: entry.unitId,
      isOwnEntry: entry.createdBy === sender.userId,
      categoryIsSensitive: isSensitiveCategory(catalog, entry.categoryId),
    });
  }

  /** RF06.R4: o remetente pode lançar nesta categoria? */
  function mayUseCategory(
    context: RouteContext,
    catalog: CatalogSnapshot,
    unitId: string,
    categoryId: string | null,
  ): boolean {
    return can(senderToActor(context.sender), "entry:create", {
      unitId,
      categoryIsSensitive: isSensitiveCategory(catalog, categoryId),
    });
  }

  /** Áudio (RF13): baixa, guarda, converte, confere a duração, transcreve e segue como texto. */
  async function handleAudio(context: RouteContext): Promise<void> {
    const { tenantId } = context.sender;
    const messageId = context.message.id;
    const { media } = deps;

    // Retry depois de transcrever: reaproveita o texto, sem baixar nem pagar de novo.
    const already = await store.loadInboundText(tenantId, messageId);
    if (already !== null && already !== "") {
      return handleText(context, { text: already, heard: already });
    }

    const mediaRef = context.message.media;
    if (mediaRef === null) {
      await context.reply(UNSUPPORTED_TYPE_TEXT, "notice");
      return;
    }
    const downloaded = await media.downloader.download(mediaRef.id);
    if (!downloaded.ok) throw new MediaFailedError(downloaded.error.detail);
    const stored = await media.store.put({
      tenantId,
      bytes: downloaded.value.bytes,
      contentType: downloaded.value.contentType,
    });
    await media.inbound.attachMedia(messageId, stored.key);

    const converted = await media.audioConverter.toMp3(downloaded.value);
    if (!converted.ok) throw new MediaFailedError(converted.error.detail);
    const seconds = cbrAudioSeconds(converted.value.bytes.length, converted.value.bitsPerSecond);
    if (seconds > media.limits.maxAudioSeconds) {
      await context.reply(AUDIO_TOO_LONG_TEXT, "notice");
      return;
    }

    const transcription = await media.transcriber.transcribe({
      audio: converted.value.bytes,
      contentType: converted.value.contentType,
      audioSeconds: seconds,
    });
    if (!transcription.ok) {
      if (transcription.error.code === "MediaUnavailable") {
        throw new MediaFailedError(transcription.error.detail);
      }
      await context.reply(AUDIO_UNINTELLIGIBLE_TEXT, "notice");
      return;
    }
    await store.recordAiUsage({
      tenantId,
      inboundMessageId: messageId,
      usage: [transcription.value.usage],
    });
    if (transcription.value.text === "") {
      await context.reply(AUDIO_UNINTELLIGIBLE_TEXT, "notice");
      return;
    }
    await media.inbound.saveTranscription(messageId, transcription.value.text);
    return handleText(context, {
      text: transcription.value.text,
      heard: transcription.value.text,
    });
  }

  /** Foto de nota (RF14): QR primeiro para a chave e a duplicidade; a IA lê a imagem. */
  async function handleImage(context: RouteContext): Promise<void> {
    const { tenantId } = context.sender;
    const messageId = context.message.id;
    const { media } = deps;

    const mediaRef = context.message.media;
    if (mediaRef === null) {
      await context.reply(UNSUPPORTED_TYPE_TEXT, "notice");
      return;
    }
    // Retry depois de gravar: não baixa de novo; o handleText reenvia o que faltou.
    if ((await store.findEntriesByInbound(tenantId, messageId)).length > 0) {
      return handleText(context, { receipt: { accessKey: null } });
    }
    const downloaded = await media.downloader.download(mediaRef.id);
    if (!downloaded.ok) throw new MediaFailedError(downloaded.error.detail);
    if (downloaded.value.bytes.length > media.limits.maxImageBytes) {
      await context.reply(IMAGE_TOO_BIG_TEXT, "notice");
      return;
    }
    const stored = await media.store.put({
      tenantId,
      bytes: downloaded.value.bytes,
      contentType: downloaded.value.contentType,
    });
    await media.inbound.attachMedia(messageId, stored.key);

    const qr = media.qrReader.read(downloaded.value);
    const accessKey = qr === null ? null : parseNfceQr(qr);
    if (accessKey !== null) {
      const duplicate = await store.findFiscalDocument(tenantId, accessKey);
      if (duplicate) {
        await context.reply(
          duplicateReceiptText(
            duplicate.registeredAt,
            duplicateAuthor(context, duplicate.userName),
          ),
          "notice",
        );
        return;
      }
    }
    const caption = mediaRef.caption?.trim();
    return handleText(context, {
      ...(caption ? { text: caption } : {}),
      image: downloaded.value,
      receipt: { accessKey },
    });
  }

  /** Unidade atual de quem enviou o documento; responde e devolve nulo se não puder receber. */
  async function documentUnit(
    context: RouteContext,
    catalog: CatalogSnapshot,
  ): Promise<string | null> {
    const unitId = pickUnit({
      catalog,
      citedUnitId: context.citedUnitId,
      hint: null,
      defaultUnitId: context.defaultUnitId,
      accessibleIds: accessibleUnitIds(context.sender),
    });
    if (unitId === null) {
      await context.reply(UNIT_MISSING_TEXT, "notice");
      return null;
    }
    const chosenUnit = catalog.units.find((unit) => unit.id === unitId);
    if (chosenUnit && chosenUnit.status !== "active") {
      await context.reply(UNIT_INACTIVE_TEXT, "notice");
      return null;
    }
    return unitId;
  }

  /** Baixa o documento até 10 MB; maior que isso responde a recusa e devolve nulo. */
  async function downloadDocument(context: RouteContext, mediaId: string) {
    // O teto vai ao downloader: arquivo maior é cortado na leitura, nunca carregado inteiro.
    const downloaded = await deps.media.downloader.download(mediaId, {
      maxBytes: DOCUMENT_MAX_BYTES,
    });
    if (!downloaded.ok && downloaded.error.detail !== MEDIA_TOO_LARGE) {
      throw new MediaFailedError(downloaded.error.detail);
    }
    if (!downloaded.ok || downloaded.value.bytes.length > DOCUMENT_MAX_BYTES) {
      await context.reply(DOCUMENT_TOO_BIG_TEXT, "notice");
      return null;
    }
    return downloaded.value;
  }

  /**
   * Planilha (E14b, RF35, DD-48): só dono e gerente, e sem permissão nada é baixado. Nada é lançado
   * aqui: o lote nasce em análise e a confirmação é no painel (RF35.R3). A mensagem é a chave de
   * idempotência. Nome e conteúdo do arquivo nunca vão para o log.
   */
  async function handleSpreadsheet(
    context: RouteContext,
    mediaRef: NonNullable<ClaimedInboundMessage["media"]>,
  ): Promise<void> {
    const { sender } = context;
    const { tenantId } = sender;
    const messageId = context.message.id;
    const { repo, queue, appUrl } = deps.imports;
    if (!can(senderToActor(sender), "import:data")) {
      await context.reply(IMPORT_NOT_ALLOWED_TEXT, "notice");
      return;
    }

    const answer = async (record: ImportRecord) => {
      // Ainda em análise: o job pode não ter ido para a fila (queda ou fila fora). A chave do job
      // é lote e versão, então reenfileirar não duplica. A falha sobe para o job ser retentado.
      if (record.status === "analyzing") {
        await enqueueAnalyzeImport(queue, { tenantId, importId: record.id }, record.version);
      }
      if (await store.hasOutbound(tenantId, messageId, "notice")) return;
      // A unidade é a do lote, não a atual: numa retentativa a pessoa pode já ter trocado.
      const where = place(context, await store.loadCatalog(tenantId), record.unitId);
      const url = `${appUrl}/importacoes/${record.id}`;
      await context.reply(importReceivedText(where, url), "notice");
    };

    const byMessage = () => repo.findByInboundMessage(tenantId, messageId);
    const existing = await byMessage();
    if (existing) return answer(existing);

    const unitId = await documentUnit(context, await store.loadCatalog(tenantId));
    if (unitId === null) return;
    const file = await downloadDocument(context, mediaRef.id);
    if (file === null) return;
    const { fileName, contentType } = whatsappSpreadsheet(mediaRef);
    const stored = await deps.media.store.put({ tenantId, bytes: file.bytes, contentType });
    await deps.media.inbound.attachMedia(messageId, stored.key);

    let record: ImportRecord;
    try {
      record = await repo.create({
        id: deps.newId(),
        tenantId,
        unitId,
        kind: "spreadsheet_entries",
        source: "whatsapp",
        inboundMessageId: messageId,
        fileKey: stored.key,
        fileName,
        fileSha256: createHash("sha256").update(file.bytes).digest("hex"),
        fileSize: file.bytes.length,
        createdBy: sender.userId,
      });
    } catch (error) {
      if (!isUniqueViolation(error, IMPORTS_INBOUND_MESSAGE_UNIQUE)) throw error;
      // Corrida de dois jobs da mesma mensagem: vale o lote de quem gravou primeiro.
      const winner = await byMessage();
      if (!winner) throw error;
      return answer(winner);
    }
    return answer(record);
  }

  /**
   * Documento (E14a e E14b, DD-48): XML de NF-e vira lançamentos na hora; planilha vira importação;
   * PDF pede o XML; extrato chega na E14c; qualquer outro anexo é recusado sem ser baixado
   * (RF31.CA04).
   */
  async function handleDocument(context: RouteContext): Promise<void> {
    const { sender } = context;
    const { tenantId } = sender;
    const messageId = context.message.id;
    const { media } = deps;

    const mediaRef = context.message.media;
    if (mediaRef === null) {
      await context.reply(UNSUPPORTED_TYPE_TEXT, "notice");
      return;
    }
    const kind = classifyDocument({ fileName: mediaRef.fileName, mimeType: mediaRef.mimeType });
    if (kind === "spreadsheet") return handleSpreadsheet(context, mediaRef);
    const actor = senderToActor(sender);
    if (!can(actor, "fiscal:send_xml")) {
      await context.reply(SEND_XML_FORBIDDEN_TEXT, "notice");
      return;
    }
    if (kind !== "nfe_xml") {
      const text =
        kind === "pdf"
          ? PDF_SEND_XML_TEXT
          : kind === "other"
            ? UNSUPPORTED_TYPE_TEXT
            : IMPORT_COMING_SOON_TEXT;
      await context.reply(text, "notice");
      return;
    }
    // Retry depois de gravar: só reenvia o que faltou, sem baixar nem categorizar de novo.
    const existing = await store.findEntriesByInbound(tenantId, messageId);
    if (existing.length > 0) return resend(context, existing, undefined, true);

    const catalog = await store.loadCatalog(tenantId);
    const unitId = await documentUnit(context, catalog);
    if (unitId === null) return;

    const file = await downloadDocument(context, mediaRef.id);
    if (file === null) return;
    const stored = await media.store.put({
      tenantId,
      bytes: file.bytes,
      contentType: file.contentType,
    });
    await media.inbound.attachMedia(messageId, stored.key);

    const result = await registerNfeXml(
      { store, itemCategorizer: deps.itemCategorizer ?? null, clock, newId: deps.newId },
      {
        tenantId,
        actor: { userId: sender.userId, actor, unitIds: accessibleUnitIds(sender) },
        senderUnitId: unitId,
        bytes: file.bytes,
        fileKey: stored.key,
        origin: { kind: "inbound", inboundMessageId: messageId },
        channel: "whatsapp",
      },
    );
    if (!result.ok) {
      const { code } = result.error;
      if (code === "nfe_duplicate" && result.error.registeredAt) {
        await context.reply(
          duplicateReceiptText(
            result.error.registeredAt,
            duplicateAuthor(context, result.error.userName ?? null),
          ),
          "notice",
        );
        return;
      }
      logger.warn({ inboundMessageId: messageId, code }, "XML de NF-e recusado");
      await context.reply(nfeRefusalText(code), "notice");
      return;
    }
    const text = nfeConfirmationText({
      entries: result.value.entries,
      catalog: await store.loadCatalog(tenantId),
      place: place(context, catalog, result.value.entries[0]?.unitId ?? null),
      issuerName: result.value.issuerName,
      missingCnpj: result.value.missingCnpj,
    });
    const waId = await context.reply(text, "confirmation");
    if (waId) await store.setConfirmation(tenantId, messageId, waId);
  }

  return {
    extract: (context) => {
      switch (context.message.type) {
        case "audio":
          return handleAudio(context);
        case "image":
          return handleImage(context);
        case "document":
          return handleDocument(context);
        default:
          return handleText(context, { text: context.message.text ?? "" });
      }
    },

    async pendingAnswer(context) {
      const { tenantId, userId } = context.sender;
      const pending = await store.findOpenPendingQuestion({
        tenantId,
        userId,
        now: clock.now(),
      });
      const answer = context.message.text ?? "";
      if (!pending) return handleText(context, { text: answer });
      // Resposta à pergunta de uma consulta (RF20.Obs3): o interpretador recebe o texto original
      // mais a resposta, sem passar pela extração.
      if (isQueryDraft(pending.draft)) {
        // Retry depois de abrir a pergunta: ela é desta mensagem, não uma resposta.
        if (pending.inboundMessageId === context.message.id) return resend(context, []);
        return deps.queries.freeForm(context, {
          text: `${pending.draft.originalText}\nResposta à pergunta: ${answer}`,
          usage: [],
          pending,
        });
      }
      const draft = pending.draft as PendingDraft;
      const lines = [
        draft.entries && draft.entries.length > 0
          ? `Lançamentos pendentes de uma mensagem anterior (JSON): ${JSON.stringify(draft.entries)}`
          : `Mensagem anterior: ${draft.originalText ?? ""}`,
        `Pergunta feita ao usuário: ${pending.question.split("\n\n")[0]}`,
        `Resposta do usuário: ${answer}`,
        "Complete os lançamentos pendentes com a resposta. Se a resposta não tiver relação com a pergunta e for um lançamento novo, devolva apenas o novo.",
      ];
      return handleText(context, { text: lines.join("\n"), pending, ownText: answer });
    },

    async cancel(context) {
      const { tenantId, userId } = context.sender;
      const pending = await store.findOpenPendingQuestion({
        tenantId,
        userId,
        now: clock.now(),
      });
      if (!pending) {
        await context.reply("Não há nenhuma pergunta aberta para cancelar.", "notice");
        return;
      }
      await store.closePendingQuestion(tenantId, pending.id, "cancelled");
      // A lista numerada de `trocar unidade`/`trocar empresa` não é um lançamento pendente (DE-26).
      await context.reply(
        pending.kind === "choice" ? CHOICE_CANCELLED_TEXT : PENDING_DISCARDED_TEXT,
        "notice",
      );
    },

    async undo(context, target: ReplyTarget | null) {
      const { tenantId, userId } = context.sender;
      const now = clock.now();
      const entries = target
        ? target.inboundMessageId === null
          ? []
          : await store.findEntriesByInbound(tenantId, target.inboundMessageId)
        : await store.findLatestActiveBatch({
            tenantId,
            userId,
            since: new Date(now.getTime() - RECENT_WINDOW_MS),
          });
      const active = entries.filter((entry) => entry.deletedAt === null);
      if (active.length === 0) {
        await context.reply(target ? ALREADY_UNDONE_TEXT : NOTHING_TO_UNDO_24H_TEXT, "notice");
        return;
      }
      const undoCatalog = await store.loadCatalog(tenantId);
      if (!active.every((entry) => mayChange(context, entry, "entry:delete", undoCatalog))) {
        await context.reply(CANNOT_CHANGE_OTHERS_TEXT, "notice");
        return;
      }
      const changes: EntryChange[] = [];
      for (const entry of active) {
        const deleted = softDeleteEntry(entry, { actorId: userId, channel: "whatsapp", at: now });
        if (deleted.ok) changes.push(deleted.value);
      }
      if (!(await store.applyChanges(tenantId, changes))) {
        await context.reply(CORRECTION_STALE_TEXT, "notice");
        return;
      }
      const catalog = undoCatalog;
      await context.reply(
        undoText(
          changes.map((change) => change.entry),
          catalog,
        ),
        "notice",
      );
    },

    async correction(context, target) {
      const { tenantId, userId } = context.sender;
      const now = clock.now();
      const entries =
        target.inboundMessageId === null
          ? []
          : await activeEntries(context, target.inboundMessageId);
      if (entries.length === 0) {
        await context.reply(ALREADY_UNDONE_TEXT, "notice");
        return;
      }
      const catalog = await store.loadCatalog(tenantId);
      if (!entries.every((entry) => mayChange(context, entry, "entry:edit", catalog))) {
        await context.reply(CANNOT_CHANGE_OTHERS_TEXT, "notice");
        return;
      }
      const today = clock.today();
      const usage: AiUsageRecord[] = [];
      const extracted = await deps.correctionExtractor.extract({
        text: context.message.text ?? "",
        entries: entries.map((entry, index) => ({
          position: index + 1,
          summary: `${entry.description} — ${formatBRL(entry.amountCents)} — ${entry.occurredOn}`,
        })),
        today,
        onUsage: (record) => usage.push(record),
      });
      const recordUsage = () =>
        usage.length > 0
          ? store.recordAiUsage({ tenantId, inboundMessageId: context.message.id, usage })
          : Promise.resolve();
      if (!extracted.ok) {
        await recordUsage();
        await context.reply(`${EXTRACTION_FAILED_TEXT}\n${CORRECTION_UNCLEAR_HINT}`, "notice");
        return;
      }
      await recordUsage();

      const outcome = planCorrection(extracted.value.result, entries, catalog, today);
      switch (outcome.kind) {
        case "out_of_scope":
          await context.reply(CORRECTION_UNCLEAR_HINT, "notice");
          return;
        case "ask":
          await context.reply(`${outcome.question}\n${CORRECTION_UNCLEAR_HINT}`, "notice");
          return;
        case "ask_which":
          await context.reply(askWhichText(entries), "notice");
          return;
        case "rejected":
          await context.reply(
            outcome.reason === "future_date"
              ? CORRECTION_FUTURE_DATE_TEXT
              : CORRECTION_NO_CHANGE_TEXT,
            "notice",
          );
          return;
        case "ready": {
          // Mover para categoria sensível sem permissão também é recusado (RF06.R4).
          const blocked = outcome.patches.some(
            ({ entry, patch }) =>
              patch.categoryId !== undefined &&
              !mayUseCategory(context, catalog, entry.unitId, patch.categoryId),
          );
          if (blocked) {
            await context.reply(SENSITIVE_CATEGORY_TEXT, "notice");
            return;
          }
          const changes: EntryChange[] = [];
          for (const { entry, patch } of outcome.patches) {
            const edited = editEntry(entry, patch, {
              actorId: userId,
              channel: "whatsapp",
              at: now,
            });
            if (edited.ok) changes.push(edited.value);
          }
          if (changes.length === 0) {
            await context.reply(CORRECTION_NO_CHANGE_TEXT, "notice");
            return;
          }
          if (!(await store.applyChanges(tenantId, changes))) {
            await context.reply(CORRECTION_STALE_TEXT, "notice");
            return;
          }
          const text = correctionText(
            changes.map((change) => change.entry),
            catalog,
          );
          await context.reply(
            outcome.unresolved.length > 0 ? `${text}\n${unresolvedText(outcome.unresolved)}` : text,
            "notice",
          );
          return;
        }
      }
    },
  };
}
