export const SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Folga entre o relógio da Meta, o do banco e o da aplicação. Além dela o instante é futuro. */
const CLOCK_SKEW_MS = 5 * 60 * 1000;

/**
 * Tipos de `messages[]` que só existem por ação da pessoa. `unsupported` é conteúdo dela que a API
 * não entrega (enquete, por exemplo). Fora da lista (`system`, `request_welcome`, tipo novo) não
 * prova que ela escreveu: não abre janela.
 */
const USER_MESSAGE_TYPES: ReadonlySet<string> = new Set([
  "text",
  "audio",
  "image",
  "video",
  "document",
  "sticker",
  "location",
  "contacts",
  "interactive",
  "button",
  "order",
  "reaction",
  "unsupported",
]);

/**
 * Quando a pessoa mandou a mensagem, pelo evento da Meta (`timestamp` em segundos). Webhook
 * atrasado não adianta o instante, e ele nunca passa da chegada. Nulo se o evento não prova a ação
 * dela: tipo técnico, instante ausente, inválido ou no futuro.
 */
export function userMessageSentAt(
  event: { readonly type: string | null; readonly timestamp: string | null },
  receivedAt: Date,
): Date | null {
  if (event.type === null || !USER_MESSAGE_TYPES.has(event.type)) return null;
  if (event.timestamp === null || !/^\d{1,11}$/.test(event.timestamp)) return null;
  const sent = Number(event.timestamp) * 1000;
  if (sent > receivedAt.getTime() + CLOCK_SKEW_MS) return null;
  return new Date(Math.min(sent, receivedAt.getTime()));
}

/**
 * Janela de conversa do WhatsApp: texto livre só até 24 horas depois da última mensagem da pessoa
 * (RF11.R10, RF15.R3). Sem instante comprovado, está fechada.
 */
export function isWithinServiceWindow(lastSentAt: Date | null, now: Date): boolean {
  if (lastSentAt === null) return false;
  const age = now.getTime() - lastSentAt.getTime();
  return age >= -CLOCK_SKEW_MS && age < SERVICE_WINDOW_MS;
}
