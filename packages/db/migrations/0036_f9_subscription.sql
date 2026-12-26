CREATE TABLE "subscription_commands" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"user_id" uuid NOT NULL,
	"client_request_id" uuid NOT NULL,
	"action" text NOT NULL,
	"expected_version" integer NOT NULL,
	"quote_id" uuid,
	"invoice_id" uuid,
	"cancellation_id" uuid,
	"status" text DEFAULT 'pending' NOT NULL,
	"next_action" text,
	CONSTRAINT "subscription_commands_tenant_id_unique" UNIQUE("tenant_id","id"),
	CONSTRAINT "subscription_commands_status_check" CHECK (status in ('pending', 'applied', 'failed')),
	CONSTRAINT "subscription_commands_action_check" CHECK (expected_version>0 and num_nonnulls(quote_id,invoice_id,cancellation_id)=1 and
 ((action='changePlan' and quote_id is not null) or (action='regularize' and invoice_id is not null) or (action in ('cancel','reverse') and cancellation_id is not null)))
);
--> statement-breakpoint
ALTER TABLE "subscription_commands" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "subscription_effects" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"generation" uuid NOT NULL,
	"action" text NOT NULL,
	"milestone" text NOT NULL,
	"recipient_id" uuid,
	"command_id" uuid,
	"due_at" timestamp with time zone NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "subscription_effects_once" UNIQUE NULLS NOT DISTINCT("tenant_id","generation","action","milestone","recipient_id")
);
--> statement-breakpoint
ALTER TABLE "subscription_effects" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "subscription_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"provider_event_id" text NOT NULL,
	"sequence" integer NOT NULL,
	"kind" text NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"command_id" uuid,
	"details" jsonb NOT NULL,
	CONSTRAINT "subscription_events_identity_unique" UNIQUE("tenant_id","provider_event_id"),
	CONSTRAINT "subscription_events_sequence_unique" UNIQUE("tenant_id","sequence"),
	CONSTRAINT "subscription_events_sequence_check" CHECK (sequence>0)
);
--> statement-breakpoint
ALTER TABLE "subscription_events" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "subscription_intervals" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"valid_from" timestamp with time zone NOT NULL,
	"ordinal" bigint GENERATED ALWAYS AS IDENTITY (sequence name "subscription_intervals_ordinal_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"recorded_xid" text DEFAULT pg_current_xact_id()::text NOT NULL,
	"snapshot" jsonb NOT NULL
);
--> statement-breakpoint
ALTER TABLE "subscription_intervals" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "subscription_invoices" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"invoice_ref" text NOT NULL,
	"issued_on" date NOT NULL,
	"due_on" date NOT NULL,
	"amount_cents" bigint NOT NULL,
	"plan" text NOT NULL,
	"billing_cycle" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"paid_at" timestamp with time zone,
	CONSTRAINT "subscription_invoices_ref_unique" UNIQUE("tenant_id","invoice_ref"),
	CONSTRAINT "subscription_invoices_tenant_id_unique" UNIQUE("tenant_id","id"),
	CONSTRAINT "subscription_invoices_status_check" CHECK (status in ('open', 'paid', 'void')),
	CONSTRAINT "subscription_invoices_plan_check" CHECK (plan in ('essential', 'professional', 'founder')),
	CONSTRAINT "subscription_invoices_cycle_check" CHECK (billing_cycle in ('monthly', 'annual')),
	CONSTRAINT "subscription_invoices_amount_check" CHECK (amount_cents between 0 and 9007199254740991),
	CONSTRAINT "subscription_invoices_paid_check" CHECK ((status='paid')=(paid_at is not null))
);
--> statement-breakpoint
ALTER TABLE "subscription_invoices" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "subscription_packages" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"user_id" uuid NOT NULL,
	"client_request_id" uuid,
	"generation" uuid,
	"status" text DEFAULT 'queued' NOT NULL,
	"error_code" text,
	"selection" jsonb NOT NULL,
	"notified_at" timestamp with time zone,
	"delivery_until" timestamp with time zone,
	CONSTRAINT "subscription_packages_tenant_id_unique" UNIQUE("tenant_id","id"),
	CONSTRAINT "subscription_packages_source_check" CHECK (client_request_id is not null or generation is not null),
	CONSTRAINT "subscription_packages_status_check" CHECK (status in ('queued', 'generating', 'ready', 'failed'))
);
--> statement-breakpoint
ALTER TABLE "subscription_packages" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "subscription_parts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"package_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"row_count" integer NOT NULL,
	"file_key" text,
	"expires_at" timestamp with time zone,
	"link_hash" text,
	"link_expires_at" timestamp with time zone,
	CONSTRAINT "subscription_parts_position_unique" UNIQUE("tenant_id","package_id","position"),
	CONSTRAINT "subscription_parts_size_check" CHECK (position>=0 and row_count between 0 and 100000),
	CONSTRAINT "subscription_parts_link_check" CHECK ((link_hash is null and link_expires_at is null) or (link_hash is not null and link_expires_at is not null and expires_at is not null and link_expires_at<=expires_at))
);
--> statement-breakpoint
ALTER TABLE "subscription_parts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "subscription_purges" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"generation" uuid NOT NULL,
	"counts" jsonb NOT NULL,
	"verified_at" timestamp with time zone,
	CONSTRAINT "subscription_purges_generation_unique" UNIQUE("tenant_id","generation")
);
--> statement-breakpoint
ALTER TABLE "subscription_purges" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "subscription_quotes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"user_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"catalog_version" text NOT NULL,
	"plan" text NOT NULL,
	"billing_cycle" text NOT NULL,
	"contracted_units" integer NOT NULL,
	"total_cents" bigint NOT NULL,
	"discount_cents" bigint NOT NULL,
	"effective_on" date NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "subscription_quotes_owner_unique" UNIQUE("tenant_id","user_id","id"),
	CONSTRAINT "subscription_quotes_plan_check" CHECK (plan in ('essential', 'professional', 'founder')),
	CONSTRAINT "subscription_quotes_cycle_check" CHECK (billing_cycle in ('monthly', 'annual')),
	CONSTRAINT "subscription_quotes_values_check" CHECK (version>0 and contracted_units>0 and total_cents between 0 and 9007199254740991 and discount_cents between 0 and 9007199254740991)
);
--> statement-breakpoint
ALTER TABLE "subscription_quotes" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "subscription_routing" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"membership_id" uuid,
	"unit_id" uuid,
	"user_id" uuid,
	"valid_from" timestamp with time zone NOT NULL,
	"ordinal" bigint GENERATED ALWAYS AS IDENTITY (sequence name "subscription_routing_ordinal_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"recorded_xid" text DEFAULT pg_current_xact_id()::text NOT NULL,
	"snapshot" jsonb NOT NULL,
	CONSTRAINT "subscription_routing_person_check" CHECK ((user_id is not null)=(membership_id is not null and unit_id is null))
);
--> statement-breakpoint
ALTER TABLE "subscription_routing" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "subscriptions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"billing_kind" text DEFAULT 'trial' NOT NULL,
	"subscription_ref" text,
	"version" integer DEFAULT 1 NOT NULL,
	"last_sequence" integer DEFAULT 0 NOT NULL,
	"billing_cycle" text,
	"contracted_units" integer,
	"founder_eligible" boolean DEFAULT false NOT NULL,
	"next_billing_on" date,
	"payment_method_label" text,
	"scheduled_change" jsonb,
	"restriction_reason" text,
	"cancellation_id" uuid,
	"canceled_at" timestamp with time zone,
	"canceled_by" uuid,
	"cancellation_reason" text,
	"cancellation_text" text,
	"reconcile_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "subscriptions_tenant_unique" UNIQUE("tenant_id"),
	CONSTRAINT "subscriptions_ref_unique" UNIQUE("subscription_ref"),
	CONSTRAINT "subscriptions_billing_kind_check" CHECK (billing_kind in ('trial', 'pending', 'contract', 'unresolved')),
	CONSTRAINT "subscriptions_cycle_check" CHECK (billing_cycle in ('monthly', 'annual')),
	CONSTRAINT "subscriptions_restriction_check" CHECK (restriction_reason in ('unknown', 'inconsistent', 'trial_expired', 'overdue')),
	CONSTRAINT "subscriptions_cursor_check" CHECK ("subscriptions"."version">0 and "subscriptions"."last_sequence">=0),
	CONSTRAINT "subscriptions_contract_check" CHECK (case when billing_kind='contract' then billing_cycle is not null and contracted_units is not null and contracted_units>0 and subscription_ref is not null else billing_cycle is null and contracted_units is null end),
	CONSTRAINT "subscriptions_cancellation_check" CHECK ((num_nonnulls(cancellation_id,canceled_at,canceled_by,cancellation_reason)=4 or num_nonnulls(cancellation_id,canceled_at,canceled_by,cancellation_reason,cancellation_text)=0))
);
--> statement-breakpoint
ALTER TABLE "subscriptions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "inbound_messages" ADD COLUMN "routed_membership_id" uuid;--> statement-breakpoint
ALTER TABLE "inbound_messages" ADD COLUMN "write_blocked" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "inbound_messages" ADD COLUMN "arrival_snapshot" text;--> statement-breakpoint
-- Sem retroagir a visibilidade de hoje a mensagens anteriores à F9. Nos novos ingressos
-- o DEFAULT usa a mesma visão da consulta de titular do INSERT, antes dos gatilhos.
ALTER TABLE "inbound_messages" ALTER COLUMN "arrival_snapshot" SET DEFAULT pg_current_snapshot()::text;--> statement-breakpoint
ALTER TABLE "inbound_messages" ADD COLUMN "arrival_user_id" uuid;--> statement-breakpoint
ALTER TABLE "subscription_commands" ADD CONSTRAINT "subscription_commands_tenant_id_subscriptions_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."subscriptions"("tenant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscription_commands" ADD CONSTRAINT "subscription_commands_owner_fk" FOREIGN KEY ("tenant_id","user_id") REFERENCES "public"."memberships"("tenant_id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscription_commands" ADD CONSTRAINT "subscription_commands_quote_fk" FOREIGN KEY ("tenant_id","user_id","quote_id") REFERENCES "public"."subscription_quotes"("tenant_id","user_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscription_commands" ADD CONSTRAINT "subscription_commands_invoice_fk" FOREIGN KEY ("tenant_id","invoice_id") REFERENCES "public"."subscription_invoices"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscription_effects" ADD CONSTRAINT "subscription_effects_tenant_id_subscriptions_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."subscriptions"("tenant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscription_effects" ADD CONSTRAINT "subscription_effects_recipient_fk" FOREIGN KEY ("tenant_id","recipient_id") REFERENCES "public"."memberships"("tenant_id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscription_effects" ADD CONSTRAINT "subscription_effects_command_fk" FOREIGN KEY ("tenant_id","command_id") REFERENCES "public"."subscription_commands"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscription_events" ADD CONSTRAINT "subscription_events_tenant_id_subscriptions_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."subscriptions"("tenant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscription_events" ADD CONSTRAINT "subscription_events_command_fk" FOREIGN KEY ("tenant_id","command_id") REFERENCES "public"."subscription_commands"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscription_intervals" ADD CONSTRAINT "subscription_intervals_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscription_invoices" ADD CONSTRAINT "subscription_invoices_tenant_id_subscriptions_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."subscriptions"("tenant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscription_packages" ADD CONSTRAINT "subscription_packages_tenant_id_subscriptions_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."subscriptions"("tenant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscription_packages" ADD CONSTRAINT "subscription_packages_owner_fk" FOREIGN KEY ("tenant_id","user_id") REFERENCES "public"."memberships"("tenant_id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscription_parts" ADD CONSTRAINT "subscription_parts_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscription_parts" ADD CONSTRAINT "subscription_parts_package_fk" FOREIGN KEY ("tenant_id","package_id") REFERENCES "public"."subscription_packages"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscription_purges" ADD CONSTRAINT "subscription_purges_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscription_quotes" ADD CONSTRAINT "subscription_quotes_tenant_id_subscriptions_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."subscriptions"("tenant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscription_quotes" ADD CONSTRAINT "subscription_quotes_owner_fk" FOREIGN KEY ("tenant_id","user_id") REFERENCES "public"."memberships"("tenant_id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscription_routing" ADD CONSTRAINT "subscription_routing_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscription_routing" ADD CONSTRAINT "subscription_routing_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscription_routing" ADD CONSTRAINT "subscription_routing_membership_fk" FOREIGN KEY ("tenant_id","membership_id") REFERENCES "public"."memberships"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscription_routing" ADD CONSTRAINT "subscription_routing_unit_fk" FOREIGN KEY ("tenant_id","unit_id") REFERENCES "public"."units"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscriptions" ADD CONSTRAINT "subscriptions_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscriptions" ADD CONSTRAINT "subscriptions_cancel_actor_fk" FOREIGN KEY ("tenant_id","canceled_by") REFERENCES "public"."memberships"("tenant_id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "subscription_commands_request_unique" ON "subscription_commands" USING btree ("tenant_id","user_id","client_request_id");--> statement-breakpoint
CREATE INDEX "subscription_effects_pending_idx" ON "subscription_effects" USING btree ("due_at") WHERE completed_at is null;--> statement-breakpoint
CREATE INDEX "subscription_intervals_at_idx" ON "subscription_intervals" USING btree ("tenant_id","valid_from","ordinal");--> statement-breakpoint
CREATE INDEX "subscription_invoices_due_idx" ON "subscription_invoices" USING btree ("tenant_id","due_on") WHERE status='open';--> statement-breakpoint
CREATE UNIQUE INDEX "subscription_packages_request_unique" ON "subscription_packages" USING btree ("tenant_id","user_id","client_request_id") WHERE client_request_id is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "subscription_packages_delivery_unique" ON "subscription_packages" USING btree ("tenant_id","user_id","generation") WHERE client_request_id is null;--> statement-breakpoint
CREATE INDEX "subscription_routing_at_idx" ON "subscription_routing" USING btree ("tenant_id","membership_id","unit_id","ordinal" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "subscription_routing_user_idx" ON "subscription_routing" USING btree ("user_id","tenant_id") WHERE user_id is not null;--> statement-breakpoint
CREATE INDEX "subscriptions_reconcile_idx" ON "subscriptions" USING btree ("reconcile_at");--> statement-breakpoint
ALTER TABLE "inbound_messages" ADD CONSTRAINT "inbound_routed_membership_fk" FOREIGN KEY ("tenant_id","routed_membership_id") REFERENCES "public"."memberships"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "tenants_subscription_update" ON "tenants" AS PERMISSIVE FOR UPDATE TO "app" USING (id = nullif(current_setting('app.tenant_id', true), '')::uuid and status <> 'closed') WITH CHECK (id = nullif(current_setting('app.tenant_id', true), '')::uuid and status <> 'closed');--> statement-breakpoint
CREATE POLICY "subscription_commands_tenant_isolation" ON "subscription_commands" AS PERMISSIVE FOR ALL TO "app" USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "subscription_effects_tenant_isolation" ON "subscription_effects" AS PERMISSIVE FOR ALL TO "app" USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "subscription_events_tenant_select" ON "subscription_events" AS PERMISSIVE FOR SELECT TO "app" USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "subscription_events_tenant_insert" ON "subscription_events" AS PERMISSIVE FOR INSERT TO "app" WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "subscription_intervals_tenant_select" ON "subscription_intervals" AS PERMISSIVE FOR SELECT TO "app" USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "subscription_intervals_tenant_insert" ON "subscription_intervals" AS PERMISSIVE FOR INSERT TO "app" WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "subscription_invoices_tenant_isolation" ON "subscription_invoices" AS PERMISSIVE FOR ALL TO "app" USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "subscription_packages_tenant_isolation" ON "subscription_packages" AS PERMISSIVE FOR ALL TO "app" USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "subscription_parts_tenant_isolation" ON "subscription_parts" AS PERMISSIVE FOR ALL TO "app" USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "subscription_purges_tenant_isolation" ON "subscription_purges" AS PERMISSIVE FOR ALL TO "app" USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "subscription_quotes_tenant_select" ON "subscription_quotes" AS PERMISSIVE FOR SELECT TO "app" USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "subscription_quotes_tenant_insert" ON "subscription_quotes" AS PERMISSIVE FOR INSERT TO "app" WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "subscription_routing_tenant_select" ON "subscription_routing" AS PERMISSIVE FOR SELECT TO "app" USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "subscription_routing_tenant_insert" ON "subscription_routing" AS PERMISSIVE FOR INSERT TO "app" WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "subscriptions_tenant_isolation" ON "subscriptions" AS PERMISSIVE FOR ALL TO "app" USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "subscriptions_auth_insert" ON "subscriptions" AS PERMISSIVE FOR INSERT TO "app_auth" WITH CHECK (true);
--> statement-breakpoint
-- O init concede CRUD por padrão ao app. Bancos legados podem não ter os mesmos defaults.
ALTER TABLE subscriptions FORCE ROW LEVEL SECURITY;
ALTER TABLE subscription_commands FORCE ROW LEVEL SECURITY;
ALTER TABLE subscription_effects FORCE ROW LEVEL SECURITY;
ALTER TABLE subscription_events FORCE ROW LEVEL SECURITY;
ALTER TABLE subscription_intervals FORCE ROW LEVEL SECURITY;
ALTER TABLE subscription_invoices FORCE ROW LEVEL SECURITY;
ALTER TABLE subscription_packages FORCE ROW LEVEL SECURITY;
ALTER TABLE subscription_parts FORCE ROW LEVEL SECURITY;
ALTER TABLE subscription_purges FORCE ROW LEVEL SECURITY;
ALTER TABLE subscription_quotes FORCE ROW LEVEL SECURITY;
ALTER TABLE subscription_routing FORCE ROW LEVEL SECURITY;
-- Só os gatilhos gravam nestes históricos. Os papéis técnicos não consultam os contadores globais.
REVOKE ALL ON SEQUENCE subscription_intervals_ordinal_seq, subscription_routing_ordinal_seq
 FROM PUBLIC, app, app_auth, app_internal, app_ingest;
REVOKE ALL ON subscriptions, subscription_commands, subscription_effects, subscription_events,
 subscription_intervals, subscription_invoices, subscription_packages, subscription_parts,
 subscription_purges, subscription_quotes, subscription_routing FROM PUBLIC, app, app_auth, app_internal, app_ingest;
GRANT SELECT ON subscriptions, subscription_intervals, subscription_routing, subscription_purges TO app;
GRANT SELECT, INSERT ON subscription_commands, subscription_effects, subscription_events,
 subscription_invoices, subscription_quotes, subscription_packages, subscription_parts TO app;
GRANT UPDATE (status, next_action) ON subscription_commands TO app;
GRANT UPDATE (status, paid_at) ON subscription_invoices TO app;
GRANT UPDATE (due_at, attempts, completed_at) ON subscription_effects TO app;
GRANT UPDATE (status, error_code, notified_at, delivery_until) ON subscription_packages TO app;
GRANT UPDATE (file_key, expires_at, link_hash, link_expires_at) ON subscription_parts TO app;
GRANT UPDATE (plan, status) ON tenants TO app;
GRANT UPDATE (billing_kind, subscription_ref, version, last_sequence, billing_cycle, contracted_units,
 next_billing_on, payment_method_label, scheduled_change, restriction_reason, cancellation_id,
 canceled_at, canceled_by, cancellation_reason, cancellation_text, reconcile_at) ON subscriptions TO app;
GRANT INSERT (id, tenant_id, created_at) ON subscriptions TO app_auth;
--> statement-breakpoint
-- UUID v7 para os registros criados pelos gatilhos no PostgreSQL 16 (sem extensão).
CREATE FUNCTION subscription_history_id() RETURNS uuid LANGUAGE sql VOLATILE
 SET search_path = pg_catalog, pg_temp AS $$
 SELECT (lpad(to_hex(floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint),12,'0')
      || '7' || substr(replace(gen_random_uuid()::text,'-',''),14))::uuid
$$;
REVOKE ALL ON FUNCTION subscription_history_id() FROM PUBLIC;
--> statement-breakpoint
-- Inventário agregado antes da conversão. Não expõe nome, código, telefone nem texto de plano desconhecido.
DO $$
DECLARE inventory record;
BEGIN
 SELECT count(*) FILTER (WHERE plan NOT IN ('trial','essential','professional','founder')) AS unknown_plan,
        count(*) FILTER (WHERE plan <> 'trial') AS unconfirmed,
        count(*) FILTER (WHERE trial_started_at IS NULL OR trial_ends_at IS NULL) AS missing_dates,
        count(*) FILTER (WHERE trial_started_at >= trial_ends_at OR trial_started_at > now()) AS invalid_dates,
        count(*) FILTER (WHERE status IN ('read_only','canceled')) AS restricted
 INTO inventory FROM tenants;
 RAISE NOTICE 'F9: planos desconhecidos %, sem confirmação %, datas ausentes %, datas inválidas %, restrições %',
   inventory.unknown_plan, inventory.unconfirmed, inventory.missing_dates, inventory.invalid_dates, inventory.restricted;
END $$;
--> statement-breakpoint
INSERT INTO subscriptions (id, tenant_id, billing_kind, restriction_reason)
SELECT subscription_history_id(), id,
       CASE WHEN valid_trial THEN 'trial' ELSE 'unresolved' END,
       CASE WHEN status = 'closed' THEN NULL
            WHEN status = 'read_only' THEN 'unknown'
            WHEN status = 'canceled' OR NOT valid_trial THEN 'inconsistent' END
FROM (SELECT id, status, (status <> 'closed' AND plan='trial' AND trial_started_at IS NOT NULL
       AND trial_ends_at IS NOT NULL AND trial_started_at <= now() AND trial_ends_at > trial_started_at) AS valid_trial
      FROM tenants) AS legacy;
--> statement-breakpoint
-- Um único retrato para releitura após o lock e histórico por instante. Sem referências ou valores de cobrança.
CREATE FUNCTION subscription_snapshot(company uuid) RETURNS jsonb LANGUAGE sql STABLE
 SET search_path = pg_catalog, pg_temp AS $$
 SELECT jsonb_build_object('status',t.status,'restrictionReason',s.restriction_reason,'canceledAt',s.canceled_at,
   'billing', CASE
    WHEN s.billing_kind IN ('trial','pending') AND t.plan='trial' THEN
      jsonb_build_object('kind',s.billing_kind,'trialStartedAt',t.trial_started_at,'trialEndsAt',t.trial_ends_at)
    WHEN s.billing_kind='contract' AND t.plan IN ('essential','professional','founder') THEN
      jsonb_build_object('kind','contract','plan',t.plan,'billingCycle',s.billing_cycle,'contractedUnits',s.contracted_units,
        'oldestOpenDueOn',(SELECT min(due_on) FROM public.subscription_invoices WHERE tenant_id=t.id AND status='open'))
    ELSE jsonb_build_object('kind','unresolved') END)
 FROM public.tenants t LEFT JOIN public.subscriptions s ON s.tenant_id=t.id WHERE t.id=company
$$;
REVOKE ALL ON FUNCTION subscription_snapshot(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION subscription_snapshot(uuid) TO app;
--> statement-breakpoint
-- Histórico de intervalos aberto pela mudança. O próximo registro fecha o anterior.
CREATE FUNCTION record_subscription_interval() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path = pg_catalog, pg_temp AS $$
DECLARE company uuid;
BEGIN
 IF TG_TABLE_NAME='tenants' THEN company:=NEW.id; ELSE company:=NEW.tenant_id; END IF;
 INSERT INTO public.subscription_intervals(id,tenant_id,valid_from,snapshot)
 VALUES (public.subscription_history_id(),company,clock_timestamp(),public.subscription_snapshot(company));
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION record_subscription_interval() FROM PUBLIC;
CREATE TRIGGER subscription_history AFTER INSERT OR UPDATE OF billing_kind,billing_cycle,contracted_units,
  restriction_reason,canceled_at ON subscriptions FOR EACH ROW EXECUTE FUNCTION record_subscription_interval();
CREATE TRIGGER tenant_subscription_history AFTER UPDATE OF plan,status,trial_started_at,trial_ends_at
 ON tenants FOR EACH ROW EXECUTE FUNCTION record_subscription_interval();
CREATE TRIGGER invoice_subscription_history AFTER INSERT OR UPDATE OF status,due_on ON subscription_invoices
 FOR EACH ROW EXECUTE FUNCTION record_subscription_interval();
INSERT INTO subscription_intervals (id,tenant_id,valid_from,snapshot)
 SELECT subscription_history_id(),id,statement_timestamp(),subscription_snapshot(id) FROM tenants;
--> statement-breakpoint
-- Somente política do painel. Sem plano, valores, vencimentos, motivo, referência nem dados de outros vínculos.
CREATE FUNCTION panel_account_access(member uuid, person uuid) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER
 SET search_path = pg_catalog, pg_temp AS $$
 SELECT jsonb_build_object('status',t.status,'canceledAt',s.canceled_at,
   'restrictionReason',s.restriction_reason,
   'trialStartedAt',CASE WHEN t.plan='trial' AND s.billing_kind IN ('trial','pending') THEN t.trial_started_at END,
   'trialEndsAt',CASE WHEN t.plan='trial' AND s.billing_kind IN ('trial','pending') THEN t.trial_ends_at END,
   'contractWritable',CASE WHEN t.plan IN ('essential','professional','founder') AND s.billing_kind='contract'
      THEN NOT EXISTS(SELECT 1 FROM public.subscription_invoices i WHERE i.tenant_id=t.id AND i.status='open'
        AND i.due_on < (statement_timestamp() AT TIME ZONE 'America/Sao_Paulo')::date - 7) END)
 FROM public.memberships m JOIN public.tenants t ON t.id=m.tenant_id
 LEFT JOIN public.subscriptions s ON s.tenant_id=t.id
 WHERE m.id=member AND m.user_id=person AND m.status IN ('active','invited') AND m.deactivated_at IS NULL
$$;
REVOKE ALL ON FUNCTION panel_account_access(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION panel_account_access(uuid,uuid) TO app_auth;
--> statement-breakpoint
-- Um fato por linha de origem: a mudança do vínculo não fotografa o nome de uma unidade
-- que outra transação pode estar alterando. Os nomes ficam somente nos fatos de empresa/unidade.
CREATE FUNCTION routing_membership_fact(m public.memberships) RETURNS jsonb LANGUAGE sql STABLE
 SET search_path = pg_catalog, pg_temp AS $$
 SELECT jsonb_build_object('status',m.status,'deactivatedAt',m.deactivated_at,'role',m.role,
   'defaultUnitId',m.default_unit_id,'preferredAt',m.preferred_at,'createdAt',m.created_at,'allUnits',m.all_units)
$$;
REVOKE ALL ON FUNCTION routing_membership_fact(public.memberships) FROM PUBLIC;
CREATE FUNCTION routing_unit_fact(u public.units) RETURNS jsonb LANGUAGE sql STABLE
 SET search_path = pg_catalog, pg_temp AS $$
 SELECT jsonb_build_object('id',u.id,'name',u.name,'aliases',u.aliases,'status',u.status)
$$;
REVOKE ALL ON FUNCTION routing_unit_fact(public.units) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION record_subscription_route() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path = pg_catalog, pg_temp AS $$
BEGIN
 IF TG_TABLE_NAME='tenants' THEN
   INSERT INTO public.subscription_routing(id,tenant_id,valid_from,snapshot)
   VALUES(public.subscription_history_id(),NEW.id,clock_timestamp(),jsonb_build_object('tenantName',NEW.name));
 ELSIF TG_TABLE_NAME='units' THEN
   INSERT INTO public.subscription_routing(id,tenant_id,unit_id,valid_from,snapshot)
   VALUES(public.subscription_history_id(),NEW.tenant_id,NEW.id,clock_timestamp(),public.routing_unit_fact(NEW));
 ELSIF TG_TABLE_NAME='memberships' THEN
   INSERT INTO public.subscription_routing(id,tenant_id,membership_id,user_id,valid_from,snapshot)
   VALUES(public.subscription_history_id(),NEW.tenant_id,NEW.id,NEW.user_id,clock_timestamp(),public.routing_membership_fact(NEW));
 ELSE
   -- A chave do acesso é o par, não o ID da linha. Ao trocar o par, encerrar também o antigo.
   IF TG_OP='UPDATE' AND (OLD.tenant_id,OLD.membership_id,OLD.unit_id)=(NEW.tenant_id,NEW.membership_id,NEW.unit_id) THEN
     RETURN NULL;
   END IF;
   IF TG_OP IN ('UPDATE','DELETE') THEN
     INSERT INTO public.subscription_routing(id,tenant_id,membership_id,unit_id,valid_from,snapshot)
     VALUES(public.subscription_history_id(),OLD.tenant_id,OLD.membership_id,OLD.unit_id,clock_timestamp(),'{"linked":false}');
   END IF;
   IF TG_OP IN ('INSERT','UPDATE') THEN
     INSERT INTO public.subscription_routing(id,tenant_id,membership_id,unit_id,valid_from,snapshot)
     VALUES(public.subscription_history_id(),NEW.tenant_id,NEW.membership_id,NEW.unit_id,clock_timestamp(),'{"linked":true}');
   END IF;
 END IF;
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION record_subscription_route() FROM PUBLIC;
CREATE TRIGGER subscription_membership_history AFTER INSERT OR UPDATE OF user_id,status,deactivated_at,role,
 default_unit_id,preferred_at,all_units ON memberships FOR EACH ROW EXECUTE FUNCTION record_subscription_route();
CREATE TRIGGER subscription_tenant_history AFTER INSERT OR UPDATE OF name ON tenants
 FOR EACH ROW EXECUTE FUNCTION record_subscription_route();
CREATE TRIGGER subscription_unit_history AFTER INSERT OR UPDATE OF status,name,aliases ON units
 FOR EACH ROW EXECUTE FUNCTION record_subscription_route();
CREATE TRIGGER subscription_link_history AFTER INSERT OR UPDATE OR DELETE ON membership_units
 FOR EACH ROW EXECUTE FUNCTION record_subscription_route();
--> statement-breakpoint
-- A primeira visão reconstruível começa na migração. Mensagens anteriores não têm prova de chegada.
INSERT INTO subscription_routing(id,tenant_id,valid_from,snapshot)
 SELECT subscription_history_id(),id,statement_timestamp(),jsonb_build_object('tenantName',name) FROM tenants;
INSERT INTO subscription_routing(id,tenant_id,unit_id,valid_from,snapshot)
 SELECT subscription_history_id(),tenant_id,id,statement_timestamp(),routing_unit_fact(u) FROM units u;
INSERT INTO subscription_routing(id,tenant_id,membership_id,user_id,valid_from,snapshot)
 SELECT subscription_history_id(),tenant_id,id,user_id,statement_timestamp(),routing_membership_fact(m) FROM memberships m;
INSERT INTO subscription_routing(id,tenant_id,membership_id,unit_id,valid_from,snapshot)
 SELECT subscription_history_id(),tenant_id,membership_id,unit_id,statement_timestamp(),'{"linked":true}' FROM membership_units;
--> statement-breakpoint
CREATE FUNCTION subscription_routes_at(person uuid, message uuid)
 RETURNS TABLE(tenant_id uuid,membership_id uuid,snapshot jsonb) LANGUAGE sql STABLE SECURITY DEFINER
 SET search_path = pg_catalog, pg_temp AS $$
 WITH arrival AS (
    SELECT i.received_at,i.arrival_snapshot::pg_snapshot AS visibility
    FROM public.inbound_messages i
    WHERE i.id=message AND i.arrival_user_id=person AND i.arrival_snapshot IS NOT NULL
 ), candidates AS (
    -- Reduz a busca por índice sem assumir que o vínculo ainda pertence a essa pessoa.
    SELECT DISTINCT h.tenant_id FROM public.subscription_routing h WHERE h.user_id=person
 ), facts AS MATERIALIZED (
    SELECT DISTINCT ON (h.tenant_id,h.membership_id,h.unit_id)
      h.tenant_id,h.membership_id,h.unit_id,h.user_id,h.snapshot
    FROM arrival a CROSS JOIN candidates c
    JOIN public.subscription_routing h ON h.tenant_id=c.tenant_id
    WHERE h.valid_from<=a.received_at AND pg_visible_in_snapshot(h.recorded_xid::xid8,a.visibility)
    ORDER BY h.tenant_id,h.membership_id,h.unit_id,h.ordinal DESC
 )
 SELECT m.tenant_id,m.membership_id,m.snapshot || t.snapshot || jsonb_build_object(
    'unitIds',coalesce(access.ids,'[]'::jsonb),'tenantUnits',coalesce(access.places,'[]'::jsonb))
 FROM facts m JOIN facts t ON t.tenant_id=m.tenant_id AND t.membership_id IS NULL AND t.unit_id IS NULL
 CROSS JOIN LATERAL (
   SELECT jsonb_agg(u.unit_id ORDER BY u.unit_id) AS ids,jsonb_agg(u.snapshot ORDER BY u.unit_id) AS places
   FROM facts u LEFT JOIN facts link ON link.tenant_id=u.tenant_id AND link.membership_id=m.membership_id AND link.unit_id=u.unit_id
   WHERE u.tenant_id=m.tenant_id AND u.membership_id IS NULL AND u.unit_id IS NOT NULL
     AND u.snapshot->>'status'='active'
     AND (m.snapshot->>'allUnits'='true' OR link.snapshot->>'linked'='true')
 ) AS access
 WHERE m.user_id=person AND m.membership_id IS NOT NULL AND m.unit_id IS NULL
$$;
REVOKE ALL ON FUNCTION subscription_routes_at(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION subscription_routes_at(uuid,uuid) TO app_ingest;
--> statement-breakpoint
-- A equipe da F10 só adquire a trava. Não recebe SELECT da assinatura nem permissão de alterar o plano.
CREATE FUNCTION lock_trial_subscription(company uuid) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
 SET search_path = pg_catalog, pg_temp AS $$
BEGIN
 PERFORM 1 FROM public.subscriptions WHERE tenant_id=company FOR UPDATE;
 IF NOT FOUND THEN RETURN false; END IF;
 RETURN EXISTS(SELECT 1 FROM public.tenants t JOIN public.subscriptions s ON s.tenant_id=t.id
   WHERE t.id=company AND t.plan='trial' AND t.status IN ('active','read_only')
     AND s.billing_kind IN ('trial','pending') AND s.canceled_at IS NULL);
END $$;
REVOKE ALL ON FUNCTION lock_trial_subscription(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION lock_trial_subscription(uuid) TO app_internal;
--> statement-breakpoint
CREATE FUNCTION subscription_deadlines() RETURNS TABLE(tenant_id uuid,due_at timestamptz) LANGUAGE sql STABLE
 SET search_path = pg_catalog, pg_temp AS $$
 SELECT s.tenant_id,least(s.reconcile_at,min(e.due_at)) FROM public.subscriptions s
 JOIN public.tenants t ON t.id=s.tenant_id LEFT JOIN public.subscription_effects e ON e.tenant_id=s.tenant_id AND e.completed_at IS NULL
 WHERE t.status<>'closed' GROUP BY s.tenant_id,s.reconcile_at
$$;
REVOKE ALL ON FUNCTION subscription_deadlines() FROM PUBLIC;
--> statement-breakpoint
-- Uma recusa e a primeira associação sobrevivem ao reprocessamento.
CREATE FUNCTION preserve_inbound_route() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
 -- Valide o titular ao associar. Uma troca posterior não pode impedir a gravação da recusa.
 IF NEW.routed_membership_id IS NOT NULL AND (TG_OP='INSERT' OR OLD.routed_membership_id IS NULL)
 AND (NEW.arrival_user_id IS DISTINCT FROM NEW.user_id OR NOT EXISTS (
   SELECT 1 FROM public.memberships m
   WHERE m.tenant_id=NEW.tenant_id AND m.user_id=NEW.user_id AND m.id=NEW.routed_membership_id
 )) THEN
   RAISE EXCEPTION 'invalid inbound membership' USING ERRCODE='23514';
 END IF;
 IF TG_OP='INSERT' THEN RETURN NEW; END IF;
 IF OLD.arrival_user_id IS DISTINCT FROM NEW.arrival_user_id OR OLD.wa_id IS DISTINCT FROM NEW.wa_id OR
   OLD.arrival_snapshot IS DISTINCT FROM NEW.arrival_snapshot OR OLD.received_at IS DISTINCT FROM NEW.received_at OR
   (OLD.write_blocked AND NOT NEW.write_blocked) OR
   (OLD.routed_membership_id IS NOT NULL AND
    (NEW.tenant_id,NEW.user_id,NEW.routed_membership_id) IS DISTINCT FROM (OLD.tenant_id,OLD.user_id,OLD.routed_membership_id)) THEN
   RAISE EXCEPTION 'invalid inbound route' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER preserve_inbound_route BEFORE INSERT OR UPDATE ON inbound_messages
 FOR EACH ROW EXECUTE FUNCTION preserve_inbound_route();
