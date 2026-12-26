import type { EntryListQuery } from "../contracts";
import type { Period } from "../contracts/period";
import type {
  ChoiceDraft,
  ChoiceTarget,
  OutboundPurpose,
  ReplyTarget,
  SenderMembership,
} from "../conversation";
import type {
  BusinessDate,
  CatalogSnapshot,
  CorrectionResult,
  Entry,
  EntryChange,
  EntryFlag,
  ExtractionResult,
  RecentEntry,
} from "../entry";
import type { DomainError, Result } from "../errors";
import type { RowErrorCode } from "../imports/interpret-row";
import type { ColumnMapping, ImportPreview } from "../imports/mapping";
import type { ImportRowForApply } from "../imports/prepare-entry";
import type { ReconcileCandidate } from "../imports/reconcile";
import type {
  ImportDecision,
  ImportDirection,
  ImportKind,
  ImportMappingSource,
  ImportMatchKind,
  ImportRowStatus,
  ImportSource,
  ImportStatus,
} from "../imports/types";
import type { InstantRange } from "../internal/business-month";
import type { CostAlertKind } from "../internal/cost-limits";
import type { EntryScope } from "../permissions/entry-scope";
import type { Actor } from "../permissions/permissions";
import type {
  EntryKindFilter,
  ItemPriceResult,
  MyEntryLine,
  PeriodSums,
  QueryBreakdownRow,
  QueryDimension,
  QueryMonthRow,
  WhatsappQuery,
} from "../reports";

/** Recorte comum das consultas da E12b: unidades, período e se a folha fica de fora. */
export interface QueryScopeInput {
  unitIds: readonly string[];
  period: Period;
  excludeSensitive: boolean;
}

/** Só tipos: as implementações vivem nos adaptadores (apps/api, packages/*). */

type ErrorOf<C extends DomainError["code"]> = Extract<DomainError, { code: C }>;

/** De onde veio a resposta, para guardá-la ligada à mensagem e ao tenant (correção por reply). */
export interface OutboundTrace {
  /** Nulo quando o remetente é desconhecido. */
  readonly tenantId: string | null;
  readonly inboundMessageId: string;
  readonly purpose: OutboundPurpose;
}

export interface MessageSender {
  /**
   * `to` em E.164 canônico (com o 9º dígito). `replyTo` é o wa_message_id citado. `trace` é
   * ignorado pelo envio real e usado pelo adaptador de desenvolvimento, que grava a resposta.
   */
  sendText(input: {
    to: string;
    text: string;
    replyTo?: string;
    trace?: OutboundTrace;
  }): Promise<Result<{ waMessageId: string }, ErrorOf<"SendFailed">>>;
  markAsRead(waMessageId: string): Promise<Result<true, ErrorOf<"SendFailed">>>;
  showTyping(waMessageId: string): Promise<Result<true, ErrorOf<"SendFailed">>>;
}

export type AccessCodePurpose =
  | "sign-in"
  | "email-verification"
  | "forget-password"
  /** Aviso do autocadastro para e-mail que já tem conta: sem código, com o link de login (F1b). */
  | "account-exists";

export type AccessCodeMessage =
  | { to: string; code: string; purpose: Exclude<AccessCodePurpose, "account-exists"> }
  | { to: string; purpose: "account-exists"; loginUrl: string };

export type SecurityNoticeKind =
  | "password-changed"
  /** Troca do e-mail do dono pelo suporte (RF03.Obs3): aviso ao endereço que deixou a conta. */
  | "email-changed-old"
  /** O mesmo, ao endereço que passou a ser o da conta. */
  | "email-changed-new";

export interface SecurityNoticeMessage {
  to: string;
  kind: SecurityNoticeKind;
  /** Momento da troca; o texto mostra em America/Sao_Paulo. */
  at: Date;
}

export interface PasswordResetLinkMessage {
  to: string;
  /** Link completo para redefinir a senha (RF03, DD-27); vale 30 minutos e é de uso único. */
  url: string;
}

export interface MemberInviteMessage {
  to: string;
  tenantName: string;
  /** Link do login do painel, da configuração de URL pública (nunca da requisição). */
  loginUrl: string;
}

export interface AccountantInviteMessage {
  to: string;
  tenantName: string;
  /** Nome de quem convidou (o Dono da sessão). */
  inviterName: string;
  /** Link do login do painel, da configuração de URL pública (nunca da requisição). */
  loginUrl: string;
}

/** Alerta de custo de IA à equipe (RF21.R4): da empresa, só o nome. */
export interface InternalCostAlertMessage {
  readonly tenantName: string;
  readonly kind: CostAlertKind;
  /** `AAAA-MM`, mês de negócio. */
  readonly month: string;
  readonly valueUsdMicros: number;
  readonly thresholdUsdMicros: number;
}

export interface EmailSender {
  sendAccessCode(message: AccessCodeMessage): Promise<void>;
  /** Convite do colaborador com acesso ao painel (F6b, RF05.Obs2). */
  sendMemberInvite(message: MemberInviteMessage): Promise<void>;
  /** Convite do contador (F13a, RF36.CA03). */
  sendAccountantInvite(message: AccountantInviteMessage): Promise<void>;
  sendPasswordResetLink(message: PasswordResetLinkMessage): Promise<void>;
  sendSecurityNotice(message: SecurityNoticeMessage): Promise<void>;
  sendInternalAlert(to: string[], alert: InternalCostAlertMessage): Promise<void>;
}

export interface TenantExtractionContext {
  readonly categories: readonly string[];
  readonly suppliers: readonly string[];
  readonly units: readonly string[];
  readonly paymentMethods: readonly string[];
}

export interface AiUsageRecord {
  readonly provider: string;
  readonly model: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly audioSeconds: number;
  /** Custo estimado em micro-dólares (inteiro). */
  readonly costUsdMicros: number;
}

/** `mayCallAgain` negou: a requisição seguinte não aconteceu; o que teve resposta já foi medido. */
export interface AiCallDenied {
  readonly code: "ai_call_denied";
}
/**
 * Entrada opcional dos adaptadores que podem chamar o modelo mais de uma vez, por decisão própria ou
 * repetindo uma falha passageira. Consultada na última espera antes de cada nova requisição, nunca
 * antes da primeira. Sem ela, nada é conferido.
 */
interface RepeatableAiCall {
  mayCallAgain?: () => Promise<boolean>;
}

export interface EntryExtractor {
  extract(
    input: RepeatableAiCall & {
      text?: string;
      image?: { bytes: Uint8Array; contentType: string };
      context: TenantExtractionContext;
      today: BusinessDate;
      /** Chamado a cada chamada ao modelo, mesmo quando a extração falha (RNF08: todo uso é medido). */
      onUsage?: (usage: AiUsageRecord) => void;
    },
  ): Promise<
    Result<
      /** Um registro por chamada ao modelo (inclui nova tentativa e escalada para o Sonnet). */
      { result: ExtractionResult; usage: readonly AiUsageRecord[] },
      ErrorOf<"ExtractionInvalid" | "LlmRefused"> | AiCallDenied
    >
  >;
}

export interface CorrectionExtractor {
  extract(
    input: RepeatableAiCall & {
      text: string;
      /** Lançamentos da confirmação citada, já resumidos pelo sistema (valores formatados). */
      entries: readonly { readonly position: number; readonly summary: string }[];
      today: BusinessDate;
      onUsage?: (usage: AiUsageRecord) => void;
    },
  ): Promise<
    Result<
      { result: CorrectionResult; usage: readonly AiUsageRecord[] },
      ErrorOf<"ExtractionInvalid" | "LlmRefused"> | AiCallDenied
    >
  >;
}

export interface Transcriber {
  /** `audioSeconds` é medido por nós (a API de transcrição não devolve duração); entra no uso. */
  transcribe(input: {
    audio: Uint8Array;
    contentType: string;
    audioSeconds: number;
  }): Promise<
    Result<
      { text: string; usage: AiUsageRecord },
      ErrorOf<"ExtractionInvalid" | "MediaUnavailable">
    >
  >;
}

