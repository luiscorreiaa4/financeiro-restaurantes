CREATE TABLE "owner_email_changes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"new_email" text NOT NULL,
	"code_hash" text NOT NULL,
	"identity_method" text NOT NULL,
	"identity_note" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"confirmed_at" timestamp with time zone,
	"requested_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "owner_email_changes_identity_method_check" CHECK (identity_method in ('video_call_document', 'company_data_and_phone', 'other')),
	CONSTRAINT "owner_email_changes_email_check" CHECK ("owner_email_changes"."new_email" = lower(btrim("owner_email_changes"."new_email"))),
	CONSTRAINT "owner_email_changes_note_check" CHECK (char_length(identity_note) between 1 and 500),
	CONSTRAINT "owner_email_changes_attempts_check" CHECK (attempts >= 0 and attempts <= 3),
	CONSTRAINT "owner_email_changes_expiry_check" CHECK (expires_at <= created_at + interval '15 minutes')
);
--> statement-breakpoint
ALTER TABLE "owner_email_changes" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "support_access_grants" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"granted_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoked_by" uuid,
	CONSTRAINT "support_access_grants_tenant_id_id_unique" UNIQUE("tenant_id","id"),
	CONSTRAINT "support_access_grants_expiry_check" CHECK ("support_access_grants"."expires_at" > "support_access_grants"."created_at")
);
--> statement-breakpoint
ALTER TABLE "support_access_grants" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "support_access_views" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"grant_id" uuid NOT NULL,
	"staff_user_id" uuid NOT NULL,
	"staff_name" text NOT NULL,
	"reason" text NOT NULL,
	"month" date NOT NULL,
	"viewed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "support_access_views_reason_check" CHECK (char_length(btrim(reason)) between 1 and 200),
	CONSTRAINT "support_access_views_month_check" CHECK (extract(day from "support_access_views"."month") = 1)
);
--> statement-breakpoint
ALTER TABLE "support_access_views" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "tenant_limit_overrides" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"ai_cost_limit_usd_micros" bigint,
	"cost_per_message_ref_usd_micros" bigint,
	"whatsapp_queries_per_month" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" uuid NOT NULL,
	CONSTRAINT "tenant_limit_overrides_tenant_unique" UNIQUE("tenant_id"),
	CONSTRAINT "tenant_limit_overrides_ai_cost_check" CHECK ("tenant_limit_overrides"."ai_cost_limit_usd_micros" >= 0),
	CONSTRAINT "tenant_limit_overrides_cost_per_message_check" CHECK ("tenant_limit_overrides"."cost_per_message_ref_usd_micros" >= 0),
	CONSTRAINT "tenant_limit_overrides_queries_check" CHECK ("tenant_limit_overrides"."whatsapp_queries_per_month" >= 0)
);
--> statement-breakpoint
ALTER TABLE "tenant_limit_overrides" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "owner_email_changes" ADD CONSTRAINT "owner_email_changes_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "owner_email_changes" ADD CONSTRAINT "owner_email_changes_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "owner_email_changes" ADD CONSTRAINT "owner_email_changes_requested_by_users_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "support_access_grants" ADD CONSTRAINT "support_access_grants_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "support_access_grants" ADD CONSTRAINT "support_access_grants_granted_by_users_id_fk" FOREIGN KEY ("granted_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "support_access_grants" ADD CONSTRAINT "support_access_grants_revoked_by_users_id_fk" FOREIGN KEY ("revoked_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "support_access_views" ADD CONSTRAINT "support_access_views_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "support_access_views" ADD CONSTRAINT "support_access_views_staff_user_id_users_id_fk" FOREIGN KEY ("staff_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "support_access_views" ADD CONSTRAINT "support_access_views_grant_fk" FOREIGN KEY ("tenant_id","grant_id") REFERENCES "public"."support_access_grants"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tenant_limit_overrides" ADD CONSTRAINT "tenant_limit_overrides_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tenant_limit_overrides" ADD CONSTRAINT "tenant_limit_overrides_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "owner_email_changes_user_idx" ON "owner_email_changes" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "support_access_grants_tenant_idx" ON "support_access_grants" USING btree ("tenant_id","expires_at");--> statement-breakpoint
CREATE INDEX "support_access_views_tenant_viewed_idx" ON "support_access_views" USING btree ("tenant_id","viewed_at");--> statement-breakpoint
CREATE POLICY "categories_internal_support_select" ON "categories" AS PERMISSIVE FOR SELECT TO "app_internal" USING (categories.is_sensitive = false
        and (categories.tenant_id is null or exists (select 1 from support_access_grants g where g.tenant_id = categories.tenant_id and g.revoked_at is null and g.expires_at > now())));--> statement-breakpoint
CREATE POLICY "payment_methods_internal_support_select" ON "payment_methods" AS PERMISSIVE FOR SELECT TO "app_internal" USING (exists (select 1 from support_access_grants g where g.tenant_id = payment_methods.tenant_id and g.revoked_at is null and g.expires_at > now()));--> statement-breakpoint
CREATE POLICY "entries_internal_support_select" ON "entries" AS PERMISSIVE FOR SELECT TO "app_internal" USING (exists (select 1 from support_access_grants g where g.tenant_id = entries.tenant_id and g.revoked_at is null and g.expires_at > now())
        and entries.deleted_at is null
        and (entries.category_id is null or exists (
          select 1 from categories c
           where c.id = entries.category_id
             and c.is_sensitive = false
             and (c.tenant_id is null or c.tenant_id = entries.tenant_id)
             and (c.parent_id is null or exists (select 1 from categories p where p.id = c.parent_id))
        )));--> statement-breakpoint
CREATE POLICY "tenants_internal_update" ON "tenants" AS PERMISSIVE FOR UPDATE TO "app_internal" USING (true) WITH CHECK (true);--> statement-breakpoint
CREATE POLICY "owner_email_changes_internal_select" ON "owner_email_changes" AS PERMISSIVE FOR SELECT TO "app_internal" USING (true);--> statement-breakpoint
CREATE POLICY "owner_email_changes_internal_insert" ON "owner_email_changes" AS PERMISSIVE FOR INSERT TO "app_internal" WITH CHECK (true);--> statement-breakpoint
CREATE POLICY "owner_email_changes_internal_update" ON "owner_email_changes" AS PERMISSIVE FOR UPDATE TO "app_internal" USING (true) WITH CHECK (true);--> statement-breakpoint
CREATE POLICY "support_access_grants_tenant_select" ON "support_access_grants" AS PERMISSIVE FOR SELECT TO "app" USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "support_access_grants_tenant_insert" ON "support_access_grants" AS PERMISSIVE FOR INSERT TO "app" WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
        and exists (
          select 1 from memberships m
           where m.tenant_id = support_access_grants.tenant_id
             and m.user_id = support_access_grants.granted_by
             and m.role = 'owner' and m.status = 'active'
        ));--> statement-breakpoint
