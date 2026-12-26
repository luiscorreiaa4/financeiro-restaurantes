import {
  accessibleUnitIds,
  availableChoices,
  type ChoiceDraft,
  type ChoiceReceipt,
  type ChoiceTarget,
  type ClaimedInboundMessage,
  can,
  choiceText,
  type DeliveryRequest,
  type DeliveryState,
  decideRoute,
  evaluateRateLimit,
  type InboundAccountDecision,
  type InboundRefusal,
  type InboundSenderRepo,
  isWithinServiceWindow,
  type MessageSender,
  normalizeBrazilianPhone,
  type OutboundPurpose,
  type QueryDelivery,
  type ReplyTarget,
  readScopeKey,
  resolveSender,
  type SenderDirectory,
  type SenderMembership,
  sameReadScope,
  senderToActor,
  type TenantConversationRepo,
  type UsageGuardStore,
  type UsageLimits,
} from "@app/core";
import { InboundChangeCommitted, InboundWriteDenied } from "@app/db";
import type { JobLogger } from "../../infra/logger";
import { DISCARDED_UNNAMED_TEXT } from "../entries/messages";
import { decideInboundAccount, resolveInboundSender } from "./account-decision";
import { discardNoticeTexts } from "./discard-notice";
import {
  AMBIGUOUS_PLACE_TEXT,
  CHANGE_RECEIPT,
  helpText,
  LATE_REPLY_TEXT,
  NOTHING_TO_CANCEL_TEXT,
  NOTHING_TO_UNDO_TEXT,
  QUESTION_BEFORE_SWITCH,
  RATE_LIMITED_TEXT,
  refusalText,
  remainderText,
  STALE_UNITS_TEXT,
  supportText,
  UNSUPPORTED_TYPE_TEXT,
  unknownSenderText,
} from "./messages";
import { InboundDeliveryError, type RouteInbound } from "./process-inbound";

export interface ChoicePlace {
  readonly id: string;
  readonly label: string;
}

/** Remetente já identificado, com o que os ramos precisam para agir. */
export interface RouteContext {
  readonly message: ClaimedInboundMessage;
  readonly account: InboundAccountDecision;
  /** A lista só é descartada se o novo registro for confirmado na mesma transação. */
  readonly displacedChoiceId?: string;
  refuse(): Promise<void>;
  revalidateRead(): Promise<boolean>;
  /**
   * A conta e o vínculo ainda permitem baixar e guardar a mídia desta mensagem? Relê agora. Se
   * não, a pessoa é avisada. Não autoriza IA: para isso, `aiAllowed`.
   */
  mediaAllowed(): Promise<boolean>;
  /**
   * Esta mensagem ainda pode ir para a IA? Texto digitado sempre pode: a consulta vale em somente
   * leitura e a escrita é recusada na gravação (DD-55). Vindo de mídia, exige escrita permitida
   * agora. É a última espera antes da chamada: monte tudo antes e não ponha `await` entre as duas.
   * Negada, a pessoa já foi avisada e quem chama só encerra. `beforeRefusal` grava, antes do
   * aviso, o uso de IA que já aconteceu; também roda, uma vez, se uma leitura cair, e o erro sobe.
   */
  aiAllowed(beforeRefusal?: () => Promise<void>): Promise<boolean>;
  /** A pergunta desta mensagem não vai sair: se nunca saiu, deixa de aceitar resposta. */
  discardUnsentQuestion(): Promise<void>;
  /** A preferência da lista já foi gravada: não dá mais para dizer que a troca foi descartada. */
  choiceApplied(questionId: string): Promise<boolean>;
  /**
   * Entrega o aviso do que esta mensagem tirou de cena ao ser gravada, se ainda não saiu. Chame
   * depois de gravar; nas retomadas o próprio roteador o entrega. Não lança: a falha não impede a
   * confirmação nem a pergunta, e o job repete no fim por causa dela.
   */
  noticeDiscarded(): Promise<void>;
  /**
   * Unidades ativas de acesso ou empresas que o canal pode mostrar, lidas agora e em ordem de
   * nome. Nulo se o recorte não pôde ser confirmado.
   */
  placesNow(target: ChoiceTarget): Promise<readonly ChoicePlace[] | null>;
  /**
   * Envia a lista numerada só com o que continua disponível, no número original. `false` se não
   * sobrou opção. Sem recorte confirmado, sai a recusa neutra. Lista que outro consumidor já
   * encerrou não sai.
   */
  replyChoices(
    questionId: string,
    target: ChoiceTarget,
    options: ChoiceDraft["options"],
    intro?: string,
  ): Promise<boolean>;
  readonly sender: SenderMembership;
  readonly defaultUnitId: string | null;
  /** Unidades acessíveis na chegada e agora, apenas para o destino de escrita. */
  readonly businessUnitIds?: readonly string[];
  /** Unidades de acesso já inativas na chegada: citá-las só gera o aviso (RF04.CA03). */
  readonly inactiveUnitIds?: readonly string[];
  /**
   * Encerra sem alteração: guarda o desfecho e só então avisa. A retentativa entrega o mesmo
   * aviso, sem decidir de novo. `sourceId` é o lote cujo conteúdo o texto pode mostrar.
   */
  conclude(
    text: string,
    options?: { sourceId?: string; authorText?: string; unitIds?: readonly string[] },
  ): Promise<void>;
  /** Em mais de um restaurante ativo, a confirmação da E7 cita o nome do restaurante. */
  readonly tenantCount: number;
  /** Unidade citada no texto da mensagem, quando ela decidiu o destino (RF11.R5, DE-25). */
  readonly citedUnitId: string | null;
  /** Vínculos ativos do telefone, na ordem de escolha (para `trocar empresa`). */
  readonly activeMemberships: readonly SenderMembership[];
  /**
   * Devolve o id da mensagem enviada (para guardar na confirmação) ou nulo se não houve envio.
   * Só a ajuda sai sem reler o acesso: os demais textos podem levar dado da empresa.
   */
  reply(text: string, purpose: OutboundPurpose): Promise<string | null>;
  /**
   * Resposta de uma alteração já gravada, que mostra o lote de `sourceId`. Se a pessoa deixou de
   * poder ver esse lote, sai o recibo sem conteúdo; se perdeu a empresa, nada sai.
   */
  replyChange(
    operation: "InboundUndo" | "InboundEdit",
    text: string,
    sourceId: string,
  ): Promise<void>;
  /**
   * Marca a mensagem como lida e mostra "digitando" enquanto processa (RF11.Obs3). Melhor esforço:
   * falha aqui nunca derruba o processamento.
   */
  ack(): Promise<void>;
}

