ALTER TABLE "fiscal_documents" DROP CONSTRAINT "fiscal_documents_source_check";--> statement-breakpoint
ALTER TABLE "inbound_messages" DROP CONSTRAINT "inbound_messages_type_check";--> statement-breakpoint
ALTER TABLE "fiscal_documents" ADD COLUMN "issuer_cnpj" text;--> statement-breakpoint
ALTER TABLE "fiscal_documents" ADD COLUMN "issued_on" date;--> statement-breakpoint
ALTER TABLE "fiscal_documents" ADD COLUMN "total_cents" bigint;--> statement-breakpoint
ALTER TABLE "fiscal_documents" ADD COLUMN "items" jsonb;--> statement-breakpoint
ALTER TABLE "fiscal_documents" ADD COLUMN "installments" jsonb;--> statement-breakpoint
ALTER TABLE "fiscal_documents" ADD COLUMN "file_key" text;--> statement-breakpoint
ALTER TABLE "fiscal_documents" ADD CONSTRAINT "fiscal_documents_nfe_xml_check" CHECK ("fiscal_documents"."source" <> 'nfe_xml' or ("fiscal_documents"."issuer_cnpj" is not null and "fiscal_documents"."issued_on" is not null and "fiscal_documents"."total_cents" is not null and "fiscal_documents"."items" is not null and "fiscal_documents"."file_key" is not null));--> statement-breakpoint
ALTER TABLE "fiscal_documents" ADD CONSTRAINT "fiscal_documents_source_check" CHECK (source in ('qrcode_sefaz', 'ai_reading', 'nfe_xml'));--> statement-breakpoint
ALTER TABLE "inbound_messages" ADD CONSTRAINT "inbound_messages_type_check" CHECK (type in ('text', 'audio', 'image', 'document', 'unsupported'));