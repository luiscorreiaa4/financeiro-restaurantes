import { EMAIL_CHANGE, IDENTITY_METHODS } from "@app/core";
import { IDENTITY_NOTE_MAX, SUPPORT_REASON_MAX } from "@app/core/contracts";
import { sql } from "drizzle-orm";
import {
  check,
  date,
  foreignKey,
  index,
  integer,
  pgPolicy,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import {
  appRole,
  cents,
  createdAt,
  currentTenant,
  internalRole,
  oneOf,
  primaryId,
} from "./_shared";
import { tenantId, users } from "./tenant-base";

/** Micro-dólar inteiro (nunca float), no mesmo `bigint` do dinheiro em centavos. */
const usdMicros = cents;

/**
 * Autorização vigente do dono para a equipe ler dados da empresa (RF38.R3, C14): não revogada e
 * ainda não vencida. `tenantColumn` é a coluna da tabela da política (texto fixo do código).
 * As políticas de `entries`, `categories` e `payment_methods` para `app_internal` usam esta
 * mesma expressão; sem autorização a consulta volta vazia, mesmo com bug no código.
 */
export const supportGrantActive = (tenantColumn: string) =>
  sql.raw(
    `exists (select 1 from support_access_grants g where g.tenant_id = ${tenantColumn} and g.revoked_at is null and g.expires_at > now())`,
  );

/**
 * Limites próprios de uma empresa (RF21, C3, C4). Coluna nula usa o padrão do sistema. Custo em
 * micro-dólar inteiro. O dono lê (para saber a própria cota); só a equipe grava.
 */
export const tenantLimitOverrides = pgTable(
  "tenant_limit_overrides",
  {
    id: primaryId(),
    tenantId: tenantId().unique("tenant_limit_overrides_tenant_unique"),
    aiCostLimitUsdMicros: usdMicros("ai_cost_limit_usd_micros"),
    costPerMessageRefUsdMicros: usdMicros("cost_per_message_ref_usd_micros"),
    whatsappQueriesPerMonth: integer("whatsapp_queries_per_month"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    updatedBy: uuid("updated_by")
      .notNull()
      .references(() => users.id),
  },
  (t) => [
    check("tenant_limit_overrides_ai_cost_check", sql`${t.aiCostLimitUsdMicros} >= 0`),
    check(
      "tenant_limit_overrides_cost_per_message_check",
      sql`${t.costPerMessageRefUsdMicros} >= 0`,
    ),
    check("tenant_limit_overrides_queries_check", sql`${t.whatsappQueriesPerMonth} >= 0`),
    pgPolicy("tenant_limit_overrides_tenant_select", {
      as: "permissive",
      for: "select",
      to: appRole,
      using: sql`tenant_id = ${currentTenant}`,
    }),
    pgPolicy("tenant_limit_overrides_internal_select", {
      as: "permissive",
      for: "select",
      to: internalRole,
      using: sql`true`,
    }),
    pgPolicy("tenant_limit_overrides_internal_insert", {
      as: "permissive",
      for: "insert",
      to: internalRole,
      withCheck: sql`true`,
    }),
    pgPolicy("tenant_limit_overrides_internal_update", {
      as: "permissive",
      for: "update",
      to: internalRole,
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
);

/**
 * Autorização do dono para a equipe ler lançamentos por 24 horas (RF38.R3, C15). Renovar é mudar
 * `expires_at`; revogar é preencher `revoked_at`. Linha nunca é apagada. A equipe só lê (a política
 * de `entries` consulta esta tabela, que só tem metadado).
 */
export const supportAccessGrants = pgTable(
  "support_access_grants",
  {
    id: primaryId(),
    tenantId: tenantId(),
    grantedBy: uuid("granted_by")
      .notNull()
      .references(() => users.id),
    createdAt: createdAt(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokedBy: uuid("revoked_by").references(() => users.id),
  },
  (t) => [
    // Alvo da chave composta de `support_access_views`: a leitura registrada é da mesma empresa.
    unique("support_access_grants_tenant_id_id_unique").on(t.tenantId, t.id),
    check("support_access_grants_expiry_check", sql`${t.expiresAt} > ${t.createdAt}`),
    index("support_access_grants_tenant_idx").on(t.tenantId, t.expiresAt),
    pgPolicy("support_access_grants_tenant_select", {
      as: "permissive",
      for: "select",
      to: appRole,
      using: sql`tenant_id = ${currentTenant}`,
    }),
    pgPolicy("support_access_grants_tenant_insert", {
      as: "permissive",
      for: "insert",
      to: appRole,
      // Só o DONO ativo da própria empresa autoriza (RF38.R3, C15).
      withCheck: sql`tenant_id = ${currentTenant}
        and exists (
          select 1 from memberships m
           where m.tenant_id = support_access_grants.tenant_id
             and m.user_id = support_access_grants.granted_by
             and m.role = 'owner' and m.status = 'active'
        )`,
    }),
    pgPolicy("support_access_grants_tenant_update", {
      as: "permissive",
      for: "update",
      to: appRole,
      using: sql`tenant_id = ${currentTenant}`,
      withCheck: sql`tenant_id = ${currentTenant}`,
    }),
    pgPolicy("support_access_grants_internal_select", {
      as: "permissive",
      for: "select",
      to: internalRole,
      using: sql`true`,
    }),
  ],
);

/**
 * Trilha visível ao dono: quem da equipe leu lançamentos, quando e por quê (C14). Só acrescenta.
 * `staff_name` é cópia do nome, porque o `app` não lê o usuário da equipe. A equipe só grava sob
 * autorização vigente da mesma empresa.
 */
export const supportAccessViews = pgTable(
  "support_access_views",
  {
    id: primaryId(),
    tenantId: tenantId(),
    grantId: uuid("grant_id").notNull(),
    staffUserId: uuid("staff_user_id")
      .notNull()
      .references(() => users.id),
    staffName: text("staff_name").notNull(),
    reason: text("reason").notNull(),
    /** Dia 1 do mês de negócio lido. */
    month: date("month", { mode: "string" }).notNull(),
    viewedAt: timestamp("viewed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: "support_access_views_grant_fk",
      columns: [t.tenantId, t.grantId],
      foreignColumns: [supportAccessGrants.tenantId, supportAccessGrants.id],
    }),
    check(
      "support_access_views_reason_check",
      sql.raw(`char_length(btrim(reason)) between 1 and ${SUPPORT_REASON_MAX}`),
    ),
    check("support_access_views_month_check", sql`extract(day from ${t.month}) = 1`),
    index("support_access_views_tenant_viewed_idx").on(t.tenantId, t.viewedAt),
    pgPolicy("support_access_views_tenant_select", {
      as: "permissive",
      for: "select",
      to: appRole,
      using: sql`tenant_id = ${currentTenant}`,
    }),
    pgPolicy("support_access_views_internal_insert", {
      as: "permissive",
      for: "insert",
      to: internalRole,
      withCheck: sql`exists (
        select 1 from support_access_grants g
         where g.id = support_access_views.grant_id
           and g.tenant_id = support_access_views.tenant_id
           and g.revoked_at is null and g.expires_at > now()
      )`,
    }),
  ],
);

/**
 * Pedido de troca do e-mail do dono pela equipe (RF03.Obs2, Obs3; C12, C19). Só `app_internal`
 * acessa. O código vai ao e-mail novo e aqui fica só o hash.
 */
export const ownerEmailChanges = pgTable(
  "owner_email_changes",
  {
    id: primaryId(),
    tenantId: tenantId(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    newEmail: text("new_email").notNull(),
    codeHash: text("code_hash").notNull(),
    identityMethod: text("identity_method").notNull(),
    identityNote: text("identity_note").notNull(),
    attempts: integer("attempts").notNull().default(0),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
    requestedBy: uuid("requested_by")
      .notNull()
      .references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [
    oneOf("owner_email_changes_identity_method_check", "identity_method", IDENTITY_METHODS),
    check("owner_email_changes_email_check", sql`${t.newEmail} = lower(btrim(${t.newEmail}))`),
    check(
      "owner_email_changes_note_check",
      sql.raw(`char_length(identity_note) between 1 and ${IDENTITY_NOTE_MAX}`),
    ),
    // Código com 3 tentativas e 15 minutos (RF03.Obs3): o banco não deixa passar disso.
    check(
      "owner_email_changes_attempts_check",
      sql.raw(`attempts >= 0 and attempts <= ${EMAIL_CHANGE.maxAttempts}`),
    ),
    check(
      "owner_email_changes_expiry_check",
      sql.raw(`expires_at <= created_at + interval '${EMAIL_CHANGE.ttlMs / 60_000} minutes'`),
    ),
    index("owner_email_changes_user_idx").on(t.userId, t.createdAt),
    pgPolicy("owner_email_changes_internal_select", {
      as: "permissive",
      for: "select",
      to: internalRole,
      using: sql`true`,
    }),
    pgPolicy("owner_email_changes_internal_insert", {
      as: "permissive",
      for: "insert",
      to: internalRole,
      withCheck: sql`true`,
    }),
    pgPolicy("owner_email_changes_internal_update", {
      as: "permissive",
      for: "update",
      to: internalRole,
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
);