/** Baixa a mídia recebida (Meta: duas chamadas, a URL vale 5 min; dev: arquivo local). */
export interface MediaDownloader {
  /** `maxBytes`: passando do limite, devolve `MediaUnavailable` com `detail: MEDIA_TOO_LARGE` (de `media/limits`). */
  download(
    mediaId: string,
    options?: { readonly maxBytes?: number },
  ): Promise<Result<{ bytes: Uint8Array; contentType: string }, ErrorOf<"MediaUnavailable">>>;
}

/**
 * Converte o áudio recebido (OGG/Opus do WhatsApp, que a transcrição não aceita) para MP3 em taxa
 * constante, o que dá a duração exata pelo tamanho (limite de 180 s antes de gastar IA).
 */
export interface AudioConverter {
  toMp3(input: {
    bytes: Uint8Array;
    contentType: string;
  }): Promise<
    Result<
      { bytes: Uint8Array; contentType: "audio/mpeg"; bitsPerSecond: number },
      ErrorOf<"MediaUnavailable">
    >
  >;
}

/** Lê o texto de um QR Code numa foto de nota (nulo se não achar). */
export interface QrCodeReader {
  read(input: { bytes: Uint8Array; contentType: string }): string | null;
}

/** Liga a mídia e a transcrição à mensagem recebida (papel `app_ingest`). */
export interface InboundMediaRepo {
  attachMedia(inboundMessageId: string, mediaKey: string): Promise<void>;
  saveTranscription(inboundMessageId: string, text: string): Promise<void>;
}

/** Contagens de mensagens para os limites de uso (RF21), dentro de `withTenant`. */
export interface UsageGuardStore {
  countMessages(input: {
    tenantId: string;
    userId: string;
    userSince: Date;
    tenantSince: Date;
  }): Promise<{ userLastHour: number; tenantLastDay: number }>;
  /** Já avisamos este número do limite desde `since`? (o aviso sai no máximo uma vez por hora) */
  hasRecentNotice(input: {
    tenantId: string;
    toWaId: string;
    text: string;
    since: Date;
  }): Promise<boolean>;
}

export interface MediaStore {
  /** A chave é sempre prefixada pelo tenant. Devolve a chave gravada. */
  put(input: {
    tenantId: string;
    bytes: Uint8Array;
    contentType: string;
  }): Promise<{ key: string }>;
  get(key: string): Promise<{ bytes: Uint8Array; contentType: string } | null>;
  signedUrl(key: string, expiresInSeconds: number): Promise<string>;
  /** Remove só uma chave pertencente ao `tenantId` e seu auxiliar. Chave ausente não é erro. */
  delete(input: { tenantId: string; key: string }): Promise<void>;
}

export interface Clock {
  now(): Date;
  /** Data de negócio de hoje no fuso informado (padrão America/Sao_Paulo). */
  today(timeZone?: string): BusinessDate;
}

export interface JobQueue {
  /** `singletonKey` impede enfileirar duas vezes o mesmo trabalho (ex.: wa_message_id). */
  enqueue(
    queue: string,
    payload: Readonly<Record<string, unknown>>,
    options?: { singletonKey?: string; startAfterSeconds?: number },
  ): Promise<{ jobId: string | null }>;
}

export type InboundMessageType = "text" | "audio" | "image" | "document" | "unsupported";

export interface NewInboundMessage {
  readonly waMessageId: string;
  /** Telefone do remetente como a Meta informa (`from`), sem normalizar. */
  readonly waId: string | null;
  readonly waUserId: string | null;
  readonly type: InboundMessageType;
  readonly text: string | null;
  /** Fatia do payload que descreve só esta mensagem. */
  readonly raw: unknown;
}

export interface NewStatusEvent {
  /** Id da mensagem enviada por nós. */
  readonly waMessageId: string;
  readonly status: string;
  readonly recipientId: string | null;
  readonly errorCode: number | null;
  readonly errorTitle: string | null;
  readonly errorDetail: string | null;
  readonly occurredAt: Date | null;
  readonly raw: unknown;
}

export interface StoredInboundMessage {
  readonly id: string;
  readonly waMessageId: string;
  /** `true` só na gravação que criou a linha; reentregas da Meta voltam como `false`. */
  readonly isNew: boolean;
  readonly status: string;
}

/** Mensagem recebida que um worker acabou de assumir (estado `processing`). */
export interface ClaimedInboundMessage {
  readonly receivedAt: Date;
  readonly arrivalUserId: string | null;
  /** Visibilidade do banco na chegada: recorta o histórico de roteamento. */
  readonly arrivalSnapshot?: string | null;
  readonly tenantId: string | null;
  readonly userId: string | null;
  readonly routedMembershipId: string | null;
  readonly writeBlocked: boolean;
  readonly processingCode: string | null;
  readonly id: string;
  readonly waMessageId: string;
  readonly waId: string | null;
  readonly waUserId: string | null;
  readonly type: InboundMessageType;
  readonly text: string | null;
  /** `context.id` do webhook: a mensagem que o usuário citou ao responder. */
  readonly replyToWaMessageId: string | null;
  /** Áudio ou imagem: id da mídia na Meta, tipo e legenda (a legenda complementa a leitura). */
  readonly media: {
    readonly id: string;
    readonly mimeType: string | null;
    readonly caption: string | null;
    /** Documento: nome do arquivo enviado (`filename`); nulo em áudio e imagem. */
    readonly fileName: string | null;
  } | null;
}

/**
 * Transições de estado da mensagem recebida (seção 3.4 do plano do canal). Cada uma é um
 * `UPDATE` com guarda no estado de origem, então repetir a chamada ou rodar dois workers nunca
 * duplica nem desfaz trabalho: quem perde a corrida recebe `null`/`false`.
 */
export interface InboundProcessingRepo {
  /**
   * `received` ou `processing` (retomada após erro ou queda) vira `processing`. Devolve `null`
   * se a mensagem não existe ou já saiu desses estados (processada, falha, aguardando resposta).
   */
  claim(id: string): Promise<ClaimedInboundMessage | null>;
  /** `processing` vira `processed`. `false` se a mensagem não estava em `processing`. */
  markProcessed(id: string): Promise<boolean>;
  /**
   * `received` ou `processing` vira `failed`, guardando só um código curto do erro (nunca o
   * conteúdo da mensagem nem a mensagem de erro do banco). `false` se já estava em outro estado.
   * `delivery` preserva efeito ou decisão já gravados e dispensa o aviso de falha genérico.
   */
  markFailed(id: string, errorCode: string): Promise<boolean | "delivery">;
}

/** Gravação do webhook, antes de a mensagem ter tenant (papel `app_ingest`). */
export interface InboundIngestRepo {
  /**
   * Grava as mensagens que ainda não existem (idempotente por `waMessageId`) e devolve uma
   * entrada para cada `waMessageId` recebido, nova ou não.
   */
  saveMessages(messages: readonly NewInboundMessage[]): Promise<readonly StoredInboundMessage[]>;
  /** Grava eventos de status ainda não vistos e devolve quantos eram novos. */
  saveStatuses(events: readonly NewStatusEvent[]): Promise<number>;
}

/** Cadastro de quem escreve (papel `app_ingest`: a mensagem ainda não tem tenant). */
/** Mensagem citada cuja autoria já foi provada. Falta conferir o acesso à empresa dela. */
export interface CitedReference {
  /** Empresa da referência; nula quando ela não pertence a nenhuma. */
  readonly tenantId: string | null;
  /** A referência decide a empresa da mensagem (pergunta e confirmação, RF17.R1). */
  readonly choosesCompany: boolean;
  /** Mensagem proativa nossa: o vínculo também precisa valer quando ela saiu. */
  readonly proactiveMessageId: string | null;
}

