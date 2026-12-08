import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  date,
  foreignKey,
  index,
  jsonb,
  pgTable,
  text,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { createdAt, oneOf, primaryId, tenantIsolation } from "./_shared";
import { imports } from "./imports";
import { inboundMessages } from "./messages";
import { tenantId, users } from "./tenants";

export const FISCAL_SOURCES = ["qrcode_sefaz", "ai_reading", "nfe_xml"] as const;

/**
 * Nota fiscal lida por foto (RF14). A chave de acesso (44 dígitos) é única por empresa: a mesma
 * nota nunca gera lançamento duplicado (RF14.R2). `needs_recheck` marca a nota lida só pela IA,
 * para nova conferência na SEFAZ (RF14.R5).
 */
export const fiscalDocuments = pgTable(
  "fiscal_documents",
  {
    id: primaryId(),
    tenantId: tenantId(),
    accessKey: text("access_key").notNull(),
    /** Origem: a mensagem do canal ou a importação pelo painel, exatamente uma. */
    inboundMessageId: uuid("inbound_message_id"),
    importId: uuid("import_id"),
    source: text("source").notNull(),
    needsRecheck: boolean("needs_recheck").notNull().default(false),
    /** Só `nfe_xml` (DD-48): dados lidos do XML; nulos nas notas por foto. */
    issuerCnpj: text("issuer_cnpj"),
    issuedOn: date("issued_on", { mode: "string" }),
    totalCents: bigint("total_cents", { mode: "number" }),
    items: jsonb("items"),
    installments: jsonb("installments"),
    fileKey: text("file_key"),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [
    unique("fiscal_documents_tenant_key_unique").on(t.tenantId, t.accessKey),
    foreignKey({
      name: "fiscal_documents_inbound_message_fk",
      columns: [t.tenantId, t.inboundMessageId],
      foreignColumns: [inboundMessages.tenantId, inboundMessages.id],
    }),
    foreignKey({
      name: "fiscal_documents_import_fk",
      columns: [t.tenantId, t.importId],
      foreignColumns: [imports.tenantId, imports.id],
    }),
    check(
      "fiscal_documents_origin_check",
      sql`num_nonnulls(${t.inboundMessageId}, ${t.importId}) = 1`,
    ),
    index("fiscal_documents_tenant_created_idx").on(t.tenantId, t.createdAt),
    check("fiscal_documents_key_check", sql`${t.accessKey} ~ '^[0-9]{44}$'`),
    oneOf("fiscal_documents_source_check", "source", FISCAL_SOURCES),
    check(
      "fiscal_documents_nfe_xml_check",
      sql`${t.source} <> 'nfe_xml' or (${t.issuerCnpj} is not null and ${t.issuedOn} is not null and ${t.totalCents} is not null and ${t.items} is not null and ${t.fileKey} is not null)`,
    ),
    tenantIsolation("fiscal_documents"),
  ],
);
