import {
  IMPORT_DECISIONS,
  IMPORT_DIRECTIONS,
  IMPORT_KINDS,
  IMPORT_MAPPING_SOURCES,
  IMPORT_MATCH_KINDS,
  IMPORT_ROW_STATUSES,
  IMPORT_SOURCES,
  IMPORT_STATUSES,
} from "@app/core";
import { sql } from "drizzle-orm";
import {
  boolean,
  foreignKey,
  index,
  integer,
  jsonb,
  date as pgDate,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { cents, createdAt, oneOf, primaryId, tenantIsolation } from "./_shared";
import { categories, paymentMethods, salesChannels } from "./catalog";
import { entries } from "./entries";
import { inboundMessages } from "./messages";
import { tenantId, units, users } from "./tenants";

/** Nomes dos índices únicos da idempotência; o repositório os usa para reconhecer a corrida. */
export const IMPORTS_CLIENT_REQUEST_UNIQUE = "imports_client_request_unique";
export const IMPORTS_INBOUND_MESSAGE_UNIQUE = "imports_inbound_message_unique";

/**
 * Lote de importação (E14, RF35). O arquivo fica no armazenamento, em `file_key`; o banco guarda
 * a situação, o mapeamento das colunas e as contagens. As passagens de situação são do domínio
 * (`canTransition`); `version` protege contra duas telas confirmando o mesmo lote.
 */
export const imports = pgTable(
  "imports",
  {
    id: primaryId(),
    tenantId: tenantId(),
    unitId: uuid("unit_id").notNull(),
    kind: text("kind").notNull(),
    status: text("status").notNull(),
    source: text("source").notNull(),
    inboundMessageId: uuid("inbound_message_id"),
    clientRequestId: uuid("client_request_id"),
    fileKey: text("file_key").notNull(),
    fileName: text("file_name").notNull(),
    fileSha256: text("file_sha256").notNull(),
    fileSize: integer("file_size").notNull(),
    mapping: jsonb("mapping"),
    mappingSource: text("mapping_source"),
    /** Cabeçalho e amostra já sem CPF nem cartão, para mapear à mão sem reler o arquivo. */
    preview: jsonb("preview"),
    rowCount: integer("row_count").notNull().default(0),
    importedCount: integer("imported_count").notNull().default(0),
    duplicateCount: integer("duplicate_count").notNull().default(0),
    errorCount: integer("error_count").notNull().default(0),
    errorCode: text("error_code"),
    version: integer("version").notNull().default(1),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => users.id),
    createdAt: createdAt(),
    confirmedBy: uuid("confirmed_by").references(() => users.id),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    undoneBy: uuid("undone_by").references(() => users.id),
    undoneAt: timestamp("undone_at", { withTimezone: true }),
  },
  (t) => [
    unique("imports_tenant_id_id_unique").on(t.tenantId, t.id),
    foreignKey({
      name: "imports_unit_fk",
      columns: [t.tenantId, t.unitId],
      foreignColumns: [units.tenantId, units.id],
    }),
    foreignKey({
      name: "imports_inbound_message_fk",
      columns: [t.tenantId, t.inboundMessageId],
      foreignColumns: [inboundMessages.tenantId, inboundMessages.id],
    }),
    uniqueIndex(IMPORTS_CLIENT_REQUEST_UNIQUE)
      .on(t.tenantId, t.createdBy, t.clientRequestId)
      .where(sql`${t.clientRequestId} is not null`),
    // Uma mensagem gera um lote só: reprocessar não duplica.
    uniqueIndex(IMPORTS_INBOUND_MESSAGE_UNIQUE)
      .on(t.tenantId, t.inboundMessageId)
      .where(sql`${t.inboundMessageId} is not null`),
    index("imports_created_idx").on(t.tenantId, t.createdAt),
    oneOf("imports_kind_check", "kind", IMPORT_KINDS),
    oneOf("imports_status_check", "status", IMPORT_STATUSES),
    oneOf("imports_source_check", "source", IMPORT_SOURCES),
    oneOf("imports_mapping_source_check", "mapping_source", IMPORT_MAPPING_SOURCES),
    tenantIsolation("imports"),
  ],
);