export interface SenderDirectory {
  /** Roteamento RF11 à chegada. Uma citação inválida não pode virar lançamento novo. */
  atArrival(message: ClaimedInboundMessage): Promise<{
    memberships: readonly SenderMembership[];
    reference: CitedReference | null;
  }>;
  /** Vínculos dos telefones candidatos (`lookupCandidates` da normalização), ativos ou não. */
  findMemberships(phoneCandidates: readonly string[]): Promise<readonly SenderMembership[]>;
}

/** Liga a mensagem recebida a quem a enviou (papel `app_ingest`). */
export interface InboundSenderRepo {
  /**
   * Bloqueia de forma definitiva, sem atribuir empresa, e informa se ainda falta avisar o
   * remetente. `InboundAmbiguous`: o texto aponta para mais de uma empresa (RF11.R5).
   */
  blockUnresolved(id: string, code?: "InboundUnknown" | "InboundAmbiguous"): Promise<boolean>;
  /**
   * Quando a pessoa escreveu pela última vez ao número do produto, em qualquer empresa, pelo
   * instante do evento dela (não o de chegada). Abre a janela de conversa (RF11.R10). Nulo se nada
   * das últimas 24 horas antes de `now` prova uma ação dela.
   */
  lastUserMessageAt(phoneCandidates: readonly string[], now: Date): Promise<Date | null>;
  /** Atribui tenant e usuário. Idempotente; `false` se a mensagem já tinha outro dono. */
  assignSender(
    inboundMessageId: string,
    sender: { tenantId: string; userId: string; membershipId?: string },
  ): Promise<boolean>;
}

/**
 * Pergunta de escolha numerada de `trocar unidade` e `trocar empresa` (RF19, DE-25). Sempre dentro
 * de `withTenant`; `apply` com `target: "tenant"` grava no vínculo do tenant escolhido.
 */
export interface ChoiceStore {
  /**
   * Abre a lista no lugar da pergunta que já não vale ou de outra lista (uma aberta por
   * colaborador, RF15.R8). `false`, sem alterar nada, quando há pergunta que ainda vale: a de
   * lançamento ou de consulta entregue ou por entregar, ou a de mensagem mais nova.
   */
  open(input: {
    tenantId: string;
    userId: string;
    inboundMessageId: string;
    id: string;
    draft: ChoiceDraft;
    question: string;
    expiresAt: Date;
  }): Promise<boolean>;
  /**
   * Grava a escolha e o recibo da confirmação numa transação só. A pergunta segue aberta até o
   * envio (`closeAnsweredChoice`, DE-26). `chosenId` é a unidade (`unit`) ou o restaurante
   * (`tenant`). `true` se o recibo desta mensagem existe: repetir não reaplica. `false` se nada foi
   * gravado: pergunta fechada, resposta mais nova já aplicada, unidade inativa ou fora do acesso,
   * vínculo que não usa o canal ou empresa sem leitura (RF37). A autorização é lida sob trava.
   */
  apply(input: {
    tenantId: string;
    userId: string;
    questionId: string;
    target: ChoiceTarget;
    chosenId: string;
    now: Date;
    receipt: { inboundMessageId: string; label: string; texts: ChoiceReceiptTexts };
  }): Promise<boolean>;
}

/** As confirmações possíveis de uma escolha. Só uma sai, conforme o estado na hora do envio. */
export interface ChoiceReceiptTexts {
  /** A escolha é o destino dos próximos lançamentos. */
  readonly chosen: string;
  /** A unidade é a padrão, mas os próximos lançamentos vão para outra empresa. */
  readonly scoped: string;
  /** A preferência mudou depois da escolha. */
  readonly superseded: string;
  /** A opção foi renomeada: confirma sem citar o nome antigo. */
  readonly saved: string;
  /** A opção deixou de ser acessível. */
  readonly fallback: string;
}
export interface ChoiceReceipt {
  readonly questionId: string;
  readonly target: ChoiceTarget;
  readonly chosenId: string;
  /** Nome que a opção tinha na escolha. */
  readonly label: string;
  readonly texts: ChoiceReceiptTexts;
  /** Uma das confirmações já saiu: falta, no máximo, fechar a pergunta. */
  readonly delivered: boolean;
}

/** Consultas e registros da conversa que sempre rodam dentro de `withTenant`. */
export type InboundRefusal = "InboundTrial" | "InboundBlocked" | "InboundUnknown";
export interface InboundAccountDecision {
  readonly tenantId: string;
  readonly refusal: InboundRefusal | null;
  readonly canRead: boolean;
  readonly committed: boolean;
  readonly noticePending: boolean;
  /** Retentativa da própria lista. Não deve recriá-la nem alterar a preferência. */
  readonly choiceDelivery?: (ChoiceDraft & { readonly questionId: string }) | "complete";
  /**
   * O que esta mensagem já deixou em perguntas e recibos. `closed`: nada em aberto e a pessoa já
   * teve retorno. `unanswered`: encerrada sem cancelamento e sem nada enviado. Sem o campo, no
   * máximo foi atribuída.
   */
  readonly question?: "open" | "closed" | "unanswered" | "blocked" | "superseded";
  /** Com `question: "blocked"`: o impedimento que descartou a pergunta nunca enviada. */
  readonly blockedBy?: InboundRefusal;
  /** A mensagem já gravou lançamento: o que foi registrado continua valendo. */
  readonly savedEntries?: boolean;
  /** Com `question: "open"`: o que a retomada pode entregar, sem interpretar de novo. */
  readonly openQuestion?: { readonly text: string; readonly sent: boolean };
  /** A consulta já tem resultado. Resta só entregar, sob o acesso atual. */
  readonly queryDelivery?: QueryDelivery;
  /**
   * Desfecho sem alteração já decidido (correção, desfazer, recusa). Nulo se já entregue ou sem
   * autorização para o conteúdo. Havendo aviso, a mensagem não é reinterpretada.
   */
  readonly correctionNotice?: string | null;
  /** Com `correctionNotice`: a mensagem cujo lote o texto pode citar. */
  readonly correctionSourceId?: string | null;
  /** Confirmação de escolha: quem envia confere o destino atual e escolhe o texto. */
  readonly choiceReceipt?: ChoiceReceipt;
  /** Recusa por limite de uso já gravada para esta mensagem. */
  readonly rateLimit?: { readonly notify: boolean };
}
/**
 * Resultado terminal da resposta a uma consulta: a mensagem nunca volta à extração nem ao
 * interpretador. Guarda só o necessário para refazer a saída, nunca texto, relatório ou valores.
 */
export type QueryDelivery =
  | ({ readonly outcome: "report" } & ComputedQuery)
  | ({ readonly outcome: "denied" } & ComputedQuery)
  /** A pergunta de volta aberta por esta mensagem: o texto está na própria pergunta. */
  | { readonly outcome: "question" }
  | { readonly outcome: "quota" | "interpret_failed" | "follow_up" | "unit_not_found" };
