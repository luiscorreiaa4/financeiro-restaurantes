ALTER TABLE "import_rows" DROP CONSTRAINT "import_rows_decision_check";--> statement-breakpoint
ALTER TABLE "import_rows" ADD COLUMN "match_entry_id" uuid;--> statement-breakpoint
ALTER TABLE "import_rows" ADD COLUMN "match_kind" text;--> statement-breakpoint
ALTER TABLE "import_rows" ADD COLUMN "candidate_entry_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL;--> statement-breakpoint
ALTER TABLE "import_rows" ADD COLUMN "match_flagged" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "import_rows" ADD CONSTRAINT "import_rows_match_entry_fk" FOREIGN KEY ("tenant_id","match_entry_id") REFERENCES "public"."entries"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "import_rows_tenant_match_idx" ON "import_rows" USING btree ("tenant_id","match_entry_id") WHERE "import_rows"."match_entry_id" is not null;--> statement-breakpoint
CREATE INDEX "import_rows_tenant_external_idx" ON "import_rows" USING btree ("tenant_id","external_id") WHERE "import_rows"."external_id" is not null;--> statement-breakpoint
ALTER TABLE "import_rows" ADD CONSTRAINT "import_rows_match_kind_check" CHECK (match_kind in ('exact', 'near'));--> statement-breakpoint
ALTER TABLE "import_rows" ADD CONSTRAINT "import_rows_decision_check" CHECK (decision in ('import', 'skip', 'reconcile'));