/**
 * Ramos que dependem de lançamentos ou de IA. A E5 só decide *qual* ramo e entrega a mensagem
 * a ele; as E6 e E7 trocam os padrões por implementações reais.
 */
export interface RouteHandlers {
  /** `target` é a confirmação citada quando o usuário respondeu a ela com "desfazer" (RF18.R2). */
  undo(context: RouteContext, target: ReplyTarget | null): Promise<void>;
  cancel(context: RouteContext): Promise<void>;
  correction(context: RouteContext, target: ReplyTarget): Promise<void>;
  pendingAnswer(context: RouteContext): Promise<void>;
  extract(context: RouteContext): Promise<void>;
  /** `trocar unidade` (RF19): abre a lista numerada das unidades de acesso. */
  switchUnit(context: RouteContext): Promise<void>;
  /** `trocar empresa` (RF19): abre a lista numerada dos restaurantes do telefone. */
  switchTenant(context: RouteContext): Promise<void>;
  /** Atalho `resumo hoje|semana|mês [geral]` (RF20): consulta sem IA. */
  summaryShortcut(
    context: RouteContext,
    input: { period: "today" | "this_week" | "this_month"; all: boolean },
  ): Promise<void>;
  /** Entrega de uma consulta já calculada: sem IA, sem cota e sob o acesso atual. */
  resumeQuery(context: RouteContext, delivery: QueryDelivery): Promise<void>;
}

/** Falha ao enviar a resposta: sobe para o pg-boss retentar. Só o nome vai para o banco. */
export class SendFailedError extends Error {
  constructor() {
    super("falha ao enviar a resposta");
    this.name = "SendFailedError";
  }
}

/** O acesso ou a pergunta mudou a cada tentativa: nada saiu, e o job repete. */
export class DeliveryChangedError extends Error {
  constructor() {
    super("o estado mudou a cada tentativa de envio");
    this.name = "DeliveryChangedError";
  }
}

/** A mensagem já pertence a outro restaurante: nunca deveria acontecer, não adianta insistir. */
export class SenderConflictError extends Error {
  constructor() {
    super("a mensagem já foi atribuída a outro restaurante");
    this.name = "SenderConflictError";
  }
}

/** Padrões da E5: undo responde o provisório; os demais ainda não fazem nada (E6 e E7). */
export function defaultHandlers(logger: JobLogger): RouteHandlers {
  const notYet = (branch: string) => async (context: RouteContext) => {
    logger.info(
      { inboundMessageId: context.message.id, branch },
      "ramo ainda não implementado, mensagem sem resposta",
    );
  };
  return {
    undo: async (context) => {
      await context.conclude(NOTHING_TO_UNDO_TEXT);
    },
    cancel: async (context) => {
      await context.conclude(NOTHING_TO_CANCEL_TEXT);
    },
    correction: (context) => notYet("correction")(context),
    pendingAnswer: notYet("pending_answer"),
    extract: notYet("extract"),
    switchUnit: notYet("switch_unit"),
    switchTenant: notYet("switch_tenant"),
    summaryShortcut: notYet("summary_shortcut"),
    resumeQuery: notYet("resume_query"),
  };
}

export interface RouteInboundDeps {
  readonly directory: SenderDirectory;
  readonly senderRepo: InboundSenderRepo;
  readonly conversation: TenantConversationRepo;
  readonly sender: MessageSender;
  readonly clock: { now(): Date };
  readonly handlers: RouteHandlers;
  readonly supportContact: string | undefined;
  readonly logger: JobLogger;
  /** Limites de uso (RF21). Sem isto não há limite (testes unitários antigos). */
  readonly usageGuard?: { readonly store: UsageGuardStore; readonly limits: UsageLimits };
}