interface ComputedQuery {
  readonly query: WhatsappQuery;
  /** Data de negócio do cálculo original: o período relativo não muda na retentativa. */
  readonly today: BusinessDate;
}
export type UnitAtArrival = SenderMembership["tenantUnits"][number] & {
  readonly linked: boolean;
};
/** O que se quer enviar (ou gastar com IA) e com que retrato do vínculo isso foi preparado. */
export interface DeliveryRequest {
  /** O vínculo usado para preparar o texto. Se o recorte dele mudou, `canRead` é falso. */
  readonly sender: SenderMembership;
  readonly messageId: string;
  /** Formas do telefone que escreveu: o número precisa continuar sendo desta pessoa. */
  readonly phoneCandidates: readonly string[];
  readonly clock: { now(): Date };
  /** A pergunta que vai sair: `own` é a que esta mensagem abriu. */
  readonly question?: "own" | { readonly id: string };
  /** Mensagem cujo lote o texto pode citar, além do lote da própria mensagem. */
  readonly sourceId?: string | null;
  /** Outras empresas da pessoa que o texto pode citar (troca de empresa). */
  readonly companyIds?: readonly string[];
}
/** O estado no instante da leitura final. Depois dele só vem o transporte. */
export interface DeliveryState {
  /** O vínculo como está agora. */
  readonly sender: SenderMembership;
  /** Vínculo e telefone valem e a empresa pode ser lida, qualquer que seja o recorte. */
  readonly active: boolean;
  /** `active`, com o mesmo recorte do preparo e o lote ainda visível. */
  readonly canRead: boolean;
  /** `canRead`, e a conta aceita gravação (e IA sobre mídia). */
  readonly canWrite: boolean;
  /** Presente quando `question` foi pedida. */
  readonly question?: {
    readonly open: boolean;
    /** Já saiu uma pergunta pela mensagem que a abriu. */
    readonly sent: boolean;
    /** Rascunho de lançamento: só pode ser perguntado se a conta aceita gravação. */
    readonly needsWrite: boolean;
    /** Lista com escolha já gravada. */
    readonly applied: boolean;
  };
  /** A própria empresa e as de `companyIds` em que a pessoa ainda usa o canal. */
  readonly companies: readonly {
    readonly membership: SenderMembership;
    /** Ativa ou somente leitura (RF37). */
    readonly readable: boolean;
  }[];
}
/** A pergunta que uma mensagem tirou de cena ao ser gravada, para o aviso "Deixei de lado…". */
export interface DiscardedQuestion {
  readonly kind: PendingQuestionRecord["kind"];
  /** Os lançamentos que esperavam resposta. Vazio na lista numerada. */
  readonly descriptions: readonly string[];
  /** `readScopeKey` de quem descartou: as descrições só são citadas no mesmo recorte. */
  readonly scope: string;
  /**
   * Lista com a escolha já gravada. Definitivo: `ChoiceStore.apply` exige a pergunta aberta, e
   * esta já foi fechada.
   */
  readonly applied: boolean;
}
export interface TenantConversationRepo {
  /**
   * Conferência final antes de enviar conteúdo da empresa: tem de ser a última espera antes do
   * transporte. Acesso, conta e pergunta saem de uma leitura só, sem trava. Nulo se o vínculo não
   * existe mais. Não altera nada.
   */
  confirmDelivery(request: DeliveryRequest): Promise<DeliveryState | null>;
  /**
   * A atribuição original perdeu a autoridade: descarta a pergunta que a mensagem abriu e nunca
   * saiu (lista de troca ou rascunho) e, se for documento, encerra o lote inicial (versão 1).
   * Não transfere a mensagem nem cria lote, fila ou opt-in.
   */
  closeUnattributable(message: ClaimedInboundMessage): Promise<void>;
  /** Já saiu aviso para esta mensagem; com `text`, aquele aviso. */
  hasNotice(tenantId: string, messageId: string, text?: string | string[]): Promise<boolean>;
  /** A resposta da consulta foi suprimida de vez: ela deixa de contar na cota (RF20.Obs5). */
  markQueryUnanswered(tenantId: string, messageId: string): Promise<void>;
  /**
   * Cancela a pergunta aberta por esta mensagem que nunca saiu: quem não a viu não pode
   * respondê-la. Pergunta já enviada ou de outra mensagem fica. Repetir é inofensivo.
   * `blockedBy` guarda o motivo no rascunho de lançamento, para a retentativa avisar.
   */
  discardUnsentQuestion(input: {
    tenantId: string;
    userId: string;
    messageId: string;
    blockedBy?: InboundRefusal;
  }): Promise<void>;
  /** A empresa ainda pode ser mostrada no canal: ativa ou somente leitura (RF37). */
  canReadCompany(tenantId: string, clock: { now(): Date }): Promise<boolean>;
  /**
   * Fecha a lista numerada cuja confirmação já saiu (DE-26). Não fecha em nome de uma resposta
   * mais nova, que fecha quando a própria confirmação sair. Repetir é inofensivo.
   */
  closeAnsweredChoice(input: {
    tenantId: string;
    userId: string;
    questionId: string;
    /** A resposta cuja confirmação acabou de sair. */
    messageId: string;
  }): Promise<void>;
  /**
   * O que a gravação da mensagem `messageId` tirou de cena, esteja o aviso entregue ou não. Quem
   * envia confere com `hasNotice`. Nulo se ela não descartou nada.
   */
  discardedQuestion(input: {
    tenantId: string;
    userId: string;
    messageId: string;
  }): Promise<DiscardedQuestion | null>;
  /** A preferência desta lista já foi gravada, mesmo que a confirmação ainda não tenha saído. */
  choiceApplied(tenantId: string, questionId: string): Promise<boolean>;
  /** A pergunta ainda está aberta. Conferir antes de enviar o que outro consumidor pode fechar. */
  questionOpen(tenantId: string, questionId: string): Promise<boolean>;
  /**
   * Unidades da empresa como estavam na chegada, inclusive as inativas, e quais o vínculo já
   * tinha. Lê só o histórico fechado da empresa (papel `app`).
   */
  unitsAtArrival(input: {
    tenantId: string;
    membershipId: string;
    receivedAt: Date;
    arrivalSnapshot: string | null;
  }): Promise<readonly UnitAtArrival[]>;
  /** Guarda a decisão antes do envio. A primeira vale: a retentativa só a entrega. */
  prepareCorrectionNotice(input: {
    tenantId: string;
    userId: string;
    messageId: string;
    sourceId: string | null;
    text: string;
    /** Versão com o nome de quem lançou: só sai enquanto o papel for dono ou gerente. */
    authorText?: string;
    /** O texto cita estas unidades: se alguma sair do acesso, só sai o `fallbackText`. */
    unitGuard?: { readonly unitIds: readonly string[]; readonly fallbackText: string };
  }): Promise<void>;
  /**
   * Grava a recusa por limite de uso (RF21.R2) antes de qualquer envio. É definitiva: a mensagem
   * não volta a ser processada, mesmo com a janela já passada. `notify` diz se deve o aviso.
   */
  prepareRateLimit(input: {
    tenantId: string;
    userId: string;
    messageId: string;
    notify: boolean;
  }): Promise<void>;
  decideInboundAccount(
    message: ClaimedInboundMessage,
    sender: SenderMembership,
    clock: { now(): Date },
  ): Promise<InboundAccountDecision>;
  prepareRefusal(
    tenantId: string,
    messageId: string,
    code: InboundRefusal,
    text: string,
  ): Promise<boolean>;
  /**
   * Registra o opt-in (permissão de receber mensagens nossas) na primeira mensagem do usuário.
   * `true` só quando criou o registro; repetir é inofensivo.
   */
  recordOptIn(input: {
    tenantId: string;
    userId: string;
    inboundMessageId: string;
  }): Promise<boolean>;
  /**
   * O vínculo da pessoa como estava quando a nossa mensagem saiu, pelo histórico da empresa
   * (lido sob RLS). Vazio quando o histórico não o prova.
   */
  membershipFactsWhenSent(
    tenantId: string,
    userId: string,
    outboundMessageId: string,
  ): Promise<
    readonly Pick<SenderMembership, "membershipId" | "status" | "deactivatedAt" | "role">[]
  >;
  /** A mensagem citada é uma resposta nossa, deste tenant? Nulo se não. */
  findReplyTarget(tenantId: string, waMessageId: string): Promise<ReplyTarget | null>;
  /**
   * Há pergunta aberta que a mensagem `messageId` pode responder? Nunca a de uma mensagem mais nova.
   * Lançamento e consulta só contam se a pergunta saiu: ninguém responde ao que não recebeu. A
   * lista numerada não exige o envio aqui, porque o tratador dela o confere.
   */
  hasPendingQuestion(input: {
    tenantId: string;
    userId: string;
    messageId: string;
    now: Date;
  }): Promise<boolean>;
}

