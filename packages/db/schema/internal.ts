import { COST_ALERT_KINDS } from "@app/core";
import { sql } from "drizzle-orm";
import {
  check,
  date,
  index,
  jsonb,
  pgPolicy,
  pgTable,
  text,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import {
  appRole,
  cents,
  createdAt,
  currentTenant,
  internalCanRead,
  internalRole,
  oneOf,
  primaryId,
} from "./_shared";
import { tenantId, tenants, users } from "./tenants";

/** Trilha das ações da equipe no painel interno (RF38.Obs2). Só acrescenta. */
export const internalAudit = pgTable(
  "internal_audit",
  {
    id: primaryId(),
    actorUserId: uuid("actor_user_id")
      .notNull()
      .references(() => users.id),
    action: text("action").notNull(),
    /** Nulo em ação que não é sobre uma empresa. */
    tenantId: uuid("tenant_id").references(() => tenants.id),
    target: text("target"),
    metadata: jsonb("metadata").notNull().default({}),
    createdAt: createdAt(),
  },
  (t) => [
    index("internal_audit_tenant_created_idx").on(t.tenantId, t.createdAt),
    internalCanRead("internal_audit"),
    pgPolicy("internal_audit_internal_insert", {
      as: "permissive",
      for: "insert",
      to: internalRole,
      withCheck: sql`true`,
    }),
  ],
);

/**
 * Alertas de custo de IA (RF21.R4), um por empresa, tipo e mês. O `app` só insere, sem SELECT:
 * por isso o insert idempotente é `ON CONFLICT DO NOTHING` sem alvo e sem `RETURNING`.
 */
export const internalAlerts = pgTable(
  "internal_alerts",
  {
    id: primaryId(),
    tenantId: tenantId(),
    kind: text("kind").notNull(),
    /** Dia 1 do mês de negócio (America/Sao_Paulo). */
    month: date("month", { mode: "string" }).notNull(),
    valueUsdMicros: cents("value_usd_micros").notNull(),
    thresholdUsdMicros: cents("threshold_usd_micros").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique("internal_alerts_tenant_kind_month_unique").on(t.tenantId, t.kind, t.month),
    oneOf("internal_alerts_kind_check", "kind", COST_ALERT_KINDS),
    check("internal_alerts_month_check", sql`extract(day from ${t.month}) = 1`),
    pgPolicy("internal_alerts_tenant_insert", {
      as: "permissive",
      for: "insert",
      to: appRole,
      withCheck: sql`tenant_id = ${currentTenant}`,
    }),
    internalCanRead("internal_alerts"),
  ],
);
