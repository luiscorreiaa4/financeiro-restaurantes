import {
  availableChoices,
  buildChoice,
  type ChoiceDraft,
  ChoiceDraftSchema,
  type ChoiceReceiptTexts,
  type ChoiceStore,
  type EntryStore,
  type PendingQuestionRecord,
  parseChoiceAnswer,
} from "@app/core";
import {
  CHOICE_FAILED_TEXT,
  CHOICE_INVALID_TEXT,
  CHOICE_SAVED_TEXT,
  CHOICE_SUPERSEDED_TEXT,
  companySwitchedText,
  onlyOneCompanyText,
  onlyOneUnitText,
  QUESTION_BEFORE_SWITCH,
  STALE_UNITS_TEXT,
  unitSwitchedInText,
  unitSwitchedText,
} from "./messages";
import type { ChoicePlace, RouteContext, RouteHandlers } from "./route-inbound";

/** A lista numerada vale pelo mesmo tempo da pergunta de volta (RF15.R3). */
const CHOICE_TTL_MS = 24 * 60 * 60 * 1000;

export interface SwitchHandlersDeps {
  readonly choices: ChoiceStore;
  readonly store: Pick<EntryStore, "closePendingQuestion" | "closeUnsentQuestion" | "hasOutbound">;
  readonly clock: { now(): Date };
  /** UUID v7. */
  readonly newId: () => string;
}

export interface SwitchHandlers extends Pick<RouteHandlers, "switchUnit" | "switchTenant"> {
  /**
   * Trata a resposta (o número) a uma pergunta `choice`, sem chamar a IA. "unseen": a lista saiu
   * depois de a pessoa mandar o número, que segue como mensagem nova.
   */
  answerChoice(
    context: RouteContext,
    pending: PendingQuestionRecord,
  ): Promise<"unseen" | undefined>;
}

/** Tudo o que a confirmação pode dizer; o envio escolhe uma pelo estado daquele momento. */
function receiptTexts(
  target: ChoiceDraft["target"],
  label: string,
  tenantName: string,
): ChoiceReceiptTexts {
  const chosen = target === "unit" ? unitSwitchedText(label) : companySwitchedText(label);
  return {
    chosen,
    scoped: target === "unit" ? unitSwitchedInText(label, tenantName) : chosen,
    superseded: CHOICE_SUPERSEDED_TEXT,
    saved: CHOICE_SAVED_TEXT,
    fallback: STALE_UNITS_TEXT,
  };
}

/**
 * `trocar unidade`, `trocar empresa` e a resposta à lista numerada (RF19, DE-25). A escolha
 * mora no vínculo; aqui só se monta a lista, se lê o número e se chama o `ChoiceStore`.
 */