/** Gravação de lançamentos por mensagem (E7) ou por nota do painel (E14b). Sempre dentro de `withTenant` no adaptador. */
export interface InboundWrite {
  readonly unitId: string | null;
  readonly messageId: string;
  readonly sender: SenderMembership;
  readonly clock: { now(): Date };
}
/** Guarda definitiva para gravação originada no painel (ex.: XML direto, RF37). */
export interface PanelWriteProof {
  readonly membershipId: string;
  readonly userId: string;
  readonly sessionId?: string;
  readonly contextUnitId: string;
  readonly actor: Actor;
  readonly clock: { readonly now: () => Date };
  /** Ação exigida para esta escrita na unidade real resolvida. */
  readonly requiredAction?: "fiscal:send_xml";
}

export interface EntryRegistration {
  readonly inboundWrite?: InboundWrite;
  readonly panelWrite?: PanelWriteProof;
  /** Relógio para revalidação na gravação de lote sem `panelWrite` nem `inboundWrite`. */
  readonly clock?: { readonly now: () => Date };
  /**
   * Pergunta que a mensagem respondeu e da qual esta gravação deriva. Se ela já não estiver
   * aberta no commit, nada é gravado (`StalePendingQuestionError`).
   */
  readonly answersQuestionId?: string;
  readonly tenantId: string;
  readonly userId: string;
  /** Origem: a mensagem do canal ou a importação (`importId`), exatamente uma. */
  readonly inboundMessageId: string | null;
  /**
   * Lote de XML enviado pelo painel: precisa estar em `importing` e sem lançamento. Passa a ter a
   * unidade dos lançamentos (a nota pode ser de outra unidade, pelo CNPJ). Não abre pergunta.
   */
  readonly importId?: string;
  readonly entries: readonly { readonly position: number; readonly change: EntryChange }[];
  /** Com `document` (CNPJ), o fornecedor nasce com origem `invoice` (nota por XML, DD-48). */
  readonly newSuppliers: readonly {
    readonly id: string;
    readonly name: string;
    readonly document?: string;
  }[];
  /** CNPJ a gravar em fornecedor existente da empresa; só onde ainda não há documento. */
  readonly supplierDocuments?: readonly {
    readonly supplierId: string;
    readonly document: string;
  }[];
  readonly usage: readonly AiUsageRecord[];
  /** Nota fiscal lida na foto: chave única por empresa (RF14.R2), gravada junto dos lançamentos. */
  readonly fiscalDocument?: {
    readonly id: string;
    readonly accessKey: string;
    readonly source: "qrcode_sefaz" | "ai_reading" | "nfe_xml";
    /** Só do XML da NF-e (DD-48): itens, duplicatas e arquivo guardados no documento fiscal. */
    readonly details?: {
      readonly issuerCnpj: string;
      readonly issuedOn: string;
      readonly totalCents: number;
      readonly items: readonly unknown[];
      readonly installments: readonly unknown[];
      readonly fileKey: string;
    };
    /** Lida só pela IA enquanto a SEFAZ não foi consultada: marcada para nova conferência. */
    readonly needsRecheck: boolean;
  };
  /** Pergunta aberta antes desta gravação que deve ser fechada (respondida ou cancelada). */
  readonly closePendingQuestion?: {
    readonly id: string;
    readonly status: "answered" | "cancelled";
    /**
     * A mensagem nova tirou a pergunta de cena, e a pessoa tem de saber (RF15.R6). O que é devido
     * fica gravado na pergunta, nesta mesma transação, e só se foi ela que a fechou: ver
     * `TenantConversationRepo.discardedQuestion`.
     */
    readonly discard?: Pick<DiscardedQuestion, "descriptions" | "scope">;
  };
  /** Entrega pendente da resposta de uma consulta, gravada junto do fechamento da pergunta. */
  readonly queryDelivery?: QueryDelivery & { readonly id: string };
  /** Pergunta nova sobre os lançamentos incompletos (uma aberta por colaborador, RF15.R8). */
  readonly openPendingQuestion?: {
    readonly id: string;
    readonly draft: unknown;
    readonly question: string;
    readonly expiresAt: Date;
  };
}

export interface PendingQuestionRecord {
  readonly id: string;
  /** `clarify`: a IA pediu um dado que faltou; `choice`: lista numerada de trocar unidade ou empresa. */
  readonly kind: "clarify" | "choice";
  readonly inboundMessageId: string;
  readonly draft: unknown;
  readonly question: string;
  readonly expiresAt: Date;
  /** A pergunta saiu para a pessoa. Sem isso, nenhuma resposta pode consumi-la. */
  readonly delivered: boolean;
  /** Nunca saiu e a mensagem de origem não será mais retomada: não impede outra pergunta. */
  readonly abandoned?: boolean;
}

export interface EntryStore {
  loadCatalog(tenantId: string): Promise<CatalogSnapshot>;
  /** Lançamentos ativos criados desde `since`, para o sinal de duplicidade. */
  findRecentEntries(tenantId: string, since: Date): Promise<readonly RecentEntry[]>;
  findEntriesByInbound(tenantId: string, inboundMessageId: string): Promise<readonly Entry[]>;
  /**
   * Lançamentos ativos da mensagem mais recente do usuário que ainda tenha algum, desde `since`
   * e antes de `before` quando informado (desfazer repetido volta uma mensagem, RF18.R3).
   */
  findLatestActiveBatch(input: {
    tenantId: string;
    userId: string;
    since: Date;
  }): Promise<readonly Entry[]>;
  /** Grava tudo em uma transação: lançamentos, versões, fornecedores, uso de IA e pergunta. */
  register(registration: EntryRegistration): Promise<void>;
  /**
   * Aplica alterações (correção, desfazer, edição do painel). `false` se algum lançamento mudou
   * no meio. `newSuppliers` são criados na mesma transação e somem junto se ela é desfeita.
   *
   * Guardas conferidas dentro do próprio `UPDATE`, depois de o ator ter sido autorizado sobre a
   * leitura (F3b-3, DD-39): `forbidSensitive` recusa se a categoria atual ou a nova é sensível
   * (ou desconhecida) NESTE momento, para quem não vê folha; `restorableOn` (data de negócio de
   * hoje) recusa se o prazo da lixeira já venceu. Recusa devolve `false`, como a versão velha.
   */
  applyChanges(
    tenantId: string,
    changes: readonly EntryChange[],
    extra?: {
      readonly newSuppliers?: readonly { id: string; name: string }[];
      readonly inboundWrite?: InboundWrite;
      readonly forbidSensitive?: boolean;
      readonly restorableOn?: string;
    },
  ): Promise<boolean>;
  setConfirmation(tenantId: string, inboundMessageId: string, waMessageId: string): Promise<void>;
  /** Já enviamos resposta desta finalidade para esta mensagem? (envio idempotente, RF16.Obs1) */
  hasOutbound(
    tenantId: string,
    inboundMessageId: string,
    purpose: OutboundPurpose,
  ): Promise<boolean>;
  /** Nota fiscal já registrada pela empresa com esta chave (quando e por quem), RF14.R2. */
  findFiscalDocument(
    tenantId: string,
    accessKey: string,
  ): Promise<{ registeredAt: Date; userName: string } | null>;
  /** Texto original (ou transcrição) de uma mensagem do tenant. */
  loadInboundText(tenantId: string, inboundMessageId: string): Promise<string | null>;
  findOpenPendingQuestion(input: {
    tenantId: string;
    userId: string;
    now: Date;
    /** Mensagem que vai responder: a pergunta de uma mais nova que ela não aparece. */
    answerableBy?: string;
    /**
     * Mensagem que pede para cancelar: além do acima, a pergunta de uma mensagem que a pessoa
     * mandou depois do pedido não aparece, mesmo que o pedido tenha chegado atrasado.
     */
    cancellableBy?: string;
  }): Promise<PendingQuestionRecord | null>;
  /** Cancela a pergunta que ainda não saiu. `false`: ela saiu no caminho e continua aberta. */
  closeUnsentQuestion(tenantId: string, id: string): Promise<boolean>;
  /** Fecha a pergunta aberta sem gravar lançamento (cancelar, expirada, substituída). */
  closePendingQuestion(
    tenantId: string,
    id: string,
    status: "answered" | "cancelled" | "expired",
  ): Promise<void>;
  recordAiUsage(input: {
    tenantId: string;
    inboundMessageId: string | null;
    usage: readonly AiUsageRecord[];
  }): Promise<void>;
  /** Soma do custo de IA da conversa de uma mensagem (chat de desenvolvimento, `/custo`). */
  sumAiUsageForUser(input: { tenantId: string; userId: string }): Promise<{
    calls: number;
    costUsdMicros: number;
  }>;
}

