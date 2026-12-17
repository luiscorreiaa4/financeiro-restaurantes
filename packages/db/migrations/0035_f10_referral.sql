CREATE TABLE "referral_codes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"code" text NOT NULL,
	"partner_name" text NOT NULL,
	"partner_kind" text NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	CONSTRAINT "referral_codes_code_unique" UNIQUE("code"),
	CONSTRAINT "referral_codes_code_check" CHECK ("referral_codes"."code" ~ '^[A-Z0-9-]{3,32}$'),
	CONSTRAINT "referral_codes_partner_kind_check" CHECK (partner_kind in ('accountant', 'other'))
);
--> statement-breakpoint
ALTER TABLE "referral_codes" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "referral_code_id" uuid;--> statement-breakpoint
ALTER TABLE "referral_codes" ADD CONSTRAINT "referral_codes_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tenants" ADD CONSTRAINT "tenants_referral_code_id_referral_codes_id_fk" FOREIGN KEY ("referral_code_id") REFERENCES "public"."referral_codes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "referral_codes_auth_select" ON "referral_codes" AS PERMISSIVE FOR SELECT TO "app_auth" USING (true);--> statement-breakpoint
CREATE POLICY "referral_codes_internal_select" ON "referral_codes" AS PERMISSIVE FOR SELECT TO "app_internal" USING (true);--> statement-breakpoint
CREATE POLICY "referral_codes_internal_insert" ON "referral_codes" AS PERMISSIVE FOR INSERT TO "app_internal" WITH CHECK (true);--> statement-breakpoint
CREATE POLICY "referral_codes_internal_update" ON "referral_codes" AS PERMISSIVE FOR UPDATE TO "app_internal" USING (true) WITH CHECK (true);
--> statement-breakpoint
-- Parte que o drizzle-kit não gera: FORCE RLS e permissões (padrão da 0001, da 0011 e da 0033).
ALTER TABLE "referral_codes" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
-- O papel app ganha tudo por default privileges (init.sql): revoga antes de conceder. A tabela é
-- global (sem tenant_id) e a empresa não a vê: nem GRANT nem política para `app` e `app_ingest`.
REVOKE ALL ON "referral_codes" FROM app, app_ingest;--> statement-breakpoint
-- Cadastro (RF01.R14): confere o código digitado, só id, code e active. Não grava.
GRANT SELECT ("id", "code", "active") ON "referral_codes" TO app_auth;--> statement-breakpoint
-- Equipe: lê tudo, cria e altera só o nome do parceiro e a situação (o código não muda, ninguém apaga).
GRANT SELECT, INSERT ON "referral_codes" TO app_internal;--> statement-breakpoint
GRANT UPDATE ("partner_name", "active") ON "referral_codes" TO app_internal;--> statement-breakpoint
-- Origem da conta: a equipe lê a coluna nova de `tenants`, que tem GRANT por coluna desde a 0033.
-- O INSERT do `app_auth` em `tenants` é de tabela inteira (0014): a coluna já entra.
GRANT SELECT ("referral_code_id") ON "tenants" TO app_internal;
