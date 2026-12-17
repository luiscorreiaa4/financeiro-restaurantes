import {
  CATALOG_STATUSES,
  CATEGORY_STATUSES,
  PAYMENT_METHOD_TYPES,
  SALES_CHANNEL_TYPES,
} from "@app/core";
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  pgPolicy,
  pgTable,
  text,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import {
  appRole,
  authCanInsert,
  cents,
  createdAt,
  currentTenant,
  internalRole,
  oneOf,
  primaryId,
  tenantIsolation,
} from "./_shared";
import { supportGrantActive } from "./support";
import { tenantId, tenants } from "./tenant-base";

export const CATEGORY_KINDS = ["revenue", "expense", "investment", "deduction"] as const;
export const SUPPLIER_ORIGINS = ["message", "invoice", "panel", "import"] as const;
export const CATEGORY_NATURES = ["fixed", "variable"] as const;

/** `tenant_id` nulo = categoria padrão do sistema (somente leitura para o papel `app`). */
export const categories = pgTable(
  "categories",
  {
    id: primaryId(),
    tenantId: uuid("tenant_id").references(() => tenants.id),
    parentId: uuid("parent_id"),
    name: text("name").notNull(),
    kind: text("kind").notNull(),
    nature: text("nature"),
    dreGroup: text("dre_group").notNull(),
    /** Folha de pagamento e afins: só o papel `owner` age sobre lançamentos dela. */
    isSensitive: boolean("is_sensitive").notNull().default(false),
    /** Lançamentos da categoria pedem quantidade e unidade de medida (RF07.R7). */
    requiresQuantity: boolean("requires_quantity").notNull().default(false),
    /** Termos que ajudam a IA a classificar, até 30 (RF07.R8). */
    supportWords: text("support_words").array().notNull().default(sql`'{}'::text[]`),
    /** ATIVA ou INATIVA (RF07.R10). A origem SISTEMA/EMPRESA é `tenant_id` nulo ou não. */
    status: text("status").notNull().default("active"),
    createdAt: createdAt(),
  },
  (t) => [
    oneOf("categories_status_check", "status", CATEGORY_STATUSES),
    check(
      "categories_support_words_check",
      sql`coalesce(array_length(${t.supportWords}, 1), 0) <= 30`,
    ),
    unique("categories_scope_parent_name_unique")
      .on(t.tenantId, t.parentId, t.name)
      .nullsNotDistinct(),
    index("categories_tenant_idx").on(t.tenantId),
    oneOf("categories_kind_check", "kind", CATEGORY_KINDS),
    check(
      "categories_nature_check",
      sql.raw(`nature is null or nature in (${CATEGORY_NATURES.map((n) => `'${n}'`).join(", ")})`),
    ),
    pgPolicy("categories_read", {
      as: "permissive",
      for: "select",
      to: appRole,
      using: sql`tenant_id is null or tenant_id = ${currentTenant}`,
    }),
    // Escrita só no próprio tenant: as categorias do sistema (tenant nulo) não são alteráveis.
    tenantIsolation("categories"),
    // Acesso do suporte (C14): só o GRANT por coluna (id, tenant_id, name, is_sensitive). Categoria
    // do sistema ou da empresa com autorização vigente, e nunca a sensível (RF06.R3).
    pgPolicy("categories_internal_support_select", {
      as: "permissive",
      for: "select",
      to: internalRole,
      using: sql`categories.is_sensitive = false
        and (categories.tenant_id is null or ${supportGrantActive("categories.tenant_id")})`,
    }),
  ],
);