/**
 * O que autoriza uma saída. `neutral` só para texto sem dado da empresa. Nos demais casos o que
 * conferir na leitura final, que é a última espera antes do transporte.
 */
type DeliveryGuard =
  | "neutral"
  | (Pick<DeliveryRequest, "question" | "sourceId" | "companyIds"> & {
      /** O texto sai do estado final, e não do recorte de quando foi preparado. */
      readonly anyScope?: boolean;
      /** Lista que já tinha escolha gravada quando a pessoa respondeu: continua valendo. */
      readonly wasApplied?: boolean;
    });
type Delivery =
  | { readonly sent: string }
  /** `empty`: pelo estado final não há o que dizer. */
  | { readonly withheld: "window" | "access" | "question" | "empty" };

/** Quantas vezes uma pergunta é reavaliada quando algo muda junto do envio. */
const MAX_DELIVERY_ATTEMPTS = 3;

/** Destinos que a troca pode citar, no estado da leitura final e em ordem de nome. */
function placesIn(state: DeliveryState, target: ChoiceTarget): ChoicePlace[] {
  const places =
    target === "unit"
      ? activeUnits(state.sender)
      : state.companies
          .filter((company) => company.readable)
          .map(({ membership }) => ({ id: membership.tenantId, label: membership.tenantName }));
  return byLabel(places);
}
function activeUnits(sender: SenderMembership): ChoicePlace[] {
  const accessible = accessibleUnitIds(sender);
  return sender.tenantUnits
    .filter((unit) => unit.status === "active" && accessible.includes(unit.id))
    .map((unit) => ({ id: unit.id, label: unit.name }));
}
const byLabel = (places: readonly ChoicePlace[]) =>
  places.toSorted((a, b) => a.label.localeCompare(b.label, "pt-BR"));

