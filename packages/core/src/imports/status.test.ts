import { describe, expect, it } from "vitest";
import { canTransition } from "./status";
import {
  IMPORT_DECISIONS,
  IMPORT_KINDS,
  IMPORT_MATCH_KINDS,
  IMPORT_MAX_ROWS,
  IMPORT_ROW_STATUSES,
  IMPORT_STATUSES,
  type ImportStatus,
  UNDO_WINDOW_DAYS,
} from "./types";

const ALLOWED: Record<ImportStatus, readonly ImportStatus[]> = {
  analyzing: ["awaiting_confirmation", "failed"],
  awaiting_confirmation: ["analyzing", "importing"],
  importing: ["completed", "failed"],
  completed: ["undone"],
  failed: [],
  undone: [],
};

describe("situações da importação (RF35)", () => {
  it.each(
    IMPORT_STATUSES.flatMap((from) =>
      IMPORT_STATUSES.map((to) => [from, to, ALLOWED[from].includes(to)] as const),
    ),
  )("de %s para %s: %s", (from, to, allowed) => {
    expect(canTransition(from, to)).toBe(allowed);
  });

  it("os valores são os do RF35 e da DD-48", () => {
    expect(IMPORT_KINDS).toEqual([
      "spreadsheet_entries",
      "bank_statement",
      "sales_report",
      "nfe_xml",
    ]);
    expect(IMPORT_STATUSES).toEqual([
      "analyzing",
      "awaiting_confirmation",
      "importing",
      "completed",
      "failed",
      "undone",
    ]);
    expect(IMPORT_ROW_STATUSES).toEqual(["ok", "duplicate", "error"]);
    expect(IMPORT_DECISIONS).toEqual(["import", "skip", "reconcile"]);
    expect(IMPORT_MATCH_KINDS).toEqual(["exact", "near"]);
    expect(IMPORT_MAX_ROWS).toBe(5000);
    expect(UNDO_WINDOW_DAYS).toBe(30);
  });
});