CREATE POLICY "support_access_grants_tenant_update" ON "support_access_grants" AS PERMISSIVE FOR UPDATE TO "app" USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "support_access_grants_internal_select" ON "support_access_grants" AS PERMISSIVE FOR SELECT TO "app_internal" USING (true);--> statement-breakpoint
CREATE POLICY "support_access_views_tenant_select" ON "support_access_views" AS PERMISSIVE FOR SELECT TO "app" USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "support_access_views_internal_insert" ON "support_access_views" AS PERMISSIVE FOR INSERT TO "app_internal" WITH CHECK (exists (
        select 1 from support_access_grants g
         where g.id = support_access_views.grant_id
           and g.tenant_id = support_access_views.tenant_id
           and g.revoked_at is null and g.expires_at > now()
      ));--> statement-breakpoint
CREATE POLICY "tenant_limit_overrides_tenant_select" ON "tenant_limit_overrides" AS PERMISSIVE FOR SELECT TO "app" USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_limit_overrides_internal_select" ON "tenant_limit_overrides" AS PERMISSIVE FOR SELECT TO "app_internal" USING (true);--> statement-breakpoint
CREATE POLICY "tenant_limit_overrides_internal_insert" ON "tenant_limit_overrides" AS PERMISSIVE FOR INSERT TO "app_internal" WITH CHECK (true);--> statement-breakpoint
CREATE POLICY "tenant_limit_overrides_internal_update" ON "tenant_limit_overrides" AS PERMISSIVE FOR UPDATE TO "app_internal" USING (true) WITH CHECK (true);
--> statement-breakpoint
-- Parte que o drizzle-kit não gera: FORCE RLS e permissões (padrão da 0001, da 0011 e da 0033).
ALTER TABLE "tenant_limit_overrides" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "support_access_grants" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "support_access_views" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "owner_email_changes" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
-- O papel app ganha tudo por default privileges (init.sql): revoga antes de conceder.
REVOKE ALL ON "tenant_limit_overrides", "support_access_grants", "support_access_views", "owner_email_changes" FROM app, app_ingest;--> statement-breakpoint
-- Limites próprios (C3): o dono só lê; a equipe lê, cria e altera os limites (nunca id nem empresa, nunca apaga).
GRANT SELECT ON "tenant_limit_overrides" TO app;--> statement-breakpoint
GRANT SELECT, INSERT ON "tenant_limit_overrides" TO app_internal;--> statement-breakpoint
GRANT UPDATE ("ai_cost_limit_usd_micros", "cost_per_message_ref_usd_micros", "whatsapp_queries_per_month", "updated_at", "updated_by") ON "tenant_limit_overrides" TO app_internal;--> statement-breakpoint
-- Autorização do dono (C15): autoriza, renova e revoga; nunca apaga nem muda quem autorizou.
GRANT SELECT, INSERT ON "support_access_grants" TO app;--> statement-breakpoint
GRANT UPDATE ("revoked_at", "revoked_by", "expires_at") ON "support_access_grants" TO app;--> statement-breakpoint
-- A equipe só lê: a política de `entries` consulta esta tabela, que só tem metadado.
GRANT SELECT ON "support_access_grants" TO app_internal;--> statement-breakpoint
-- Trilha do dono (C14): a equipe só acrescenta; ninguém altera nem apaga.
GRANT SELECT ON "support_access_views" TO app;--> statement-breakpoint
GRANT INSERT ON "support_access_views" TO app_internal;--> statement-breakpoint
-- Troca de e-mail (C12): só a equipe. Atualiza tentativas, confirmação e validade; o código e o
-- e-mail pedido não mudam depois de gravados.
GRANT SELECT, INSERT ON "owner_email_changes" TO app_internal;--> statement-breakpoint
GRANT UPDATE ("attempts", "confirmed_at", "expires_at") ON "owner_email_changes" TO app_internal;--> statement-breakpoint
-- Regras da autorização que o CHECK não alcança (depende de now() e do valor antigo): vale no máximo
-- 24 h (mais 1 h de folga de relógio) e a revogação não se desfaz nem se reescreve. Sem dado na mensagem.
CREATE FUNCTION enforce_support_grant_rules() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.expires_at > now() + interval '25 hours' THEN
    RAISE EXCEPTION 'support access grant lasts at most 24 hours' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'UPDATE' AND (
    (OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at)
    OR (OLD.revoked_by IS NOT NULL AND NEW.revoked_by IS DISTINCT FROM OLD.revoked_by)
  ) THEN
    RAISE EXCEPTION 'support access grant revocation is final' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint
CREATE TRIGGER support_access_grants_rules
  BEFORE INSERT OR UPDATE ON "support_access_grants"
  FOR EACH ROW EXECUTE FUNCTION enforce_support_grant_rules();--> statement-breakpoint
-- Estender o teste (C24): só esta coluna de `tenants`.
GRANT UPDATE ("trial_ends_at") ON "tenants" TO app_internal;--> statement-breakpoint
-- Leitura de lançamentos pelo suporte (C14), coluna por coluna: sem fornecedor, autor, observação,
-- taxas, origem nem sinais. A política de cada tabela exige autorização vigente do dono e exclui
-- a categoria sensível. Coluna nova não entra sozinha. Sem INSERT, UPDATE nem DELETE.
GRANT SELECT ("id", "tenant_id", "unit_id", "type", "occurred_on", "description", "amount_cents", "category_id", "payment_method_id", "deleted_at") ON "entries" TO app_internal;--> statement-breakpoint
GRANT SELECT ("id", "tenant_id", "parent_id", "name", "is_sensitive") ON "categories" TO app_internal;--> statement-breakpoint
GRANT SELECT ("id", "tenant_id", "name") ON "payment_methods" TO app_internal;