/** O recibo sai do estado final: acesso ao destino e preferência em vigor (DE-26, RF37). */
function choiceReceiptText(
  { target, chosenId, label, texts }: ChoiceReceipt,
  state: DeliveryState,
): string {
  const place = placesIn(state, target).find(({ id }) => id === chosenId);
  if (!place) return texts.fallback;
  const preferred = resolveSender(state.companies.map((company) => company.membership));
  const next = preferred.kind === "known" ? preferred.sender.tenantId : null;
  if ((target === "unit" ? state.sender.defaultUnitId : next) !== chosenId) return texts.superseded;
  if (place.label !== label) return texts.saved;
  return target === "unit" && next !== state.sender.tenantId ? texts.scoped : texts.chosen;
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/**
 * Roteamento da E5: descobre quem escreveu (telefone → usuário → tenant), registra o opt-in e
 * escolhe o ramo (`decideRoute`) **antes de gastar IA**. Número desconhecido e comandos são
 * respondidos aqui. Erros sobem para o worker retentar; o texto da mensagem nunca vai para o log.
 */
export function createRouteInbound(deps: RouteInboundDeps): RouteInbound {
  /** `holdFailure` guarda a falha de uma entrega que não pode impedir as outras. */
  const routeMessage = async (
    message: Parameters<RouteInbound>[0],
    holdFailure: (error: unknown) => void,
  ): Promise<void> => {
    const phone = message.waId === null ? null : normalizeBrazilianPhone(message.waId);
    const candidates = phone?.ok ? phone.value.lookupCandidates : [];
    // Resposta sempre para o formato aceito no envio (com o 9º dígito).
    const to = phone?.ok ? phone.value.e164 : message.waId === null ? null : `+${message.waId}`;

    const resolve = () =>
      resolveInboundSender(deps.directory, deps.conversation, message, candidates);
    const resolution = await resolve();
    /** Lida na hora do envio: o que foi preparado pode esperar a retentativa (RF11.R10). */
    const windowGate = async () => {
      // Número de outro país não tem forma canônica, mas também é respondido (RF11.R8).
      const numbers = candidates.length > 0 || !message.waId ? candidates : [message.waId];
      const last = await deps.senderRepo.lastUserMessageAt(numbers, deps.clock.now());
      // O prazo é conferido no instante do envio, depois de qualquer espera.
      return () => isWithinServiceWindow(last, deps.clock.now());
    };
    /**
     * Único ponto de saída de texto livre. A ordem é a garantia: janela, conferência final do
     * acesso e, dali até o transporte, nada mais é esperado. Não ponha `await` entre as duas.
     */
    const send = async (
      text: string | ((state: DeliveryState) => string | null),
      purpose: OutboundPurpose,
      from: SenderMembership | null,
      guard: DeliveryGuard,
    ): Promise<Delivery> => {
      const tenantId = from?.tenantId ?? null;
      if (to === null) {
        deps.logger.warn({ inboundMessageId: message.id }, "mensagem sem remetente, sem resposta");
        return { withheld: "window" };
      }
      const windowOpen = await windowGate();
      let body: string | null;
      if (guard === "neutral" || from === null) {
        // Texto que depende do estado final nunca sai sem ele.
        if (guard !== "neutral" || typeof text !== "string") return { withheld: "access" };
        body = text;
      } else {
        const { anyScope, wasApplied, ...request } = guard;
        const state = await deps.conversation.confirmDelivery({
          ...request,
          sender: from,
          messageId: message.id,
          phoneCandidates: candidates,
          clock: deps.clock,
        });
        const question = state?.question;
        if (
          question &&
          (!question.open ||
            (question.applied && !wasApplied) ||
            (question.needsWrite && !state.canWrite) ||
            (guard.question === "own" && question.sent))
        )
          return { withheld: "question" };
        if (!state || !(anyScope ? state.active : state.canRead)) return { withheld: "access" };
        body = typeof text === "string" ? text : text(state);
        if (body === null) return { withheld: "empty" };
      }
      // Fora da janela só modelo aprovado, que ainda não existe.
      if (!windowOpen()) {
        if (tenantId !== null) await deps.conversation.markQueryUnanswered(tenantId, message.id);
        deps.logger.info({ inboundMessageId: message.id }, "fora da janela de conversa, sem envio");
        return { withheld: "window" };
      }
      const result = await deps.sender.sendText({
        to,
        text: body,
        replyTo: message.waMessageId,
        trace: { tenantId, inboundMessageId: message.id, purpose },
      });
      if (!result.ok) throw new SendFailedError();
      return { sent: result.value.waMessageId };
    };

    if (resolution.kind === "unknown") {
      deps.logger.info(
        { inboundMessageId: message.id, route: "unknown_sender" },
        "mensagem roteada",
      );
      // A fila pode ter caído depois de criar o lote: quem perdeu o acesso não o retoma.
      await deps.conversation.closeUnattributable(message);
      if (await deps.senderRepo.blockUnresolved(message.id)) {
        try {
          await send(unknownSenderText(deps.supportContact), "notice", null, "neutral");
        } catch {
          throw new InboundDeliveryError("InboundUnknown");
        }
      }
      return;
    }

    /** Terminal e neutra: não cita empresa nem leva `tenant_id`, com ou sem destino fixado. */
    const refuseAmbiguous = async () => {
      deps.logger.info(
        { inboundMessageId: message.id, route: "ambiguous_place" },
        "mensagem roteada",
      );
      if (await deps.senderRepo.blockUnresolved(message.id, "InboundAmbiguous")) {
        try {
          await send(AMBIGUOUS_PLACE_TEXT, "notice", null, "neutral");
        } catch {
          throw new InboundDeliveryError("InboundAmbiguous");
        }
      }
    };
    // Antes de atribuir: nenhuma empresa recebe mensagem, consentimento ou consumo (RF11.R5).
    if (resolution.kind === "ambiguous") return refuseAmbiguous();

    const { sender } = resolution;
    const assigned = await deps.senderRepo.assignSender(message.id, {
      membershipId: sender.membershipId,
      tenantId: sender.tenantId,
      userId: sender.userId,
    });
    if (!assigned) throw new SenderConflictError();
    const account = await decideInboundAccount(message, sender, deps.clock, deps.conversation);
    /** O mesmo vínculo como está agora, com a decisão da conta. Nulo se deixou de valer. */
    const refresh = async () => {
      const current = await resolve();
      if (current.kind !== "known" || current.sender.membershipId !== sender.membershipId)
        return null;
      const decision = await decideInboundAccount(
        message,
        current.sender,
        deps.clock,
        deps.conversation,
      );
      return { current, decision };
    };
    const refreshAccount = async () => {
      const now = await refresh();
      return now && sameReadScope(sender, now.current.sender) ? now.decision : null;
    };
    const revalidateRead = async () => {
      if ((await refreshAccount())?.canRead === true) return true;
      // Quem perde a leitura no meio do caminho não recebe a consulta, e ela não conta.
      await deps.conversation.markQueryUnanswered(sender.tenantId, message.id);
      return false;
    };
    const placesOf = async (
      current: Extract<typeof resolution, { kind: "known" }>,
      target: ChoiceTarget,
    ): Promise<ChoicePlace[]> => {
      if (target === "unit") return byLabel(activeUnits(current.sender));
      const places: ChoicePlace[] = [];
      const names = new Map(current.activeMemberships.map((m) => [m.tenantId, m.tenantName]));
      for (const [id, label] of names)
        if (await deps.conversation.canReadCompany(id, deps.clock)) places.push({ id, label });
      return byLabel(places);
    };
    const placesNow = async (target: ChoiceTarget) => {
      const now = await refresh();
      return now?.decision.canRead ? placesOf(now.current, target) : null;
    };
    const discardUnsent = (blockedBy?: InboundRefusal) =>
      deps.conversation.discardUnsentQuestion({
        ...(blockedBy ? { blockedBy } : {}),
        tenantId: sender.tenantId,
        userId: sender.userId,
        messageId: message.id,
      });
    const companiesOf = (current: Extract<typeof resolution, { kind: "known" }>) =>
      current.activeMemberships.map((membership) => membership.tenantId);
    const deliverCorrectionNotice = async () => {
      const now = await refresh();
      if (!now) return;
      const { current, decision } = now;
      const receipt = decision.choiceReceipt;
      if (!receipt?.delivered) {
        if (!decision.canRead) return;
        const notice = sameReadScope(sender, current.sender) && decision.correctionNotice;
        if (!receipt && !notice) return;
        let delivery: Delivery;
        try {
          delivery = receipt
            ? // A escolha confere o próprio destino; os demais avisos exigem o mesmo recorte.
              await send((state) => choiceReceiptText(receipt, state), "notice", current.sender, {
                anyScope: true,
                companyIds: companiesOf(current),
              })
            : await send(notice || "", "notice", sender, {
                sourceId: decision.correctionSourceId ?? null,
              });
        } catch {
          throw new InboundDeliveryError("CorrectionDelivery");
        }
        // Sem envio a lista não fecha: a confirmação continua sem ter saído (DE-26).
        if (!("sent" in delivery)) return;
      }
      // Só depois do envio (DE-26). Se falhar aqui, a retentativa apenas fecha.
      if (receipt)
        await deps.conversation.closeAnsweredChoice({
          tenantId: sender.tenantId,
          userId: sender.userId,
          questionId: receipt.questionId,
          messageId: message.id,
        });
    };
    const refuse = async (code: InboundRefusal = account.refusal ?? "InboundBlocked") => {
      const text = refusalText(code, message.type === "audio");
      if (await deps.conversation.prepareRefusal(sender.tenantId, message.id, code, text)) {
        try {
          await send(text, "notice", sender, "neutral");
        } catch {
          throw new InboundDeliveryError(code);
        }
      }
    };
    const receipt = async (operation: "InboundUndo" | "InboundEdit") => {
      if (!account.canRead) return;
      if (await deps.conversation.hasNotice(sender.tenantId, message.id)) return;
      if (!(await revalidateRead())) return;
      try {
        await send(CHANGE_RECEIPT[operation], "notice", sender, {});
      } catch {
        throw new InboundDeliveryError(operation);
      }
    };
    // Avisa no máximo uma vez por hora; as demais mensagens barradas ficam sem resposta.
    const warnedRecently = async () =>
      to !== null &&
      (await deps.usageGuard?.store.hasRecentNotice({
        tenantId: sender.tenantId,
        toWaId: to.replace(/^\+/, ""),
        text: RATE_LIMITED_TEXT,
        since: new Date(deps.clock.now().getTime() - HOUR_MS),
      })) === true;
    const deliverRateLimit = async (notify: boolean) => {
      if (!notify || (await deps.conversation.hasNotice(sender.tenantId, message.id))) return;
      if (await warnedRecently()) return;
      try {
        await send(RATE_LIMITED_TEXT, "notice", sender, "neutral");
      } catch {
        throw new InboundDeliveryError("InboundLimited");
      }
    };
    /**
     * Saída única do "Deixei de lado…" (RF15.R6), na primeira vez e em toda retomada. O texto sai do
     * que foi gravado com o descarte, então é sempre o mesmo e `hasNotice` o reconhece.
     */
    const noticeDiscarded = async () => {
      try {
        const { tenantId, userId } = sender;
        const discarded = await deps.conversation.discardedQuestion({
          tenantId,
          userId,
          messageId: message.id,
        });
        if (!discarded) return;
        const { kind, scope } = discarded;
        const { named, texts } = discardNoticeTexts(discarded);
        if (await deps.conversation.hasNotice(tenantId, message.id, texts)) return;
        const now = await refresh();
        if (!now) return;
        // As descrições podem ser de folha: só saem no recorte de quando foram descartadas, que pode
        // ser de outra execução. Mudou, a pessoa fica sabendo do descarte sem o conteúdo.
        await send(
          (state) =>
            kind === "choice" || (state.canRead && readScopeKey(state.sender) === scope)
              ? named
              : DISCARDED_UNNAMED_TEXT,
          "notice",
          now.current.sender,
          { anyScope: true },
        );
      } catch (error) {
        holdFailure(error);
      }
    };
    // Já atribuída: é uma retomada, e a gravação anterior pode dever o aviso. Vem antes de qualquer
    // ramo, porque vários terminam sem passar pelo tratador (pergunta própria, recusa, recibo).
    if (message.routedMembershipId) await noticeDiscarded();
    if (account.rateLimit) return deliverRateLimit(account.rateLimit.notify);
    if (message.processingCode === "InboundUndo" || message.processingCode === "InboundEdit")
      return receipt(message.processingCode);
    if (account.noticePending) return refuse();
    if (account.correctionNotice !== undefined) return deliverCorrectionNotice();
    // Atribuída antes de a ambiguidade ser recusada: o que já tem resultado só é entregue.
    if (resolution.ambiguous && !account.committed && !account.question) return refuseAmbiguous();
    /** Nada chegou à pessoa e a pergunta se foi: o silêncio não serve (RF19.R4). Sem IA. */
    const lateReply = async () => {
      await deps.conversation.prepareCorrectionNotice({
        tenantId: sender.tenantId,
        userId: sender.userId,
        messageId: message.id,
        sourceId: null,
        text: LATE_REPLY_TEXT,
      });
      return deliverCorrectionNotice();
    };
    /** O que foi gravado continua; o que faltava completar foi recusado. */
    const announceRemainder = async (code: InboundRefusal | null) => {
      const audio = message.type === "audio";
      const text = remainderText(code, audio);
      // Sem motivo, vale o aviso do restante já saído com qualquer motivo; outro assunto não conta.
      const same = code
        ? text
        : ([null, "InboundTrial", "InboundBlocked", "InboundUnknown"] as const).map((why) =>
            remainderText(why, audio),
          );
      if (await deps.conversation.hasNotice(sender.tenantId, message.id, same)) return;
      try {
        await send(text, "notice", sender, "neutral");
      } catch {
        // Há lançamento gravado: a falha definitiva não pode dizer que nada foi registrado.
        throw new InboundDeliveryError("ConfirmationDelivery");
      }
    };
    /** O lote desta execução já foi gravado, tenha a confirmação saído ou não. */
    let recorded = false;
    /**
     * Saída única de pergunta, na primeira vez e na retomada: relê conta, acesso e rascunho. O
     * impedimento descarta o rascunho de lançamento na própria leitura; a pergunta de consulta
     * continua valendo em somente leitura. O que mudar até o envio volta ao começo, e o estado
     * relido leva ao desfecho certo.
     */
    const deliverQuestion = async (text: string | null): Promise<string | null> => {
      for (let attempt = 0; attempt < MAX_DELIVERY_ATTEMPTS; attempt++) {
        const now = await refresh();
        const decision = now?.decision;
        if (decision?.question === "blocked" && decision.blockedBy) {
          if (decision.savedEntries) await announceRemainder(decision.blockedBy);
          else await refuse(decision.blockedBy);
          return null;
        }
        if (decision?.noticePending) {
          await refuse(decision.refusal ?? "InboundBlocked");
          return null;
        }
        const saved = recorded || !!account.savedEntries || !!decision?.savedEntries;
        if (!now || !decision?.canRead || !sameReadScope(sender, now.current.sender)) {
          if (!account.committed && !saved) await refuse("InboundBlocked");
          else {
            await discardUnsent(saved ? "InboundBlocked" : undefined);
            // Há lançamento gravado: nunca dizer que nada foi registrado.
            if (saved) await announceRemainder("InboundBlocked");
          }
          return null;
        }
        if (decision.question === "superseded") {
          await announceRemainder(null);
          return null;
        }
        // Venceu ou foi substituída antes de sair: sem lançamento gravado, o silêncio não serve.
        if (decision.question === "unanswered") {
          if (!decision.savedEntries) await lateReply();
          return null;
        }
        const body = text ?? decision.openQuestion?.text;
        if (decision.question === "closed" || decision.openQuestion?.sent || !body) return null;
        const delivery = await send(body, "question", sender, { question: "own" });
        if ("sent" in delivery) return delivery.sent;
        if (delivery.withheld === "window") return null;
      }
      throw new DeliveryChangedError();
    };
    /**
     * A pergunta desta mensagem só é entregue, nunca reinterpretada. O estado é relido junto do
     * envio: se venceu ou fechou no caminho, o desfecho é terminal.
     */
    const resumeOwnQuestion = async () => {
      if (!account.canRead || (account.refusal && message.type !== "text")) return refuse();
      await deliverQuestion(null);
    };
    // A pergunta desta mensagem já saiu de cena: interpretar de novo repetiria. Se nada chegou à
    // pessoa, o silêncio não serve (RF19.R4): sai um aviso durável, sem IA.
    if (!account.committed && account.question === "closed") return;
    if (!account.committed && account.question === "unanswered") {
      return lateReply();
    }
    if (account.committed && !account.canRead) {
      // A resposta que não saiu morre aqui: não conta na cota (RF20.Obs5).
      await deps.conversation.markQueryUnanswered(sender.tenantId, message.id);
      // Lista gravada que nunca saiu: a pessoa recebe o aviso neutro e a lista é descartada.
      if (account.choiceDelivery && account.choiceDelivery !== "complete")
        await refuse("InboundBlocked");
      // O rascunho do que faltou nunca foi perguntado: não pode esperar o acesso voltar.
      else {
        await discardUnsent();
        if (account.savedEntries && account.question === "blocked" && account.blockedBy)
          await announceRemainder(account.blockedBy);
      }
      return;
    }
    if (account.choiceDelivery === "complete") return;
    if (account.canRead)
      await deps.conversation.recordOptIn({
        tenantId: sender.tenantId,
        userId: sender.userId,
        inboundMessageId: message.id,
      });

    // Antes do limite de uso: entregar o que já foi preparado não consome cota.
    if (!account.committed && account.question === "open") return resumeOwnQuestion();

    if (deps.usageGuard && !account.committed) {
      const now = deps.clock.now();
      const counts = await deps.usageGuard.store.countMessages({
        tenantId: sender.tenantId,
        userId: sender.userId,
        userSince: new Date(now.getTime() - HOUR_MS),
        tenantSince: new Date(now.getTime() - DAY_MS),
      });
      const decision = evaluateRateLimit(counts, deps.usageGuard.limits);
      if (decision.kind === "limited") {
        deps.logger.warn(
          { inboundMessageId: message.id, tenantId: sender.tenantId, scope: decision.scope },
          "limite de uso excedido",
        );
        const notify = !(await warnedRecently());
        await deps.conversation.prepareRateLimit({
          tenantId: sender.tenantId,
          userId: sender.userId,
          messageId: message.id,
          notify,
        });
        return deliverRateLimit(notify);
      }
    }

    if (!account.committed && account.refusal && message.type !== "text") return refuse();
    const replyTarget =
      message.replyToWaMessageId === null
        ? null
        : await deps.conversation.findReplyTarget(sender.tenantId, message.replyToWaMessageId);
    // Quem já tem efeito gravado só retoma a entrega: não responde pergunta aberta depois.
    const hasPendingQuestion =
      !account.committed &&
      (await deps.conversation.hasPendingQuestion({
        tenantId: sender.tenantId,
        userId: sender.userId,
        messageId: message.id,
        now: deps.clock.now(),
      }));

    const route = decideRoute({ resolution, message, replyTarget, hasPendingQuestion });
    deps.logger.info(
      { inboundMessageId: message.id, tenantId: sender.tenantId, route: route.kind },
      "mensagem roteada",
    );

    /** A mídia não segue. Com lançamento já gravado resta só entregar: nunca dizer que foi recusado. */
    const refuseMedia = async (decision: InboundAccountDecision | undefined) => {
      if (!account.savedEntries && !decision?.savedEntries)
        await refuse(decision?.refusal ?? "InboundBlocked");
    };
    const unimpeded = (decision: InboundAccountDecision | undefined) =>
      !!decision?.canRead && !decision.refusal && !decision.noticePending;

    const context: RouteContext = {
      account,
      refuse,
      revalidateRead,
      async mediaAllowed() {
        const decision = (await refresh())?.decision;
        const saved = !!account.savedEntries || !!decision?.savedEntries;
        if (unimpeded(decision) || (saved && decision?.canRead)) return true;
        await refuseMedia(decision);
        return false;
      },
      async aiAllowed(beforeRefusal) {
        if (message.type === "text") return true;
        let decision: InboundAccountDecision | undefined;
        try {
          // O impedimento gravado na chegada só está aqui; a conta e o vínculo de agora, na leitura
          // única que vem por último.
          decision = (await refresh())?.decision;
          if (unimpeded(decision)) {
            const state = await deps.conversation.confirmDelivery({
              sender,
              messageId: message.id,
              phoneCandidates: candidates,
              clock: deps.clock,
            });
            if (state?.canWrite) return true;
            // Mudou entre as duas: relê o motivo, que decide o texto do aviso.
            decision = (await refresh())?.decision;
          }
        } catch (error) {
          // Sem resposta não há recusa nem aviso, mas a IA já paga é medida (RNF08.R1).
          try {
            await beforeRefusal?.();
          } catch {
            // Falha secundária: lançada na hora ou na promessa, não esconde o erro da leitura.
          }
          throw error;
        }
        await beforeRefusal?.();
        await refuseMedia(decision);
        return false;
      },
      discardUnsentQuestion: () => discardUnsent(),
      choiceApplied: (questionId) => deps.conversation.choiceApplied(sender.tenantId, questionId),
      placesNow,
      noticeDiscarded,
      async replyChoices(questionId, target, saved, intro) {
        // Só a lista reapresentada pode já ter escolha gravada, com a confirmação a caminho.
        const wasApplied =
          intro !== undefined &&
          (await deps.conversation.choiceApplied(sender.tenantId, questionId));
        const now = await refresh();
        const delivery: Delivery = now?.decision.canRead
          ? await send(
              (state) => {
                const options = availableChoices(saved, placesIn(state, target));
                if (options.length === 0) return null;
                const list = choiceText(target, options);
                return intro ? `${intro}\n\n${list}` : list;
              },
              "question",
              now.current.sender,
              {
                anyScope: true,
                wasApplied,
                question: { id: questionId },
                ...(target === "tenant" ? { companyIds: companiesOf(now.current) } : {}),
              },
            )
          : { withheld: "access" };
        if (!("withheld" in delivery)) return true;
        if (delivery.withheld === "empty") return false;
        // Vale também na retentativa: a recusa descarta a lista que a pessoa nunca viu. A que
        // outro consumidor já encerrou não pede resposta.
        if (
          delivery.withheld === "access" &&
          (await deps.conversation.questionOpen(sender.tenantId, questionId))
        )
          await refuse("InboundBlocked");
        return true;
      },
      message,
      sender,
      defaultUnitId: resolution.defaultUnitId,
      businessUnitIds: resolution.businessUnitIds,
      inactiveUnitIds: resolution.inactiveUnitIds,
      async conclude(text, options) {
        await deps.conversation.prepareCorrectionNotice({
          tenantId: sender.tenantId,
          userId: sender.userId,
          messageId: message.id,
          sourceId: options?.sourceId ?? null,
          ...(options?.authorText ? { authorText: options.authorText } : {}),
          ...(options?.unitIds
            ? { unitGuard: { unitIds: options.unitIds, fallbackText: STALE_UNITS_TEXT } }
            : {}),
          text,
        });
        await deliverCorrectionNotice();
      },
      tenantCount: resolution.tenantCount,
      citedUnitId: resolution.citedUnitId,
      activeMemberships: resolution.activeMemberships,
      async reply(text, purpose) {
        if (purpose === "question") return deliverQuestion(text);
        if (purpose === "confirmation") recorded = true;
        const lost = async () => {
          if (!account.committed && purpose === "report") await refuse("InboundBlocked");
          return null;
        };
        // Guardado por padrão: um aviso novo não depende de alguém lembrar de marcá-lo.
        const guarded = purpose !== "help";
        if (guarded && !(await revalidateRead())) return lost();
        let delivery: Delivery;
        try {
          delivery = await send(text, purpose, sender, guarded ? {} : "neutral");
        } catch (error) {
          if (purpose === "confirmation") throw new InboundDeliveryError("ConfirmationDelivery");
          throw error;
        }
        if ("sent" in delivery) return delivery.sent;
        if (delivery.withheld !== "access") return null;
        // Perdeu o acesso depois da releitura: a consulta não conta, como em `revalidateRead`.
        await deps.conversation.markQueryUnanswered(sender.tenantId, message.id);
        return lost();
      },
      async replyChange(operation, text, sourceId) {
        try {
          // Uma leitura só decide entre o conteúdo e o recibo: negar não abre outra espera.
          await send(
            (state) => (state.canRead ? text : CHANGE_RECEIPT[operation]),
            "notice",
            sender,
            {
              anyScope: true,
              sourceId,
            },
          );
        } catch {
          throw new InboundDeliveryError(operation);
        }
      },
      async ack() {
        try {
          await deps.sender.markAsRead(message.waMessageId);
          await deps.sender.showTyping(message.waMessageId);
        } catch {
          // Melhor esforço (RF11.Obs3): o processamento segue sem o "lida" e o "digitando".
        }
      },
    };

    // Antes de qualquer ramo: a resposta curta de uma consulta não pode virar lançamento.
    if (account.queryDelivery) {
      return deps.handlers.resumeQuery(context, account.queryDelivery);
    }
    if (
      !account.canRead &&
      !(route.kind === "command" && (route.command === "support" || route.command === "help"))
    )
      return refuse();
    if (
      account.refusal &&
      (route.kind === "correction" || (route.kind === "command" && route.command === "undo"))
    )
      return refuse();
    if (
      hasPendingQuestion &&
      !account.choiceDelivery &&
      route.kind === "command" &&
      (route.command === "switch_unit" || route.command === "switch_tenant")
    ) {
      await context.conclude(QUESTION_BEFORE_SWITCH);
      return;
    }
    const dispatch = async () => {
      switch (route.kind) {
        case "unknown_sender":
          // Só ocorre com remetente desconhecido, tratado acima; mantém o switch exaustivo.
          return;
        case "unsupported":
          await context.reply(UNSUPPORTED_TYPE_TEXT, "notice");
          return;
        case "command":
          switch (route.command) {
            case "help":
              await context.reply(
                helpText(deps.supportContact, {
                  canQueryReports: can(senderToActor(sender), "report:whatsapp"),
                }),
                "help",
              );
              return;
            case "support":
              await context.reply(supportText(deps.supportContact), "help");
              return;
            case "cancel":
              return deps.handlers.cancel(context);
            case "undo":
              return deps.handlers.undo(context, route.replyTarget);
            case "switch_unit":
              return deps.handlers.switchUnit(context);
            case "switch_tenant":
              return deps.handlers.switchTenant(context);
          }
          return;
        case "summary_shortcut":
          await context.ack();
          return deps.handlers.summaryShortcut(context, {
            period: route.period,
            all: route.all,
          });
        case "correction":
          await context.ack();
          return deps.handlers.correction(context, route.target);
        case "pending_answer":
          await context.ack();
          return deps.handlers.pendingAnswer(context);
        case "extract":
          await context.ack();
          return deps.handlers.extract(context);
      }
    };
    try {
      await dispatch();
      // Retomada de lote gravado: o rascunho que faltava pode ter caído por impedimento.
      if (account.savedEntries) {
        const decision = (await refresh())?.decision;
        if (decision?.question === "blocked" && decision.blockedBy)
          await announceRemainder(decision.blockedBy);
        else if (decision?.question === "superseded") await announceRemainder(null);
      }
    } catch (error) {
      if (error instanceof InboundChangeCommitted) return receipt(error.operation);
      if (!(error instanceof InboundWriteDenied)) throw error;
      await refuse(error.code);
    }
  };
  return async (message) => {
    const held: unknown[] = [];
    await routeMessage(message, (error) => held.push(error));
    // O resto já saiu: o job repete só pelo que faltou.
    if (held.length > 0) throw held[0];
  };
}
