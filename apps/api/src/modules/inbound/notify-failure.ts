import {
  type ClaimedInboundMessage,
  type InboundSenderRepo,
  isWithinServiceWindow,
  type MessageSender,
  normalizeBrazilianPhone,
} from "@app/core";
import type { JobLogger } from "../../infra/logger";
import { failureText, IMPORT_FAILURE_TEXT } from "./messages";

/**
 * Aviso de falha definitiva (RF19.R4): depois de todas as tentativas, o usuário é avisado de que a
 * mensagem NÃO foi registrada. A falha nunca é silenciosa. O envio é de melhor esforço: se ele
 * mesmo falhar, só registra no log (sem o conteúdo da mensagem) e a mensagem fica `failed`.
 */
export function createFailureNotifier(deps: {
  sender: MessageSender;
  senderRepo: Pick<InboundSenderRepo, "lastUserMessageAt">;
  clock: { now(): Date };
  /**
   * O que a mensagem já gravou. Com lançamento, fica calado; com importação, não pode dizer que
   * nada foi registrado nem que há lançamento.
   */
  savedEffect: (inboundMessageId: string) => Promise<"entries" | "import" | null>;
  supportContact: string | undefined;
  logger: JobLogger;
}): (message: ClaimedInboundMessage) => Promise<void> {
  return async (message) => {
    if (message.waId === null) return;
    const phone = normalizeBrazilianPhone(message.waId);
    const to = phone.ok ? phone.value.e164 : `+${message.waId}`;
    try {
      const effect = await deps.savedEffect(message.id);
      if (effect === "entries") return;
      const candidates = phone.ok ? phone.value.lookupCandidates : [message.waId];
      // Fora da janela de conversa não há texto livre (RF11.R10).
      const last = await deps.senderRepo.lastUserMessageAt(candidates, deps.clock.now());
      if (!isWithinServiceWindow(last, deps.clock.now())) return;
      const result = await deps.sender.sendText({
        to,
        text: effect === "import" ? IMPORT_FAILURE_TEXT : failureText(deps.supportContact),
        replyTo: message.waMessageId,
        trace: { tenantId: null, inboundMessageId: message.id, purpose: "notice" },
      });
      if (!result.ok) {
        deps.logger.warn({ inboundMessageId: message.id }, "aviso de falha não foi enviado");
      }
    } catch {
      deps.logger.warn({ inboundMessageId: message.id }, "aviso de falha não foi enviado");
    }
  };
}
