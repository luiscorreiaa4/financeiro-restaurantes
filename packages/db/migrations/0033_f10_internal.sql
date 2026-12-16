-- Papel do painel interno (RF38). Em banco novo o init.sql já o cria com login; no existente ele
-- nasce sem login e recebe a senha fora do git. Precisa existir antes das políticas abaixo.
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'app_internal') THEN
    CREATE ROLE app_internal NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO app_internal', current_database());
END
$$;--> statement-breakpoint
GRANT USAGE ON SCHEMA public TO app_internal;--> statement-breakpoint
CREATE TABLE "two_factors" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"secret" text NOT NULL,
	"backup_codes" text NOT NULL,
	"verified" boolean DEFAULT true NOT NULL,
	"failed_verification_count" integer DEFAULT 0 NOT NULL,
	"locked_until" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "two_factors" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "internal_alerts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"month" date NOT NULL,
	"value_usd_micros" bigint NOT NULL,
	"threshold_usd_micros" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "internal_alerts_tenant_kind_month_unique" UNIQUE("tenant_id","kind","month"),
	CONSTRAINT "internal_alerts_kind_check" CHECK (kind in ('monthly_cost', 'cost_per_message')),
	CONSTRAINT "internal_alerts_month_check" CHECK (extract(day from "internal_alerts"."month") = 1)
);
--> statement-breakpoint
ALTER TABLE "internal_alerts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "internal_audit" (
	"id" uuid PRIMARY KEY NOT NULL,
	"actor_user_id" uuid NOT NULL,
	"action" text NOT NULL,
	"tenant_id" uuid,
	"target" text,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "internal_audit" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "second_factor_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "two_factor_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "two_factors" ADD CONSTRAINT "two_factors_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "internal_alerts" ADD CONSTRAINT "internal_alerts_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "internal_audit" ADD CONSTRAINT "internal_audit_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "internal_audit" ADD CONSTRAINT "internal_audit_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "two_factors_user_id_idx" ON "two_factors" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "internal_audit_tenant_created_idx" ON "internal_audit" USING btree ("tenant_id","created_at");--> statement-breakpoint
CREATE POLICY "inbound_messages_internal_select" ON "inbound_messages" AS PERMISSIVE FOR SELECT TO "app_internal" USING (true);--> statement-breakpoint
CREATE POLICY "whatsapp_queries_internal_select" ON "whatsapp_queries" AS PERMISSIVE FOR SELECT TO "app_internal" USING (true);--> statement-breakpoint
CREATE POLICY "whatsapp_status_events_internal_select" ON "whatsapp_status_events" AS PERMISSIVE FOR SELECT TO "app_internal" USING (true);--> statement-breakpoint
CREATE POLICY "ai_usage_internal_select" ON "ai_usage" AS PERMISSIVE FOR SELECT TO "app_internal" USING (true);--> statement-breakpoint
CREATE POLICY "memberships_internal_select" ON "memberships" AS PERMISSIVE FOR SELECT TO "app_internal" USING (true);--> statement-breakpoint
CREATE POLICY "tenants_internal_select" ON "tenants" AS PERMISSIVE FOR SELECT TO "app_internal" USING (true);--> statement-breakpoint
CREATE POLICY "units_internal_select" ON "units" AS PERMISSIVE FOR SELECT TO "app_internal" USING (true);--> statement-breakpoint
CREATE POLICY "users_internal_select" ON "users" AS PERMISSIVE FOR SELECT TO "app_internal" USING (true);--> statement-breakpoint
CREATE POLICY "two_factors_auth" ON "two_factors" AS PERMISSIVE FOR ALL TO "app_auth" USING (true) WITH CHECK (true);--> statement-breakpoint
CREATE POLICY "internal_alerts_tenant_insert" ON "internal_alerts" AS PERMISSIVE FOR INSERT TO "app" WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "internal_alerts_internal_select" ON "internal_alerts" AS PERMISSIVE FOR SELECT TO "app_internal" USING (true);--> statement-breakpoint
CREATE POLICY "internal_audit_internal_select" ON "internal_audit" AS PERMISSIVE FOR SELECT TO "app_internal" USING (true);--> statement-breakpoint
CREATE POLICY "internal_audit_internal_insert" ON "internal_audit" AS PERMISSIVE FOR INSERT TO "app_internal" WITH CHECK (true);--> statement-breakpoint
-- Parte que o drizzle-kit não gera: FORCE RLS e permissões (padrão da 0001 e da 0011).
ALTER TABLE "two_factors" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "internal_alerts" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "internal_audit" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
-- O papel app ganha tudo por default privileges (init.sql): revoga antes de conceder.
REVOKE ALL ON "two_factors", "internal_alerts", "internal_audit" FROM app, app_ingest;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "two_factors" TO app_auth;--> statement-breakpoint
-- Sem SELECT para o app: o insert idempotente é ON CONFLICT DO NOTHING sem alvo.
GRANT INSERT ON "internal_alerts" TO app;--> statement-breakpoint
GRANT SELECT ON "internal_alerts" TO app_internal;--> statement-breakpoint
GRANT SELECT, INSERT ON "internal_audit" TO app_internal;--> statement-breakpoint
REVOKE UPDATE, DELETE ON "internal_audit" FROM app_internal;--> statement-breakpoint
-- Só metadado, coluna por coluna (RF38.R2): texto, transcrição, mídia, raw e remetente das
-- mensagens ficam de fora, e o banco recusa. Coluna nova não entra sozinha.
GRANT SELECT ("id", "name", "cnpj", "plan", "status", "trial_started_at", "trial_ends_at", "created_at") ON "tenants" TO app_internal;--> statement-breakpoint
GRANT SELECT ("id", "tenant_id", "name", "status") ON "units" TO app_internal;--> statement-breakpoint
GRANT SELECT ("tenant_id", "user_id", "role", "status") ON "memberships" TO app_internal;--> statement-breakpoint
GRANT SELECT ("id", "name", "email", "phone_e164") ON "users" TO app_internal;--> statement-breakpoint
GRANT SELECT ("id", "tenant_id", "inbound_message_id", "provider", "model", "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "audio_seconds", "cost_usd_micros", "created_at") ON "ai_usage" TO app_internal;--> statement-breakpoint
GRANT SELECT ("id", "tenant_id", "type", "status", "error", "received_at", "updated_at") ON "inbound_messages" TO app_internal;--> statement-breakpoint
GRANT SELECT ("tenant_id", "status", "error_code", "error_title", "occurred_at", "received_at") ON "whatsapp_status_events" TO app_internal;--> statement-breakpoint
GRANT SELECT ("tenant_id", "created_at") ON "whatsapp_queries" TO app_internal;--> statement-breakpoint
-- "Último lançamento" da lista de contas, sem GRANT nem política em `entries`: políticas do mesmo
-- papel se somam com OU, e um USING (true) ali anularia a do acesso autorizado pelo dono (C25).
-- SECURITY DEFINER: a dona é o admin da migration, que ignora a RLS; devolve só o max por empresa.
-- row_security = off: se a dona não ignorar a RLS (sem BYPASSRLS), dá erro em vez de lista vazia.
CREATE FUNCTION "public"."internal_last_entry_at"()
RETURNS TABLE (tenant_id uuid, last_entry_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
SET row_security = off
AS $$
  SELECT e.tenant_id, max(e.created_at)
    FROM public.entries e
   WHERE e.deleted_at IS NULL
   GROUP BY e.tenant_id
$$;--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION "public"."internal_last_entry_at"() FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "public"."internal_last_entry_at"() TO app_internal;
