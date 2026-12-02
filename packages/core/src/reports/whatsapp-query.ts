import { z } from "zod";
import { type CatalogSnapshot, type CatalogUnit, normalizeName } from "../entry/catalog";
import { type Actor, can } from "../permissions/permissions";
import { type QueryPeriodRef, QueryPeriodRefSchema } from "./query-period";

/** Unidade citada numa consulta pelo WhatsApp (E12a). */
export type QueryUnitRef = { kind: "current" } | { kind: "all" } | { kind: "named"; name: string };

const QueryUnitRefSchema = z.union([
  z.object({ kind: z.literal("current") }).strict(),
  z.object({ kind: z.literal("all") }).strict(),
  z.object({ kind: z.literal("named"), name: z.string().trim().min(1).max(80) }).strict(),
]);

/** Rótulo da consulta que soma todas as unidades de acesso (E12a). `[PROVISÓRIO – P08]` */
export const ALL_UNITS_LABEL = "todas as unidades";

export type WhatsappQuery = {
  query: "summary" | "my_entries";
  period: QueryPeriodRef;
  unit: QueryUnitRef;
};

export const WhatsappQuerySchema = z
  .object({
    query: z.enum(["summary", "my_entries"]),
    period: QueryPeriodRefSchema,
    unit: QueryUnitRefSchema,
  })
  .strict();

export type QueryUnits =
  | { kind: "ok"; unitIds: readonly string[]; label: string }
  | { kind: "not_found" }
  | { kind: "ambiguous"; options: readonly string[] };

const matchesKey = (unit: CatalogUnit, key: string) =>
  normalizeName(unit.name) === key || unit.aliases.some((alias) => normalizeName(alias) === key);

/**
 * Unidades de uma consulta. Só entram as de acesso (ativas ou não); uma unidade da empresa fora do
 * acesso é tratada como nome desconhecido, para nunca revelar que existe.
 */
export function resolveQueryUnits(input: {
  ref: QueryUnitRef;
  catalog: CatalogSnapshot;
  currentUnitId: string | null;
  accessibleIds: readonly string[];
}): QueryUnits {
  const { ref, catalog, currentUnitId, accessibleIds } = input;
  const accessible = catalog.units.filter((unit) => accessibleIds.includes(unit.id));
  const one = (unit: CatalogUnit): QueryUnits => ({
    kind: "ok",
    unitIds: [unit.id],
    label: unit.name,
  });

  if (ref.kind === "all") {
    const [only] = accessible;
    if (accessible.length === 0) return { kind: "not_found" };
    if (accessible.length === 1 && only) return one(only);
    return { kind: "ok", unitIds: accessible.map((unit) => unit.id), label: ALL_UNITS_LABEL };
  }

  if (ref.kind === "current") {
    const current = accessible.find((unit) => unit.id === currentUnitId);
    const chosen = current ?? accessible.find((unit) => unit.status === "active");
    return chosen ? one(chosen) : { kind: "not_found" };
  }

  const key = normalizeName(ref.name);
  const found = accessible.filter((unit) => matchesKey(unit, key));
  const [first] = found;
  if (!first) return { kind: "not_found" };
  if (found.length > 1) return { kind: "ambiguous", options: found.map((unit) => unit.name) };
  return one(first);
}

export type QueryAccess = { kind: "allowed"; canSeePayroll: boolean } | { kind: "denied" };

/** Permissão da consulta: o resumo exige `report:whatsapp` em cada unidade; "meus lançamentos" não. */
export function whatsappQueryAccess(
  actor: Actor,
  query: WhatsappQuery["query"],
  unitIds: readonly string[],
): QueryAccess {
  // Lista vazia nunca vira "sem filtro": falha fechado.
  if (unitIds.length === 0) return { kind: "denied" };
  if (
    query === "summary" &&
    !unitIds.every((unitId) => can(actor, "report:whatsapp", { unitId }))
  ) {
    return { kind: "denied" };
  }
  return {
    kind: "allowed",
    canSeePayroll: can(actor, "entry:view", { categoryIsSensitive: true, isOwnEntry: true }),
  };
}
