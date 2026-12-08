CREATE TABLE "import_rows" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"import_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"cells" jsonb NOT NULL,
	"occurred_on" date,
	"description" text DEFAULT '' NOT NULL,
	"amount_cents" bigint,
	"direction" text,
	"category_id" uuid,
	"payment_method_id" uuid,
	"sales_channel_id" uuid,
	"supplier_name" text,
	"orders" integer,
	"paid_on" date,
	"external_id" text,
	"status" text NOT NULL,
	"error_code" text,
	"decision" text NOT NULL,
	"flags" text[] DEFAULT '{}'::text[] NOT NULL,
	CONSTRAINT "import_rows_import_position_unique" UNIQUE("import_id","position"),
	CONSTRAINT "import_rows_direction_check" CHECK (direction in ('revenue', 'expense')),
	CONSTRAINT "import_rows_status_check" CHECK (status in ('ok', 'duplicate', 'error')),
	CONSTRAINT "import_rows_decision_check" CHECK (decision in ('import', 'skip'))
);
--> statement-breakpoint
ALTER TABLE "import_rows" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "imports" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"unit_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"status" text NOT NULL,
	"source" text NOT NULL,
	"inbound_message_id" uuid,
	"client_request_id" uuid,
	"file_key" text NOT NULL,
	"file_name" text NOT NULL,
	"file_sha256" text NOT NULL,
	"file_size" integer NOT NULL,
	"mapping" jsonb,
	"mapping_source" text,
	"preview" jsonb,
	"row_count" integer DEFAULT 0 NOT NULL,
	"imported_count" integer DEFAULT 0 NOT NULL,
	"duplicate_count" integer DEFAULT 0 NOT NULL,
	"error_count" integer DEFAULT 0 NOT NULL,
	"error_code" text,
	"version" integer DEFAULT 1 NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"confirmed_by" uuid,
	"confirmed_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"undone_by" uuid,
	"undone_at" timestamp with time zone,
	CONSTRAINT "imports_tenant_id_id_unique" UNIQUE("tenant_id","id"),
	CONSTRAINT "imports_kind_check" CHECK (kind in ('spreadsheet_entries', 'bank_statement', 'sales_report', 'nfe_xml')),
	CONSTRAINT "imports_status_check" CHECK (status in ('analyzing', 'awaiting_confirmation', 'importing', 'completed', 'failed', 'undone')),
	CONSTRAINT "imports_source_check" CHECK (source in ('web', 'whatsapp')),
	CONSTRAINT "imports_mapping_source_check" CHECK (mapping_source in ('ai', 'user'))
);
--> statement-breakpoint
ALTER TABLE "imports" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "entries" DROP CONSTRAINT "entries_origin_exclusive_check";--> statement-breakpoint
ALTER TABLE "fiscal_documents" ALTER COLUMN "inbound_message_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "entries" ADD COLUMN "import_id" uuid;--> statement-breakpoint
ALTER TABLE "fiscal_documents" ADD COLUMN "import_id" uuid;--> statement-breakpoint
ALTER TABLE "import_rows" ADD CONSTRAINT "import_rows_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "import_rows" ADD CONSTRAINT "import_rows_category_id_categories_id_fk" FOREIGN KEY ("category_id") REFERENCES "public"."categories"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "import_rows" ADD CONSTRAINT "import_rows_import_fk" FOREIGN KEY ("tenant_id","import_id") REFERENCES "public"."imports"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "import_rows" ADD CONSTRAINT "import_rows_payment_method_fk" FOREIGN KEY ("tenant_id","payment_method_id") REFERENCES "public"."payment_methods"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "import_rows" ADD CONSTRAINT "import_rows_sales_channel_fk" FOREIGN KEY ("tenant_id","sales_channel_id") REFERENCES "public"."sales_channels"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "imports" ADD CONSTRAINT "imports_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "imports" ADD CONSTRAINT "imports_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "imports" ADD CONSTRAINT "imports_confirmed_by_users_id_fk" FOREIGN KEY ("confirmed_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "imports" ADD CONSTRAINT "imports_undone_by_users_id_fk" FOREIGN KEY ("undone_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "imports" ADD CONSTRAINT "imports_unit_fk" FOREIGN KEY ("tenant_id","unit_id") REFERENCES "public"."units"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "imports" ADD CONSTRAINT "imports_inbound_message_fk" FOREIGN KEY ("tenant_id","inbound_message_id") REFERENCES "public"."inbound_messages"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "import_rows_tenant_import_idx" ON "import_rows" USING btree ("tenant_id","import_id","position");--> statement-breakpoint
CREATE UNIQUE INDEX "imports_client_request_unique" ON "imports" USING btree ("tenant_id","created_by","client_request_id") WHERE "imports"."client_request_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "imports_inbound_message_unique" ON "imports" USING btree ("tenant_id","inbound_message_id") WHERE "imports"."inbound_message_id" is not null;--> statement-breakpoint
CREATE INDEX "imports_created_idx" ON "imports" USING btree ("tenant_id","created_at");--> statement-breakpoint
ALTER TABLE "entries" ADD CONSTRAINT "entries_import_fk" FOREIGN KEY ("tenant_id","import_id") REFERENCES "public"."imports"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fiscal_documents" ADD CONSTRAINT "fiscal_documents_import_fk" FOREIGN KEY ("tenant_id","import_id") REFERENCES "public"."imports"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "entries_import_position_unique" ON "entries" USING btree ("import_id","position") WHERE "entries"."import_id" is not null;--> statement-breakpoint
ALTER TABLE "entries" ADD CONSTRAINT "entries_origin_exclusive_check" CHECK (num_nonnulls("entries"."inbound_message_id", "entries"."client_request_id", "entries"."import_id") <= 1);--> statement-breakpoint
ALTER TABLE "fiscal_documents" ADD CONSTRAINT "fiscal_documents_origin_check" CHECK (num_nonnulls("fiscal_documents"."inbound_message_id", "fiscal_documents"."import_id") = 1);--> statement-breakpoint
CREATE POLICY "import_rows_tenant_isolation" ON "import_rows" AS PERMISSIVE FOR ALL TO "app" USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "imports_tenant_isolation" ON "imports" AS PERMISSIVE FOR ALL TO "app" USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
-- Parte que o drizzle-kit não gera: FORCE RLS, permissões e gatilho (padrão da 0001 e da 0021).
ALTER TABLE "imports" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "import_rows" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
-- O lote nunca é apagado (fica como registro, como em `exports`). Só as linhas podem ser: a análise
-- as apaga e reescreve.
REVOKE ALL ON "imports", "import_rows" FROM app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "imports" TO app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "import_rows" TO app;--> statement-breakpoint
-- Categoria da linha: do sistema ou da própria empresa, com a mesma função dos lançamentos (0001).
CREATE TRIGGER import_rows_category_scope
  BEFORE INSERT OR UPDATE OF category_id, tenant_id ON "import_rows"
  FOR EACH ROW EXECUTE FUNCTION enforce_entry_category_scope();
