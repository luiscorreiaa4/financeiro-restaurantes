import { PARTNER_KINDS } from "@app/core";
import { sql } from "drizzle-orm";
import { boolean, check, pgPolicy, pgTable, text, uuid } from "drizzle-orm/pg-core";
import { authRole, createdAt, internalRole, oneOf, primaryId } from "./_shared";
import { users } from "./tenant-base";

/**
 * Códigos de indicação (RF01.R14, desenho F10 C16). Catálogo **global** da equipe: não tem
 * `tenant_id`, porque o código existe antes de a empresa existir (o cadastro o consulta) e o mesmo
 * código serve a muitas empresas. Por isso o isolamento por tenant não se aplica; o acesso é por
 * papel, nos GRANTs da migration 0035:
 * - `app_auth` (cadastro) lê só `id`, `code` e `active`, de todas as linhas, e não grava;
 * - `app_internal` (equipe) lê tudo, cria e altera só `partner_name` e `active`;
 * - `app` (empresa) e `app_ingest` não têm GRANT nem política: não enxergam a tabela.
 * O `code` é guardado já normalizado (maiúsculas, sem espaços) e nunca muda depois de criado.
 */
export const referralCodes = pgTable(
  "referral_codes",
  {
    id: primaryId(),
    code: text("code").notNull().unique("referral_codes_code_unique"),
    partnerName: text("partner_name").notNull(),
    partnerKind: text("partner_kind").notNull(),
    active: boolean("active").notNull().default(true),
    createdAt: createdAt(),
    /** Quem da equipe criou; nulo em código carregado por seed ou migration. */
    createdBy: uuid("created_by").references(() => users.id),
  },
  (t) => [
    check("referral_codes_code_check", sql`${t.code} ~ '^[A-Z0-9-]{3,32}$'`),
    oneOf("referral_codes_partner_kind_check", "partner_kind", PARTNER_KINDS),
    // O GRANT por coluna limita o `app_auth` a id, code e active.
    pgPolicy("referral_codes_auth_select", {
      as: "permissive",
      for: "select",
      to: authRole,
      using: sql`true`,
    }),
    pgPolicy("referral_codes_internal_select", {
      as: "permissive",
      for: "select",
      to: internalRole,
      using: sql`true`,
    }),
    pgPolicy("referral_codes_internal_insert", {
      as: "permissive",
      for: "insert",
      to: internalRole,
      withCheck: sql`true`,
    }),
    pgPolicy("referral_codes_internal_update", {
      as: "permissive",
      for: "update",
      to: internalRole,
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
);