/**
 * Limpeza do encerramento (RF37.R6): enxerga o prefixo inteiro da empresa, sem depender de o banco
 * ainda citar a chave. Fora do encerramento ninguém usa.
 */
export interface TenantFileArea {
  /** Tudo que existe sob a empresa, inclusive auxiliares, temporários e órfãos. Não segue links. */
  list(tenantId: string): Promise<string[]>;
  /** Remove exatamente um item de `list`. Recusa chave de outra empresa; ausente não é erro. */
  purge(input: { tenantId: string; key: string }): Promise<void>;
}

/** Arquivos gerados pelas exportações (RF29). A chave é `exports/<tenant>/<exportação>.<ext>`. */
export interface ExportFileStore {
  /** Sobrescreve. */
  put(key: string, bytes: Uint8Array): Promise<void>;
  get(key: string): Promise<Uint8Array | null>;
  /** Chave ausente não é erro. */
  delete(key: string): Promise<void>;
}

/** Interpreta a pergunta do usuário em uma consulta estruturada, ou pede esclarecimento (E12a). */
export interface QueryInterpreter {
  interpret(
    input: RepeatableAiCall & {
      text: string;
      units: readonly string[];
      today: BusinessDate;
      onUsage?: (u: AiUsageRecord) => void;
    },
  ): Promise<
    Result<
      { kind: "query"; query: WhatsappQuery } | { kind: "ask"; question: string },
      ErrorOf<"ExtractionInvalid" | "LlmRefused"> | AiCallDenied
    >
  >;
}

/**
 * Classifica itens de nota ou extrato por categoria (E14, DD-48). A IA só escolhe um nome da
 * lista recebida (ou `null` quando não dá para saber); valores, datas e somas nunca passam por
 * ela (RNF13.R3). Falha da IA: quem chama usa `null` para todos os itens.
 */
export interface ItemCategorizer {
  categorize(
    input: RepeatableAiCall & {
      kind: "expense" | "revenue";
      items: readonly { description: string; ncm: string | null }[];
      categories: readonly string[];
      onUsage?: (record: AiUsageRecord) => void;
    },
  ): Promise<Result<readonly (string | null)[], { code: "categorization_failed" } | AiCallDenied>>;
}

/**
 * Sugere qual coluna do arquivo é cada campo (RF35.R2). A IA só mapeia colunas: valores e datas
 * são convertidos pelo sistema. `header` e `sample` são o cabeçalho e as primeiras linhas;
 * `headerRow` volta zerado e quem chama põe a linha certa.
 */
export interface ColumnMapper {
  suggest(input: {
    kind: ImportKind;
    header: readonly string[];
    sample: readonly (readonly string[])[];
    onUsage?: (record: AiUsageRecord) => void;
  }): Promise<Result<ColumnMapping, { code: "mapping_failed" }>>;
}

/** Leituras e registro das consultas do WhatsApp (E12a). */
export interface WhatsappQueryStore {
  periodSums(
    tenantId: string,
    input: { unitIds: readonly string[]; period: Period; excludeSensitive: boolean },
  ): Promise<PeriodSums>;
  myEntries(
    tenantId: string,
    scope: EntryScope,
    query: EntryListQuery,
  ): Promise<{
    rows: readonly MyEntryLine[];
    totals: { count: number; revenueCents: number; expenseCents: number };
  }>;
  /** Valor por chave da dimensão, do maior para o menor e depois por chave. */
  breakdown(
    tenantId: string,
    input: QueryScopeInput & { dimension: QueryDimension; type: EntryKindFilter },
  ): Promise<readonly QueryBreakdownRow[]>;
  /** Total, em centavos, de um item (categoria, fornecedor etc.) no recorte. */
  itemTotal(
    tenantId: string,
    input: QueryScopeInput & {
      dimension: QueryDimension;
      type: EntryKindFilter;
      itemId: string;
    },
  ): Promise<number>;
  monthly(tenantId: string, input: QueryScopeInput): Promise<readonly QueryMonthRow[]>;
  itemPrices(
    tenantId: string,
    input: QueryScopeInput & { words: readonly string[]; limit: number },
  ): Promise<ItemPriceResult>;
  /** Consumo do mês: só o que foi respondido e cobrado. É o que o dono e a equipe veem. */
  countCharged(tenantId: string, month: InstantRange): Promise<number>;
  /**
   * Vagas tomadas no mês, só para decidir se cabe mais uma: as cobradas e as reservadas por
   * relatórios que ainda podem sair. Nunca mostre como consumo.
   */
  countOccupied(tenantId: string, month: InstantRange): Promise<number>;
  /**
   * Admite um relatório na cota, uma empresa por vez: custo de IA, fechamento da pergunta e a
   * entrega pendente, numa transação. Também na retomada, que reaproveita a entrega. A vaga fica
   * reservada enquanto a mensagem estiver em processamento. `false`: cota tomada, nada gravado.
   *
   * O limite, o uso e o mês são lidos aqui, depois da espera pela vez. A consulta conta no mês em
   * que foi admitida (ou admitida de novo), mesmo que a resposta saia depois da virada.
   */
  record(input: {
    id: string;
    tenantId: string;
    userId: string;
    inboundMessageId: string;
    usage: readonly AiUsageRecord[];
    closePendingQuestionId?: string;
    delivery: QueryDelivery & { readonly id: string };
    clock: Pick<Clock, "now">;
  }): Promise<boolean>;
  /**
   * A reserva vira consulta cobrada (RF20.Obs5). O registro da saída já cobra na própria transação;
   * aqui é a retomada de um relatório que saiu. Repetir não cobra de novo.
   */
  charge(tenantId: string, inboundMessageId: string): Promise<void>;
}

/** Quem consulta uma importação: o usuário e o que ele pode. */
export interface ImportViewer {
  readonly userId: string;
  readonly actor: Actor;
}

/** Lote inteiro, para o worker e para a rota decidirem. Não vai para o navegador como está. */
export interface ImportRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly unitId: string;
  readonly kind: ImportKind;
  readonly status: ImportStatus;
  readonly source: ImportSource;
  readonly inboundMessageId: string | null;
  readonly clientRequestId: string | null;
  readonly fileKey: string;
  readonly fileName: string;
  readonly fileSha256: string;
  readonly fileSize: number;
  readonly mapping: ColumnMapping | null;
  readonly mappingSource: ImportMappingSource | null;
  /** Cabeçalho e amostra do arquivo; leva conteúdo, então só para quem vê as linhas. */
  readonly preview: ImportPreview | null;
  readonly rowCount: number;
  readonly importedCount: number;
  readonly duplicateCount: number;
  readonly errorCount: number;
  readonly errorCode: string | null;
  readonly version: number;
  readonly createdBy: string;
  /** Instantes em ISO. */
  readonly createdAt: string;
  readonly confirmedBy: string | null;
  readonly confirmedAt: string | null;
  readonly completedAt: string | null;
  readonly undoneBy: string | null;
  readonly undoneAt: string | null;
}

/** O que a tela recebe do lote. `mapping` vem nulo para quem não vê as linhas. */
export interface ImportSummary
  extends Omit<
    ImportRecord,
    "tenantId" | "inboundMessageId" | "clientRequestId" | "fileKey" | "fileSha256" | "preview"
  > {
  readonly unitName: string;
  readonly createdByName: string;
}