export const suppliers = pgTable(
  "suppliers",
  {
    id: primaryId(),
    tenantId: tenantId(),
    name: text("name").notNull(),
    document: text("document"),
    aliases: text("aliases").array().notNull().default(sql`'{}'::text[]`),
    /** ATIVO ou INATIVO (RF10); o mesclado fica inativo e aponta para o destino. */
    status: text("status").notNull().default("active"),
    /** Destino da mesclagem (RF10); a chave composta mantém o destino na mesma empresa. */
    mergedIntoId: uuid("merged_into_id"),
    /** Como nasceu: mensagem, nota, painel ou importação. Nulo nos cadastros anteriores. */
    origin: text("origin"),
    createdAt: createdAt(),
  },
  (t) => [
    unique("suppliers_tenant_id_id_unique").on(t.tenantId, t.id),
    foreignKey({
      name: "suppliers_merged_into_fk",
      columns: [t.tenantId, t.mergedIntoId],
      foreignColumns: [t.tenantId, t.id],
    }),
    oneOf("suppliers_status_check", "status", CATALOG_STATUSES),
    oneOf("suppliers_origin_check", "origin", SUPPLIER_ORIGINS),
    check("suppliers_aliases_check", sql`coalesce(array_length(${t.aliases}, 1), 0) <= 10`),
    index("suppliers_tenant_name_idx").on(t.tenantId, t.name),
    // F3b-1: dois cadastros com o mesmo nome (sem caixa nem espaços repetidos) na empresa não
    // existem; a corrida de "fornecedor novo" cai neste índice e a rota tenta de novo. O
    // mesclado sai do índice (RF10): o nome dele pode voltar a ser usado.
    uniqueIndex("suppliers_tenant_name_norm_unique")
      .on(t.tenantId, sql`lower(regexp_replace(btrim(${t.name}), '[[:space:]]+', ' ', 'g'))`)
      .where(sql`${t.mergedIntoId} is null`),
    // RF10.R2: o mesmo documento não se repete na empresa (o mesclado não conta).
    uniqueIndex("suppliers_tenant_document_unique")
      .on(t.tenantId, t.document)
      .where(sql`${t.document} is not null and ${t.mergedIntoId} is null`),
    tenantIsolation("suppliers"),
  ],
);

export const paymentMethods = pgTable(
  "payment_methods",
  {
    id: primaryId(),
    tenantId: tenantId(),
    name: text("name").notNull(),
    /** Pontos-base: 320 = 3,20%. */
    feePercentBp: integer("fee_percent_bp").notNull().default(0),
    feeFixedCents: cents("fee_fixed_cents").notNull().default(0),
    /** DINHEIRO, PIX, DEBITO, CREDITO, VOUCHER, BOLETO, TRANSFERENCIA ou OUTRO (RF08). */
    type: text("type").notNull().default("other"),
    aliases: text("aliases").array().notNull().default(sql`'{}'::text[]`),
    status: text("status").notNull().default("active"),
    /** Forma usada quando a mensagem diz só "cartão" (RF12.R8); uma por empresa. */
    isDefaultCard: boolean("is_default_card").notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [
    unique("payment_methods_tenant_id_id_unique").on(t.tenantId, t.id),
    oneOf("payment_methods_type_check", "type", PAYMENT_METHOD_TYPES),
    oneOf("payment_methods_status_check", "status", CATALOG_STATUSES),
    check("payment_methods_aliases_check", sql`coalesce(array_length(${t.aliases}, 1), 0) <= 10`),
    uniqueIndex("payment_methods_default_card_unique")
      .on(t.tenantId)
      .where(sql`${t.isDefaultCard}`),
    unique("payment_methods_tenant_name_unique").on(t.tenantId, t.name),
    check("payment_methods_fee_percent_check", sql`${t.feePercentBp} between 0 and 10000`),
    check("payment_methods_fee_fixed_check", sql`${t.feeFixedCents} >= 0`),
    tenantIsolation("payment_methods"),
    authCanInsert("payment_methods"),
    // Acesso do suporte (C14): só o nome da forma de pagamento (GRANT por coluna), com a mesma
    // autorização vigente da empresa.
    pgPolicy("payment_methods_internal_support_select", {
      as: "permissive",
      for: "select",
      to: internalRole,
      using: supportGrantActive("payment_methods.tenant_id"),
    }),
  ],
);

export const salesChannels = pgTable(
  "sales_channels",
  {
    id: primaryId(),
    tenantId: tenantId(),
    name: text("name").notNull(),
    feePercentBp: integer("fee_percent_bp").notNull().default(0),
    /** SALAO, DELIVERY_PROPRIO, APLICATIVO, RETIRADA ou OUTRO (RF09). */
    type: text("type").notNull().default("other"),
    aliases: text("aliases").array().notNull().default(sql`'{}'::text[]`),
    status: text("status").notNull().default("active"),
    createdAt: createdAt(),
  },
  (t) => [
    unique("sales_channels_tenant_id_id_unique").on(t.tenantId, t.id),
    oneOf("sales_channels_type_check", "type", SALES_CHANNEL_TYPES),
    oneOf("sales_channels_status_check", "status", CATALOG_STATUSES),
    check("sales_channels_aliases_check", sql`coalesce(array_length(${t.aliases}, 1), 0) <= 10`),
    unique("sales_channels_tenant_name_unique").on(t.tenantId, t.name),
    check("sales_channels_fee_percent_check", sql`${t.feePercentBp} between 0 and 10000`),
    tenantIsolation("sales_channels"),
    authCanInsert("sales_channels"),
  ],
);
