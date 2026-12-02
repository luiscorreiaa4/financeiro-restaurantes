CREATE TABLE "whatsapp_queries" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"inbound_message_id" uuid NOT NULL,
	"query_kind" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "whatsapp_queries_inbound_message_unique" UNIQUE("inbound_message_id"),
	CONSTRAINT "whatsapp_queries_kind_check" CHECK (query_kind in ('summary', 'my_entries'))
);
--> statement-breakpoint
ALTER TABLE "whatsapp_queries" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "outbound_messages" DROP CONSTRAINT "outbound_messages_purpose_check";--> statement-breakpoint
DROP INDEX "outbound_messages_once_per_inbound_idx";--> statement-breakpoint
ALTER TABLE "whatsapp_queries" ADD CONSTRAINT "whatsapp_queries_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "whatsapp_queries" ADD CONSTRAINT "whatsapp_queries_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "whatsapp_queries" ADD CONSTRAINT "whatsapp_queries_inbound_message_fk" FOREIGN KEY ("tenant_id","inbound_message_id") REFERENCES "public"."inbound_messages"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "whatsapp_queries_tenant_created_idx" ON "whatsapp_queries" USING btree ("tenant_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "outbound_messages_once_per_inbound_idx" ON "outbound_messages" USING btree ("inbound_message_id","purpose") WHERE "outbound_messages"."purpose" in ('confirmation', 'question', 'report');--> statement-breakpoint
ALTER TABLE "outbound_messages" ADD CONSTRAINT "outbound_messages_purpose_check" CHECK (purpose in ('confirmation', 'question', 'help', 'notice', 'report'));--> statement-breakpoint
CREATE POLICY "whatsapp_queries_tenant_select" ON "whatsapp_queries" AS PERMISSIVE FOR SELECT TO "app" USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "whatsapp_queries_tenant_insert" ON "whatsapp_queries" AS PERMISSIVE FOR INSERT TO "app" WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
-- Parte que o drizzle-kit não gera: FORCE RLS e permissões (mesmo padrão da 0003).
ALTER TABLE "whatsapp_queries" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
-- Histórico da cota: o papel `app` lê e acrescenta, nunca altera nem apaga.
REVOKE UPDATE, DELETE ON "whatsapp_queries" FROM app;
