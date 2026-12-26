import { OUTBOUND_PURPOSES, WHATSAPP_QUERY_KINDS } from "@app/core";
import { sql } from "drizzle-orm";
import {
  boolean,
  foreignKey,
  index,
  integer,
  jsonb,
  pgPolicy,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import {
  appendOnly,
  createdAt,
  ingestCanRead,
  ingestRole,
  internalCanRead,
  oneOf,
  primaryId,
  tenantIsolation,
} from "./_shared";
import { memberships, tenantId, tenants, users } from "./tenants";

/** Como o opt-in foi obtido. Por ora só a primeira mensagem de um número cadastrado. */
export const OPT_IN_SOURCES = ["first_message"] as const;
export const INBOUND_TYPES = ["text", "audio", "image", "document", "unsupported"] as const;
export const INBOUND_STATUSES = [
  "received",
  "processing",
  "needs_answer",
  "processed",
  "failed",
] as const;

/**
 * Mensagem bruta do WhatsApp. `tenant_id` é nulo entre o recebimento e a identificação do
 * remetente: nesse intervalo só o papel `app_ingest` enxerga a linha.
 */
export const inboundMessages = pgTable(
  "inbound_messages",
  {
    id: primaryId(),
    tenantId: uuid("tenant_id").references(() => tenants.id),
    userId: uuid("user_id").references(() => users.id),
    waMessageId: text("wa_message_id").notNull().unique(),
    waId: text("wa_id"),
    waUserId: text("wa_user_id"),
    type: text("type").notNull(),
    text: text("text"),
    mediaKey: text("media_key"),
    transcription: text("transcription"),
    /** Payload original da Meta, gravado antes de qualquer interpretação. */
    raw: jsonb("raw").notNull(),
    status: text("status").notNull().default("received"),
    error: text("error"),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
    routedMembershipId: uuid("routed_membership_id"),
    writeBlocked: boolean("write_blocked").notNull().default(false),
    /** O DEFAULT compartilha a visão do INSERT que identifica o titular. Um gatilho
     * VOLATILE poderia enxergar um commit posterior. Nulo em mensagens pré-F9. */
    arrivalSnapshot: text("arrival_snapshot").default(sql`pg_current_snapshot()::text`),
    /** Evidência histórica do titular único na chegada. Sem FK para não travar o webhook
     * em troca de telefone. Recusa atribuição sem prova ou com titular divergente (RF11). */
    arrivalUserId: uuid("arrival_user_id"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // Alvo das chaves estrangeiras compostas de `entries`.
    unique("inbound_messages_tenant_id_id_unique").on(t.tenantId, t.id),
    foreignKey({
      name: "inbound_routed_membership_fk",
      columns: [t.tenantId, t.routedMembershipId],
      foreignColumns: [memberships.tenantId, memberships.id],
    }),
    index("inbound_messages_tenant_received_idx").on(t.tenantId, t.receivedAt),
    index("inbound_messages_status_idx").on(t.status),
    oneOf("inbound_messages_type_check", "type", INBOUND_TYPES),
    oneOf("inbound_messages_status_check", "status", INBOUND_STATUSES),
    tenantIsolation("inbound_messages"),
    internalCanRead("inbound_messages"),
    pgPolicy("inbound_messages_ingest_select", {
      as: "permissive",
      for: "select",
      to: ingestRole,
      using: sql`true`,
    }),
    pgPolicy("inbound_messages_ingest_insert", {
      as: "permissive",
      for: "insert",
      to: ingestRole,
      withCheck: sql`true`,
    }),
    pgPolicy("inbound_messages_ingest_update", {
      as: "permissive",
      for: "update",
      to: ingestRole,
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
);

/**
 * Eventos de `statuses` da Meta (enviada, entregue, lida, falhou) sobre mensagens que nós
 * enviamos. É por aqui que aparecem erros como o 130497. `tenant_id` é nulo até a mensagem
 * enviada ser atribuída a um tenant; até lá só o papel `app_ingest` enxerga a linha. Só
 * acrescenta: um mesmo `(wa_message_id, status)` nunca é gravado duas vezes.
 */
export const whatsappStatusEvents = pgTable(
  "whatsapp_status_events",
  {
    id: primaryId(),
    tenantId: uuid("tenant_id").references(() => tenants.id),
    /** Id da mensagem enviada por nós (`statuses[].id`). */
    waMessageId: text("wa_message_id").notNull(),
    status: text("status").notNull(),
    recipientId: text("recipient_id"),
    errorCode: integer("error_code"),
    errorTitle: text("error_title"),
    errorDetail: text("error_detail"),
    /** Momento do evento segundo a Meta. */
    occurredAt: timestamp("occurred_at", { withTimezone: true }),
    raw: jsonb("raw").notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("whatsapp_status_events_message_status_unique").on(t.waMessageId, t.status),
    index("whatsapp_status_events_tenant_received_idx").on(t.tenantId, t.receivedAt),
    index("whatsapp_status_events_error_idx").on(t.errorCode),
    ...appendOnly("whatsapp_status_events"),
    ingestCanRead("whatsapp_status_events"),
    internalCanRead("whatsapp_status_events"),
    pgPolicy("whatsapp_status_events_ingest_insert", {
      as: "permissive",
      for: "insert",
      to: ingestRole,
      withCheck: sql`true`,
    }),
  ],
);

/**
 * Mensagens que nós enviamos. É por aqui que a correção por reply descobre se a mensagem
 * citada é uma confirmação nossa. `tenant_id` é nulo nas respostas a número desconhecido: até
 * o remetente ser identificado só o papel `app_ingest` enxerga a linha. Só acrescenta.
 */
export const outboundMessages = pgTable(
  "outbound_messages",
  {
    id: primaryId(),
    tenantId: uuid("tenant_id").references(() => tenants.id),
    /** Mensagem do usuário que originou esta resposta. */
    inboundMessageId: uuid("inbound_message_id").references(() => inboundMessages.id),
    /** Id na Meta; no chat de desenvolvimento, `dev.out.<uuid>`. */
    waMessageId: text("wa_message_id").notNull().unique(),
    /** Destinatário como a Meta o identifica (E.164 sem o "+"). */
    toWaId: text("to_wa_id").notNull(),
    purpose: text("purpose").notNull(),
    text: text("text").notNull(),
    /** `wa_message_id` da mensagem do usuário que esta resposta cita. */
    repliedToWaMessageId: text("replied_to_wa_message_id"),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "outbound_messages_tenant_inbound_fk",
      columns: [t.tenantId, t.inboundMessageId],
      foreignColumns: [inboundMessages.tenantId, inboundMessages.id],
    }),
    index("outbound_messages_tenant_created_idx").on(t.tenantId, t.createdAt),
    index("outbound_messages_to_created_idx").on(t.toWaId, t.createdAt),
    // Encerramento (RF37.R6): sem ele, apagar cada mensagem recebida varre as respostas de todos.
    index("outbound_messages_inbound_idx").on(t.inboundMessageId),
    oneOf("outbound_messages_purpose_check", "purpose", OUTBOUND_PURPOSES),
    // Envio idempotente (RF16.Obs1): uma confirmação, uma pergunta e um relatório por mensagem de origem.
    uniqueIndex("outbound_messages_once_per_inbound_idx")
      .on(t.inboundMessageId, t.purpose)
      .where(sql`${t.purpose} in ('confirmation', 'question', 'report')`),
    tenantIsolation("outbound_messages"),
    ingestCanRead("outbound_messages"),
    pgPolicy("outbound_messages_ingest_insert", {
      as: "permissive",
      for: "insert",
      to: ingestRole,
      withCheck: sql`true`,
    }),
  ],
);

/**
 * Permissão do usuário para receber mensagens nossas (opt-in, exigência da política da Meta).
 * Registrada na primeira mensagem de um número cadastrado pelo responsável. Só acrescenta.
 */
export const whatsappOptIns = pgTable(
  "whatsapp_opt_ins",
  {
    id: primaryId(),
    tenantId: tenantId(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    source: text("source").notNull(),
    /** Mensagem que serviu de prova. */
    inboundMessageId: uuid("inbound_message_id").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique("whatsapp_opt_ins_tenant_user_unique").on(t.tenantId, t.userId),
    foreignKey({
      name: "whatsapp_opt_ins_inbound_message_fk",
      columns: [t.tenantId, t.inboundMessageId],
      foreignColumns: [inboundMessages.tenantId, inboundMessages.id],
    }),
    oneOf("whatsapp_opt_ins_source_check", "source", OPT_IN_SOURCES),
    ...appendOnly("whatsapp_opt_ins"),
  ],
);

/**
 * Consultas atendidas pelo WhatsApp, uma por mensagem de origem: é daqui que sai a cota mensal
 * por empresa. Só acrescenta; o `unique` em `inbound_message_id` torna o registro idempotente.
 */
export const whatsappQueries = pgTable(
  "whatsapp_queries",
  {
    id: primaryId(),
    tenantId: tenantId(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    inboundMessageId: uuid("inbound_message_id").notNull(),
    queryKind: text("query_kind").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique("whatsapp_queries_inbound_message_unique").on(t.inboundMessageId),
    foreignKey({
      name: "whatsapp_queries_inbound_message_fk",
      columns: [t.tenantId, t.inboundMessageId],
      foreignColumns: [inboundMessages.tenantId, inboundMessages.id],
    }),
    index("whatsapp_queries_tenant_created_idx").on(t.tenantId, t.createdAt),
    oneOf("whatsapp_queries_kind_check", "query_kind", WHATSAPP_QUERY_KINDS),
    ...appendOnly("whatsapp_queries"),
    internalCanRead("whatsapp_queries"),
  ],
);

/** Estados da pergunta de volta (RF15.R4). */
export const PENDING_QUESTION_STATUSES = ["open", "answered", "cancelled", "expired"] as const;
/** `clarify`: dado que faltou no lançamento (RF15); `choice`: lista numerada de trocar unidade ou empresa (RF19). */
export const PENDING_QUESTION_KINDS = ["clarify", "choice"] as const;

export const pendingQuestions = pgTable(
  "pending_questions",
  {
    id: primaryId(),
    tenantId: tenantId(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    inboundMessageId: uuid("inbound_message_id").notNull(),
    draft: jsonb("draft").notNull(),
    question: text("question").notNull(),
    status: text("status").notNull().default("open"),
    kind: text("kind").notNull().default("clarify"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    // Uma pergunta aberta por colaborador (RF15.R8).
    uniqueIndex("pending_questions_one_open_idx")
      .on(t.tenantId, t.userId)
      .where(sql`${t.status} = 'open'`),
    oneOf("pending_questions_status_check", "status", PENDING_QUESTION_STATUSES),
    oneOf("pending_questions_kind_check", "kind", PENDING_QUESTION_KINDS),
    foreignKey({
      name: "pending_questions_inbound_message_fk",
      columns: [t.tenantId, t.inboundMessageId],
      foreignColumns: [inboundMessages.tenantId, inboundMessages.id],
    }),
    index("pending_questions_tenant_user_idx").on(t.tenantId, t.userId, t.expiresAt),
    tenantIsolation("pending_questions"),
  ],
);