export function createSwitchHandlers(deps: SwitchHandlersDeps): SwitchHandlers {
  const { choices, clock } = deps;

  /** Lista sem nenhuma opção que ainda valha: não deixa a conversa presa nela. */
  async function abandon(context: RouteContext, questionId: string): Promise<void> {
    await deps.store.closePendingQuestion(context.sender.tenantId, questionId, "cancelled");
    await context.conclude(CHOICE_FAILED_TEXT);
  }

  /** Retentativa da própria lista: a numeração salva, só com o que continua disponível. */
  async function resendList(
    context: RouteContext,
    target: ChoiceDraft["target"],
  ): Promise<boolean> {
    const retry = context.account.choiceDelivery;
    if (!retry) return false;
    if (
      retry !== "complete" &&
      retry.target === target &&
      !(await context.replyChoices(retry.questionId, target, retry.options))
    )
      await abandon(context, retry.questionId);
    return true;
  }

  async function openList(
    context: RouteContext,
    target: ChoiceDraft["target"],
    items: readonly ChoicePlace[],
  ): Promise<void> {
    const { draft, text } = buildChoice(target, items);
    const id = deps.newId();
    const opened = await choices.open({
      tenantId: context.sender.tenantId,
      userId: context.sender.userId,
      inboundMessageId: context.message.id,
      id,
      draft,
      question: text,
      expiresAt: new Date(clock.now().getTime() + CHOICE_TTL_MS),
    });
    // Há pergunta que ainda vale: de lançamento ou consulta, mesmo ainda por entregar, ou de
    // mensagem mais nova. A troca espera, e o aviso fica gravado para não se repetir.
    if (opened === false) return context.conclude(QUESTION_BEFORE_SWITCH);
    if (!(await context.replyChoices(id, target, draft.options))) await abandon(context, id);
  }

  return {
    async switchUnit(context) {
      if (await resendList(context, "unit")) return;
      const units = await context.placesNow("unit");
      if (!units) return context.refuse();
      if (units.length <= 1) {
        const only = units[0]?.label ?? context.sender.tenantName;
        await context.conclude(onlyOneUnitText(only), units[0] ? { unitIds: [units[0].id] } : {});
        return;
      }
      await openList(context, "unit", units);
    },

    async switchTenant(context) {
      if (await resendList(context, "tenant")) return;
      const companies = await context.placesNow("tenant");
      if (!companies) return context.refuse();
      if (companies.length <= 1) {
        await context.conclude(onlyOneCompanyText(context.sender.tenantName));
        return;
      }
      await openList(context, "tenant", companies);
    },

    async answerChoice(context, pending): Promise<"unseen" | undefined> {
      const { tenantId, userId, tenantName } = context.sender;
      // Número só vale para lista que chegou: sem o envio, a pessoa não viu as opções.
      // Nem a que saiu depois de a pessoa mandar o número (só chega aqui com outro consumidor).
      if (
        !pending.delivered ||
        !(await deps.store.hasOutbound(tenantId, pending.inboundMessageId, "question"))
      ) {
        // Cancela só se ainda não saiu: outro consumidor pode tê-la entregue agora.
        if (!(await deps.store.closeUnsentQuestion(tenantId, pending.id))) return "unseen";
        await context.conclude(CHOICE_FAILED_TEXT);
        return;
      }
      const parsed = ChoiceDraftSchema.safeParse(pending.draft);
      // Rascunho fora do formato: não deixa a conversa presa nesta pergunta.
      if (!parsed.success) {
        await abandon(context, pending.id);
        return;
      }
      const draft = parsed.data;
      const places = await context.placesNow(draft.target);
      if (!places) {
        await context.refuse();
        return;
      }
      // Só vale o que continua acessível, com o número que cada opção tinha na lista enviada.
      const options = availableChoices(draft.options, places);
      const answer = parseChoiceAnswer({ ...draft, options }, context.message.text ?? "");
      if (answer.kind === "invalid") {
        if (
          !(await context.replyChoices(
            pending.id,
            draft.target,
            draft.options,
            CHOICE_INVALID_TEXT,
          ))
        )
          await abandon(context, pending.id);
        return;
      }
      const texts = receiptTexts(draft.target, answer.label, tenantName);
      const done = await choices.apply({
        tenantId,
        userId,
        questionId: pending.id,
        target: draft.target,
        chosenId: answer.id,
        now: clock.now(),
        receipt: { inboundMessageId: context.message.id, label: answer.label, texts },
      });
      // Com a escolha gravada, o recibo já existe: `conclude` só o entrega e fecha a pergunta.
      await context.conclude(done ? texts.chosen : CHOICE_FAILED_TEXT);
    },
  };
}

export interface PendingAnswerRouterDeps {
  readonly store: Pick<
    EntryStore,
    "findOpenPendingQuestion" | "closePendingQuestion" | "hasOutbound"
  >;
  readonly clock: { now(): Date };
  readonly answerChoice: SwitchHandlers["answerChoice"];
  /** Resposta a pergunta de esclarecimento: o caminho da IA (RF15). */
  readonly fallback: RouteHandlers["pendingAnswer"];
  /** Mensagem nova de lançamento (texto, áudio ou foto) com a lista aberta: segue para a extração. */
  readonly extract: RouteHandlers["extract"];
}

/** A resposta à lista numerada é só o número de uma opção. */
const isNumberAnswer = (context: RouteContext): boolean =>
  context.message.type === "text" &&
  /^\d+$/.test((context.message.text ?? "").trim().replace(/\.$/, "").trim());

/** Separa a resposta à lista numerada (sem IA) da resposta a um esclarecimento (com IA). */
export function createPendingAnswerRouter(
  deps: PendingAnswerRouterDeps,
): RouteHandlers["pendingAnswer"] {
  return async (context) => {
    const pending = await deps.store.findOpenPendingQuestion({
      tenantId: context.sender.tenantId,
      userId: context.sender.userId,
      now: deps.clock.now(),
      answerableBy: context.message.id,
    });
    if (pending?.kind === "choice") {
      // Saiu depois de a pessoa mandar esta mensagem (outro consumidor a entregou no caminho): a
      // lista fica, e o texto segue como novo.
      const { tenantId } = context.sender;
      if (
        !pending.delivered &&
        (await deps.store.hasOutbound(tenantId, pending.inboundMessageId, "question"))
      )
        return deps.extract(context);
      if (isNumberAnswer(context)) {
        if ((await deps.answerChoice(context, pending)) === "unseen") return deps.extract(context);
        return;
      }
      // DN-09. A extração decide se há uma nova escrita. Consulta e recusa preservam a lista.
      return deps.extract({ ...context, displacedChoiceId: pending.id });
    }
    return deps.fallback(context);
  };
}
