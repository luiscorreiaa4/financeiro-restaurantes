import type { DiscardedQuestion } from "@app/core";
import type { DeliveredNotice } from "@app/db";
import { DISCARDED_UNNAMED_TEXT, discardedText } from "../entries/messages";
import { CHOICE_APPLIED_TEXT, CHOICE_DISCARDED_TEXT } from "./messages";

/** O aviso "Deixei de lado…" (RF15.R6): o texto devido e todos os que valem como ele. */
export function discardNoticeTexts({ kind, descriptions, applied }: DiscardedQuestion): {
  named: string;
  texts: string[];
} {
  if (kind === "choice") {
    const named = applied ? CHOICE_APPLIED_TEXT : CHOICE_DISCARDED_TEXT;
    return { named, texts: [named] };
  }
  const named = discardedText(descriptions);
  return { named, texts: [named, DISCARDED_UNNAMED_TEXT] };
}

/**
 * Tudo o que a pessoa recebeu desta mensagem foi o aviso do que ela tirou de cena. Ele não diz nada
 * sobre a mensagem em si, então não dispensa o aviso de falha (RF19.R4).
 */
export function onlyDiscardNotice({ discarded, sent }: DeliveredNotice): boolean {
  // A escolha pode ter sido gravada depois do aviso: valem as duas frases.
  const texts = [true, false].flatMap(
    (applied) => discardNoticeTexts({ ...discarded, applied }).texts,
  );
  return (
    sent.length > 0 &&
    sent.every(({ purpose, text }) => purpose === "notice" && texts.includes(text))
  );
}
