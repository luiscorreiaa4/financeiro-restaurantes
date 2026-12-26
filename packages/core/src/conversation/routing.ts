import {
  type Command,
  parseCommand,
  parseSummaryShortcut,
  type SummaryShortcutPeriod,
} from "./commands";
import type { SenderResolution } from "./sender";

/** Para que serve uma mensagem que enviamos. Só `confirmation` aceita correção por reply. */
export const OUTBOUND_PURPOSES = ["confirmation", "question", "help", "notice", "report"] as const;
export type OutboundPurpose = (typeof OUTBOUND_PURPOSES)[number];

/** Mensagem nossa que o usuário citou ao responder (`context.message_id` do webhook). */
export interface ReplyTarget {
  readonly outboundMessageId: string;
  /** Mensagem do usuário que originou a nossa resposta. */
  readonly inboundMessageId: string | null;
  readonly purpose: OutboundPurpose;
}

export type Route =
  /** Telefone sem cadastro ativo: resposta padrão, sem IA e sem expor dados. */
  | { readonly kind: "unknown_sender" }
  /** Sticker, vídeo, documento, texto vazio…: pedimos texto, áudio ou foto. */
  | { readonly kind: "unsupported" }
  | {
      readonly kind: "command";
      readonly command: Command;
      readonly replyTarget: ReplyTarget | null;
    }
  /** Atalho de resumo ("resumo de hoje"): consulta sem IA (E12a). */
  | {
      readonly kind: "summary_shortcut";
      readonly period: SummaryShortcutPeriod;
      readonly all: boolean;
    }
  /** Resposta a uma confirmação nossa: corrige aquele lançamento. */
  | { readonly kind: "correction"; readonly target: ReplyTarget }
  /** Há pergunta nossa em aberto para este usuário. */
  | { readonly kind: "pending_answer" }
  | { readonly kind: "extract" };

export interface RouteInput {
  readonly resolution: SenderResolution;
  readonly message: {
    readonly type: "text" | "audio" | "image" | "document" | "unsupported";
    readonly text: string | null;
  };
  /** A mensagem citada é nossa? Nulo se não citou nada ou citou algo que não conhecemos. */
  readonly replyTarget: ReplyTarget | null;
  readonly hasPendingQuestion: boolean;
}

/**
 * Decide o ramo da mensagem sem chamar IA. Ordem (plano do canal, E5): remetente → tipo →
 * comando → resposta a uma confirmação → resposta a pergunta pendente → extração.
 * Resposta a uma mensagem nossa que não é confirmação (ajuda, aviso) não é correção.
 */
export function decideRoute(input: RouteInput): Route {
  if (input.resolution.kind === "unknown") return { kind: "unknown_sender" };
  return routeKnownSender(input);
}

/**
 * Citando uma confirmação, esta mensagem corrige ou desfaz os lançamentos dela (RF17.R1,
 * RF18.R2)? Só para isso a confirmação feita a outra pessoa pode escolher a empresa. Sai da
 * mesma precedência de `decideRoute`, antes de se conhecer o remetente.
 */
export function changesCitedEntries(message: RouteInput["message"]): boolean {
  const route = routeKnownSender({
    message,
    replyTarget: { outboundMessageId: "", inboundMessageId: null, purpose: "confirmation" },
    hasPendingQuestion: false,
  });
  return route.kind === "correction" || (route.kind === "command" && route.command === "undo");
}

function routeKnownSender(input: Omit<RouteInput, "resolution">): Route {
  const { message, replyTarget, hasPendingQuestion } = input;

  if (message.type === "unsupported") return { kind: "unsupported" };
  // Documento (XML de NF-e, planilha, extrato) não é resposta a pergunta nem correção: o fluxo
  // dele valida o tipo e a permissão por conta própria (DD-48).
  if (message.type === "document") return { kind: "extract" };
  const text = message.type === "text" ? (message.text ?? "") : null;
  if (text !== null && text.trim() === "") return { kind: "unsupported" };

  if (text !== null) {
    const command = parseCommand(text);
    if (command !== null) return { kind: "command", command, replyTarget };
    const shortcut = parseSummaryShortcut(text);
    if (shortcut !== null) return { kind: "summary_shortcut", ...shortcut };
  }
  if (replyTarget?.purpose === "confirmation") {
    // Foto é um comprovante novo (RF14), mesmo citando: a correção é texto ou áudio (RF17).
    if (message.type === "image") return { kind: "extract" };
    return { kind: "correction", target: replyTarget };
  }
  if (hasPendingQuestion) return { kind: "pending_answer" };
  return { kind: "extract" };
}
