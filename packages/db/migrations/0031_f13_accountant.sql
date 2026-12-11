ALTER TABLE "users" ADD COLUMN "accounting_office" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "crc" text;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_accounting_office_length_check" CHECK (char_length("users"."accounting_office") <= 120);--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_crc_length_check" CHECK (char_length("users"."crc") <= 20);--> statement-breakpoint
-- Parte que o drizzle-kit não gera: `app_auth` passa a ler o CNPJ para a lista de empresas do
-- contador (F13a, DD-51). Razão social e o resto continuam fora do alcance (GRANT por coluna, 0017).
GRANT SELECT ("cnpj") ON "tenants" TO app_auth;
