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

/** Tipos de consulta pelo WhatsApp: E12a (summary, my_entries) e E12b (os outros seis). */
export const WHATSAPP_QUERY_KINDS = [
  "summary",
  "my_entries",
  "by_category",
  "by_supplier",
  "by_payment_method",
  "by_sales_channel",
  "evolution",
  "item_price",
] as const;
export type WhatsappQueryKind = (typeof WHATSAPP_QUERY_KINDS)[number];

export type QueryDimension = "category" | "supplier" | "payment_method" | "sales_channel";
export type EntryKindFilter = "revenue" | "expense";

type Base = { period: QueryPeriodRef; unit: QueryUnitRef };

export type WhatsappQuery =
  | ({ query: "summary" | "my_entries" } & Base)
  | ({
      query: "by_category" | "by_payment_method";
      item: string | null;
      type: EntryKindFilter | null;
    } & Base)
  | ({ query: "by_supplier" | "by_sales_channel"; item: string | null } & Base)
  | ({ query: "evolution" } & Base)
  | ({ query: "item_price"; item: string } & Base);

/** Item citado numa linha só: espaços e quebras de linha viram um espaço (não abre linha na resposta). */
const ItemSchema = z
  .string()
  .overwrite((text) => text.replace(/\s+/g, " ").trim())
  .min(1)
  .max(80);
const baseShape = { period: QueryPeriodRefSchema, unit: QueryUnitRefSchema };

/** Schema de cada tipo, sem `query`: usado como entrada das ferramentas do interpretador. */
export const QUERY_INPUT_SCHEMAS = {
  summary: z.object(baseShape).strict(),
  my_entries: z.object(baseShape).strict(),
  by_category: z
    .object({
      ...baseShape,
      item: ItemSchema.nullable(),
      type: z.enum(["revenue", "expense"]).nullable(),
    })
    .strict(),
  by_payment_method: z
    .object({
      ...baseShape,
      item: ItemSchema.nullable(),
      type: z.enum(["revenue", "expense"]).nullable(),
    })
    .strict(),
  by_supplier: z.object({ ...baseShape, item: ItemSchema.nullable() }).strict(),
  by_sales_channel: z.object({ ...baseShape, item: ItemSchema.nullable() }).strict(),
  evolution: z.object(baseShape).strict(),
  item_price: z.object({ ...baseShape, item: ItemSchema }).strict(),
} as const;

const tag = <K extends WhatsappQueryKind>(kind: K) => ({ query: z.literal(kind) });

export const WhatsappQuerySchema = z.discriminatedUnion("query", [
  QUERY_INPUT_SCHEMAS.summary.extend(tag("summary")).strict(),
  QUERY_INPUT_SCHEMAS.my_entries.extend(tag("my_entries")).strict(),
  QUERY_INPUT_SCHEMAS.by_category.extend(tag("by_category")).strict(),
  QUERY_INPUT_SCHEMAS.by_payment_method.extend(tag("by_payment_method")).strict(),
  QUERY_INPUT_SCHEMAS.by_supplier.extend(tag("by_supplier")).strict(),
  QUERY_INPUT_SCHEMAS.by_sales_channel.extend(tag("by_sales_channel")).strict(),
  QUERY_INPUT_SCHEMAS.evolution.extend(tag("evolution")).strict(),
  QUERY_INPUT_SCHEMAS.item_price.extend(tag("item_price")).strict(),
]);

const DIMENSIONS: Partial<Record<WhatsappQueryKind, QueryDimension>> = {
  by_category: "category",
  by_supplier: "supplier",
  by_payment_method: "payment_method",
  by_sales_channel: "sales_channel",
};

/** Dimensão das quatro consultas "por"; as outras não têm. */
export function dimensionOf(kind: WhatsappQueryKind): QueryDimension | null {
  return DIMENSIONS[kind] ?? null;
}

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

/** Permissão da consulta: todo tipo, exceto "meus lançamentos", exige `report:whatsapp` em cada unidade. */
export function whatsappQueryAccess(
  actor: Actor,
  query: WhatsappQueryKind,
  unitIds: readonly string[],
): QueryAccess {
  // Lista vazia nunca vira "sem filtro": falha fechado.
  if (unitIds.length === 0) return { kind: "denied" };
  if (
    query !== "my_entries" &&
    !unitIds.every((unitId) => can(actor, "report:whatsapp", { unitId }))
  ) {
    return { kind: "denied" };
  }
  return {
    kind: "allowed",
    canSeePayroll: can(actor, "entry:view", { categoryIsSensitive: true, isOwnEntry: true }),
  };
}
