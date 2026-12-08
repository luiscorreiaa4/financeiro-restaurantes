import type { ImportStatus } from "./types";

/** Passagens permitidas entre as situações do lote (RF35). */
const TRANSITIONS: Record<ImportStatus, readonly ImportStatus[]> = {
  analyzing: ["awaiting_confirmation", "failed"],
  // Voltar a `analyzing`: a pessoa corrigiu o mapeamento das colunas.
  awaiting_confirmation: ["analyzing", "importing"],
  importing: ["completed", "failed"],
  completed: ["undone"],
  failed: [],
  undone: [],
};

export function canTransition(from: ImportStatus, to: ImportStatus): boolean {
  return TRANSITIONS[from].includes(to);
}