export interface ImportView {
  readonly summary: ImportSummary;
  /** Falso = só contagens: nada de linhas, totais, células nem mapeamento (`canSeeImportRows`). */
  readonly canSeeRows: boolean;
}

export interface NewImport {
  readonly id: string;
  readonly tenantId: string;
  readonly unitId: string;
  readonly kind: ImportKind;
  /** Padrão `analyzing`; o XML pelo painel nasce em `importing` (DD-48). */
  readonly status?: "analyzing" | "importing";
  readonly source: ImportSource;
  readonly inboundMessageId?: string | null;
  readonly clientRequestId?: string | null;
  readonly fileKey: string;
  readonly fileName: string;
  readonly fileSha256: string;
  readonly fileSize: number;
  readonly createdBy: string;
}

/** Linha a guardar na análise. Linha com erro leva só o texto original e o código. */
export type ImportRowDraft =
  | (ImportRowForApply & {
      readonly cells: readonly string[];
      readonly decision: ImportDecision;
      readonly externalId?: string | null;
      /** Conciliação do extrato (RF35.Obs5): o casado, como casou, ou os candidatos. */
      readonly matchEntryId?: string | null;
      readonly matchKind?: ImportMatchKind | null;
      readonly candidateEntryIds?: readonly string[];
    })
  | {
      readonly position: number;
      readonly cells: readonly string[];
      readonly status: "error";
      readonly errorCode: RowErrorCode;
    };

export interface ImportAnalysis {
  /** `version` lida no `claimForAnalysis`: worker atrasado não regrava. */
  readonly expectedVersion: number;
  readonly mapping: ColumnMapping | null;
  readonly mappingSource: ImportMappingSource | null;
  readonly rows: readonly ImportRowDraft[];
  readonly counts: {
    readonly rowCount: number;
    readonly duplicateCount: number;
    readonly errorCount: number;
  };
  /** Código curto (ex.: `mapping_needed`), nunca conteúdo do arquivo. */
  readonly errorCode: string | null;
  readonly preview: ImportPreview | null;
}

export interface ImportRowRecord {
  readonly position: number;
  readonly cells: readonly string[];
  readonly occurredOn: BusinessDate | null;
  readonly description: string;
  readonly amountCents: number | null;
  readonly direction: ImportDirection | null;
  readonly categoryId: string | null;
  readonly categoryName: string | null;
  readonly paymentMethodId: string | null;
  readonly paymentMethodName: string | null;
  readonly salesChannelId: string | null;
  readonly salesChannelName: string | null;
  readonly supplierName: string | null;
  readonly orders: number | null;
  readonly paidOn: BusinessDate | null;
  readonly externalId: string | null;
  readonly status: ImportRowStatus;
  readonly errorCode: RowErrorCode | null;
  readonly decision: ImportDecision;
  readonly flags: readonly EntryFlag[];
  readonly matchEntryId: string | null;
  readonly matchKind: ImportMatchKind | null;
  readonly candidateEntryIds: readonly string[];
}

export interface ImportMonthTotal {
  /** `AAAA-MM` da competência. */
  readonly month: string;
  readonly direction: ImportDirection;
  readonly count: number;
  readonly totalCents: number;
}

/** Duplicata que a pessoa deixou de fora, só com o que se compara. */
export type ImportSkippedDuplicate = Pick<
  ImportRowForApply,
  "position" | "occurredOn" | "amountCents" | "description"
> & { readonly status: "duplicate" };

export type ImportWriteResult =
  | { readonly ok: true; readonly version: number }
  | { readonly ok: false; readonly reason: "not_found" | "stale_version" | "invalid_state" };

/** Decisão da pessoa sobre uma linha; `entryId` só vale para `reconcile`. */
export interface ImportRowChoice {
  readonly decision: ImportDecision;
  readonly entryId?: string;
}

export type ImportDecisionResult =
  | { readonly ok: true; readonly version: number }
  | {
      readonly ok: false;
      readonly reason:
        | "not_found"
        | "invalid_state"
        | "row_has_error"
        /** Não é o casado nem candidato da linha, ou o ator já não pode conciliá-lo. */
        | "invalid_entry"
        /**
         * Já está conciliado com outra linha (do lote ou de importação concluída), ou foi criado
         * por um extrato (um para um).
         */
        | "entry_taken";
    };

export interface ImportAuthorGuard {
  readonly userId: string;
  readonly membershipId: string;
  readonly unitId: string;
  readonly clock: { readonly now: () => Date };
  readonly expected?: Actor;
}

export interface ImportUndoGuard {
  readonly membershipId: string;
  readonly unitId: string;
  readonly sessionId?: string;
  readonly clock: { readonly now: () => Date };
}

export type UndoImportOutcome =
  | { readonly ok: true; readonly removed: number }
  | {
      readonly ok: false;
      readonly code:
        | "not_found"
        | "forbidden"
        | "invalid_state"
        | "undo_window_closed"
        | "import_has_restricted"
        | "conflict";
    };

export interface ImportApplyPrepared {
  readonly changes: readonly { readonly position: number; readonly change: EntryChange }[];
  readonly newSuppliers: readonly { readonly id: string; readonly name: string }[];
  readonly rowErrors: readonly { readonly position: number; readonly errorCode: RowErrorCode }[];
}

export type ImportApplyResult =
  /** Falso: o lote não estava em `importing` (outro worker já gravou); nada foi feito. */
  | { readonly applied: false }
  | { readonly applied: true; readonly importedCount: number; readonly errorCount: number };

/**
 * Lotes de importação (RF35). O adaptador roda cada método numa transação com o tenant.
 *
 * Só `findForActor`, `list`, `existingForDuplicates`, `reconcileCandidates`, `previousFitIds`,
 * `setDecision` (com `reconcile`) e `apply` (na conciliação) aplicam o recorte de quem consulta. Os
 * demais recebem o lote já autorizado: a rota chama `findForActor` antes (e exige `canSeeRows`
 * para linhas, totais, decisão, mapeamento e confirmação).
 */