/**
 * Linha lida do arquivo, antes de virar lançamento. `cells` guarda o texto original; as demais
 * colunas são a interpretação do sistema (nulas quando a linha tem erro). A análise apaga e
 * reescreve as linhas, e a pessoa muda `decision`: o papel `app` pode alterar e apagar aqui.
 */
export const importRows = pgTable(
  "import_rows",
  {
    id: primaryId(),
    tenantId: tenantId(),
    importId: uuid("import_id").notNull(),
    position: integer("position").notNull(),
    cells: jsonb("cells").$type<string[]>().notNull(),
    occurredOn: pgDate("occurred_on", { mode: "string" }),
    description: text("description").notNull().default(""),
    amountCents: cents("amount_cents"),
    direction: text("direction"),
    /** Categoria do sistema ou da empresa: o escopo é conferido por gatilho, como em `entries`. */
    categoryId: uuid("category_id").references(() => categories.id),
    paymentMethodId: uuid("payment_method_id"),
    salesChannelId: uuid("sales_channel_id"),
    supplierName: text("supplier_name"),
    orders: integer("orders"),
    paidOn: pgDate("paid_on", { mode: "string" }),
    /** Identificador da transação no arquivo (FITID do OFX). */
    externalId: text("external_id"),
    status: text("status").notNull(),
    errorCode: text("error_code"),
    decision: text("decision").notNull(),
    flags: text("flags").array().notNull().default(sql`'{}'::text[]`),
    /** Conciliação (E14c): o lançamento que a linha já é, e como casou. */
    matchEntryId: uuid("match_entry_id"),
    matchKind: text("match_kind"),
    /** Quando há mais de um candidato, a pessoa escolhe (RF35.Obs5). */
    candidateEntryIds: uuid("candidate_entry_ids").array().notNull().default(sql`'{}'::uuid[]`),
    /** A gravação pôs VALOR_A_REVISAR no lançamento casado: desfazer só tira o que ela pôs. */
    matchFlagged: boolean("match_flagged").notNull().default(false),
  },
  (t) => [
    unique("import_rows_import_position_unique").on(t.importId, t.position),
    foreignKey({
      name: "import_rows_import_fk",
      columns: [t.tenantId, t.importId],
      foreignColumns: [imports.tenantId, imports.id],
    }),
    foreignKey({
      name: "import_rows_payment_method_fk",
      columns: [t.tenantId, t.paymentMethodId],
      foreignColumns: [paymentMethods.tenantId, paymentMethods.id],
    }),
    foreignKey({
      name: "import_rows_sales_channel_fk",
      columns: [t.tenantId, t.salesChannelId],
      foreignColumns: [salesChannels.tenantId, salesChannels.id],
    }),
    foreignKey({
      name: "import_rows_match_entry_fk",
      columns: [t.tenantId, t.matchEntryId],
      foreignColumns: [entries.tenantId, entries.id],
    }),
    index("import_rows_tenant_import_idx").on(t.tenantId, t.importId, t.position),
    // Quem já está conciliado com o lançamento.
    index("import_rows_tenant_match_idx")
      .on(t.tenantId, t.matchEntryId)
      .where(sql`${t.matchEntryId} is not null`),
    // Duplicidade pelo FITID do OFX.
    index("import_rows_tenant_external_idx")
      .on(t.tenantId, t.externalId)
      .where(sql`${t.externalId} is not null`),
    oneOf("import_rows_direction_check", "direction", IMPORT_DIRECTIONS),
    oneOf("import_rows_status_check", "status", IMPORT_ROW_STATUSES),
    oneOf("import_rows_decision_check", "decision", IMPORT_DECISIONS),
    oneOf("import_rows_match_kind_check", "match_kind", IMPORT_MATCH_KINDS),
    tenantIsolation("import_rows"),
  ],
);
