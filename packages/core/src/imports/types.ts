/** Tipos de importação (RF35.R1, DD-48). */
export const IMPORT_KINDS = [
  "spreadsheet_entries",
  "bank_statement",
  "sales_report",
  "nfe_xml",
] as const;
export type ImportKind = (typeof IMPORT_KINDS)[number];

/** Situações do lote (RF35). As passagens permitidas estão em `canTransition`. */
export const IMPORT_STATUSES = [
  "analyzing",
  "awaiting_confirmation",
  "importing",
  "completed",
  "failed",
  "undone",
] as const;
export type ImportStatus = (typeof IMPORT_STATUSES)[number];

/** Canal por onde o arquivo chegou. */
export const IMPORT_SOURCES = ["web", "whatsapp"] as const;
export type ImportSource = (typeof IMPORT_SOURCES)[number];

/** Quem definiu o mapeamento das colunas. */
export const IMPORT_MAPPING_SOURCES = ["ai", "user"] as const;
export type ImportMappingSource = (typeof IMPORT_MAPPING_SOURCES)[number];

export const IMPORT_DIRECTIONS = ["revenue", "expense"] as const;
export type ImportDirection = (typeof IMPORT_DIRECTIONS)[number];

export const IMPORT_ROW_STATUSES = ["ok", "duplicate", "error"] as const;
export type ImportRowStatus = (typeof IMPORT_ROW_STATUSES)[number];

/** `reconcile`: a linha do extrato é um lançamento que já existe, e nada é criado (RF35.Obs5). */
export const IMPORT_DECISIONS = ["import", "skip", "reconcile"] as const;
export type ImportDecision = (typeof IMPORT_DECISIONS)[number];

/** Como a linha casou com o lançamento: mesmo valor, ou diferença dentro do limite (P19). */
export const IMPORT_MATCH_KINDS = ["exact", "near"] as const;
export type ImportMatchKind = (typeof IMPORT_MATCH_KINDS)[number];

/** Máximo de linhas de dados por importação. */
export const IMPORT_MAX_ROWS = 5000; // [PROVISÓRIO – P19]

/** Prazo para desfazer, contado de `completed_at` (RF35.Obs1). */
export const UNDO_WINDOW_DAYS = 30;