export interface ImportRepo {
  /**
   * Repetição pela chave de tentativa ou pela mensagem propaga o 23505 com o nome do índice
   * (`imports_client_request_unique`, `imports_inbound_message_unique`).
   */
  create(input: NewImport, inboundWrite?: InboundWrite): Promise<ImportRecord>;
  findByClientRequest(
    tenantId: string,
    userId: string,
    clientRequestId: string,
  ): Promise<ImportRecord | null>;
  findByInboundMessage(tenantId: string, inboundMessageId: string): Promise<ImportRecord | null>;
  /**
   * Lote inteiro (chave do arquivo e sha). SEM recorte de unidade nem de folha: só depois de
   * `findForActor` ter devolvido este lote para o ator.
   */
  findRecord(tenantId: string, importId: string): Promise<ImportRecord | null>;
  /** Lançamentos gravados pelo lote, inclusive os da lixeira. */
  countEntries(tenantId: string, importId: string): Promise<number>;
  /** Nulo: não existe, é de outra empresa ou de unidade fora do acesso. */
  findForActor(
    tenantId: string,
    importId: string,
    viewer: ImportViewer,
  ): Promise<ImportView | null>;
  /** Do mais novo para o mais velho. `cursor` é o `nextCursor` anterior. */
  list(
    tenantId: string,
    viewer: ImportViewer,
    cursor?: string | null,
    limit?: number,
  ): Promise<{ items: ImportView[]; nextCursor: string | null }>;
  /** O lote, se ainda está em `analyzing`; senão nulo (o job não tem o que fazer). */
  claimForAnalysis(tenantId: string, importId: string): Promise<ImportRecord | null>;
  /**
   * O lote em `importing` e as linhas a gravar; senão nulo. `skippedDuplicates` não são gravadas:
   * servem à conferência de duplicidade (`lateDuplicates`).
   */
  claimForApply(
    tenantId: string,
    importId: string,
  ): Promise<{
    record: ImportRecord;
    rows: ImportRowForApply[];
    skippedDuplicates: ImportSkippedDuplicate[];
  } | null>;
  /** Substitui as linhas e passa a `awaiting_confirmation`; falso se o lote já andou. */
  saveAnalysis(
    tenantId: string,
    importId: string,
    analysis: ImportAnalysis,
    guard?: ImportAuthorGuard,
  ): Promise<boolean>;
  /** Verificação leve com relógio injetado antes de ler o arquivo ou chamar IA. */
  checkWritable?(tenantId: string, guard: ImportAuthorGuard): Promise<boolean>;
  /**
   * Mapeamento da pessoa: volta a `analyzing` (quem chama enfileira a análise). Planilha,
   * relatório de vendas e extrato CSV (DD-50); XML e extrato OFX (sem colunas) dão
   * `invalid_state`.
   */
  setMapping(
    tenantId: string,
    importId: string,
    change: {
      readonly mapping: ColumnMapping;
      readonly kind?: "spreadsheet_entries" | "sales_report" | "bank_statement";
    },
    expectedVersion: number,
  ): Promise<ImportWriteResult>;
  setDecision(
    tenantId: string,
    importId: string,
    position: number,
    choice: ImportRowChoice,
    viewer: ImportViewer,
  ): Promise<ImportDecisionResult>;
  /**
   * Passa a `importing` (quem chama enfileira a gravação). Sem mapeamento: `invalid_state`,
   * menos o extrato OFX.
   */
  confirm(
    tenantId: string,
    importId: string,
    expectedVersion: number,
    userId: string,
  ): Promise<ImportWriteResult>;
  /** Só as linhas com `decision = import`, somadas no banco. */
  monthlyTotals(tenantId: string, importId: string): Promise<ImportMonthTotal[]>;
  rows(
    tenantId: string,
    importId: string,
    page: {
      readonly status?: ImportRowStatus;
      /** Última posição já entregue. */
      readonly cursor?: number | null;
      readonly limit: number;
    },
  ): Promise<{ rows: ImportRowRecord[]; nextCursor: number | null }>;
  /** Lançamentos ativos da unidade no período, só os que o ator vê (RF35.Obs2), sem teto. */
  existingForDuplicates(
    tenantId: string,
    viewer: ImportViewer,
    unitId: string,
    from: BusinessDate,
    to: BusinessDate,
    /** Os lançamentos deste lote não contam (retentativa da gravação). */
    excludeImportId?: string,
  ): Promise<
    { entryId: string; occurredOn: BusinessDate; amountCents: number; description: string }[]
  >;
  /**
   * Lançamentos da unidade, no recorte do ator, que a linha do extrato pode ser (RF35.Obs5):
   * ativos, com pagamento (ou competência) no período, ainda não conciliados e não criados por
   * outro extrato. Receita compara pelo líquido, despesa pelo valor.
   */
  reconcileCandidates(
    tenantId: string,
    viewer: ImportViewer,
    unitId: string,
    from: BusinessDate,
    to: BusinessDate,
  ): Promise<ReconcileCandidate[]>;
  /**
   * FITIDs da lista já presentes em importação concluída da unidade, com o lançamento (criado ou
   * conciliado) ainda ativo e visível para o ator (a folha não é revelada a quem não a vê).
   */
  previousFitIds(
    tenantId: string,
    viewer: ImportViewer,
    unitId: string,
    fitIds: readonly string[],
  ): Promise<Set<string>>;
  /**
   * Outro lote do mesmo arquivo, em qualquer unidade da empresa: concluído (e não desfeito), ou
   * ainda por confirmar ou gravando. Para o aviso, lido na hora. O concluído vence. Não mostre o
   * id sem conferir com `findForActor`.
   */
  previousSameFile(
    tenantId: string,
    sha256: string,
    excludeImportId?: string,
  ): Promise<{
    id: string;
    unitId: string;
    status: "completed" | "awaiting_confirmation" | "importing";
    completedAt: string | null;
  } | null>;
  /**
   * Grava fornecedores, lançamentos e versões e conclui o lote, tudo numa transação com o lote
   * travado. Posição já gravada, pulada ou com erro é ignorada. `rowErrors` são as linhas que o
   * domínio recusou na gravação. Toda posição a gravar tem de vir em `changes` ou em
   * `rowErrors`; faltando alguma, lança erro e nada é gravado. Para o XML (sem linhas), chamar com listas vazias conclui o lote
   * contando os lançamentos que já têm `import_id`.
   *
   * Linhas conciliadas são conferidas de novo, com o lançamento travado: a que já não vale é
   * solta (`skip`, sem casamento) e a próxima com diferença põe VALOR_A_REVISAR. Havendo linha
   * conciliada, `reconciliation` (quem confirma) é obrigatório.
   */
  apply(
    tenantId: string,
    importId: string,
    changes: readonly { readonly position: number; readonly change: EntryChange }[],
    newSuppliers: readonly { readonly id: string; readonly name: string }[],
    rowErrors?: readonly { readonly position: number; readonly errorCode: RowErrorCode }[],
    reconciliation?: { readonly viewer: ImportViewer; readonly at: Date },
    guard?: ImportAuthorGuard,
  ): Promise<ImportApplyResult>;
  /**
   * Aplica o lote travando assinatura, vínculo, unidade e lote na mesma transação e relendo
   * catálogo, linhas e duplicidades com a autoridade atual antes de preparar e gravar.
   */
  applyAuthorized?(input: {
    readonly tenantId: string;
    readonly importId: string;
    readonly guard: ImportAuthorGuard;
    readonly prepare: (ctx: {
      readonly record: ImportRecord;
      readonly rows: readonly ImportRowForApply[];
      readonly skippedDuplicates: readonly ImportSkippedDuplicate[];
      readonly catalog: CatalogSnapshot;
      readonly existing: readonly {
        readonly entryId: string;
        readonly occurredOn: BusinessDate;
        readonly amountCents: number;
        readonly description: string;
      }[];
      readonly actor: Actor;
      readonly at: Date;
    }) => ImportApplyPrepared;
    readonly afterEffect?: () => Promise<void>;
  }): Promise<ImportApplyResult>;
  /**
   * Caminho técnico comprovado para concluir um lote `nfe_xml` cujos lançamentos já foram
   * confirmados no banco, inclusive após bloqueio posterior da conta. `false` se não há entradas.
   */
  completeSavedNfe?(tenantId: string, importId: string): Promise<boolean>;
  /** Desfazer atômico (RF35.Obs1): lê, valida folha/conta/sessão, atualiza e marca `undone` juntos. */
  undo?(input: {
    readonly tenantId: string;
    readonly importId: string;
    readonly viewer: ImportViewer;
    readonly now: Date;
    readonly guard?: ImportUndoGuard;
  }): Promise<UndoImportOutcome>;
  /**
   * Os lançamentos ativos criados pelo lote (`reconciled: false`, para a lixeira) e os
   * conciliados em que o lote pôs VALOR_A_REVISAR e o sinal continua (`reconciled: true`: só se
   * tira o sinal, nunca se exclui). `categoryIsSensitive` falha fechado.
   */
  entriesForUndo(
    tenantId: string,
    importId: string,
  ): Promise<{ entry: Entry; categoryIsSensitive: boolean; reconciled: boolean }[]>;
  /** `completed` para `undone`. Chame depois de mandar os lançamentos para a lixeira. */
  markUndone(tenantId: string, importId: string, userId: string): Promise<boolean>;
  /**
   * Só se o lote está em `from`, a situação do job que falhou. `code` é curto, nunca conteúdo do
   * arquivo.
   */
  markFailed(
    tenantId: string,
    importId: string,
    code: string,
    from: "analyzing" | "importing",
    expectedVersion?: number,
  ): Promise<boolean>;
}
