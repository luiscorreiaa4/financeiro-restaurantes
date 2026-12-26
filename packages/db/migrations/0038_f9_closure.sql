CREATE INDEX "outbound_messages_inbound_idx" ON "outbound_messages" USING btree ("inbound_message_id");--> statement-breakpoint
CREATE INDEX "ai_usage_inbound_idx" ON "ai_usage" USING btree ("inbound_message_id");
--> statement-breakpoint
-- RF37.R6. Conta encerrada não recebe dado novo, de nenhum papel. O fechamento trava a linha da
-- empresa (FOR UPDATE): a gravação em curso termina antes e é eliminada junto; a que chega depois
-- espera, relê a situação e é recusada. A FK sozinha deixaria passar, porque a lápide continua.
-- Fora daqui: internal_audit (trilha da equipe, sem dado do cliente), subscription_purges (prova),
-- subscription_intervals e subscription_routing (só gatilhos das tabelas de origem as escrevem) e
-- subscriptions (linha única por empresa).
CREATE FUNCTION refuse_closed_company() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path = pg_catalog, pg_temp AS $$
BEGIN
 IF (SELECT bool_or(locked.status='closed') FROM (
      SELECT t.status FROM public.tenants t
       WHERE t.id IN (SELECT a.tenant_id FROM added a) ORDER BY t.id FOR KEY SHARE) AS locked) THEN
   RAISE EXCEPTION 'account_closed' USING ERRCODE='23514';
 END IF;
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION refuse_closed_company() FROM PUBLIC, app, app_auth, app_internal, app_ingest;
--> statement-breakpoint
-- Mensagem recebida sem empresa que seria atribuída depois do encerramento.
CREATE FUNCTION refuse_closed_assignment() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path = pg_catalog, pg_temp AS $$
DECLARE situation text;
BEGIN
 SELECT t.status INTO situation FROM public.tenants t WHERE t.id=NEW.tenant_id FOR KEY SHARE;
 IF situation='closed' THEN RAISE EXCEPTION 'account_closed' USING ERRCODE='23514'; END IF;
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION refuse_closed_assignment() FROM PUBLIC, app, app_auth, app_internal, app_ingest;
CREATE TRIGGER refuse_closed_assignment AFTER UPDATE ON inbound_messages FOR EACH ROW
 WHEN (NEW.tenant_id IS NOT NULL AND OLD.tenant_id IS DISTINCT FROM NEW.tenant_id)
 EXECUTE FUNCTION refuse_closed_assignment();
--> statement-breakpoint
CREATE TRIGGER refuse_closed_company AFTER INSERT ON ai_usage REFERENCING NEW TABLE AS added
 FOR EACH STATEMENT EXECUTE FUNCTION refuse_closed_company();
CREATE TRIGGER refuse_closed_company AFTER INSERT ON audit_log REFERENCING NEW TABLE AS added
 FOR EACH STATEMENT EXECUTE FUNCTION refuse_closed_company();
CREATE TRIGGER refuse_closed_company AFTER INSERT ON categories REFERENCING NEW TABLE AS added
 FOR EACH STATEMENT EXECUTE FUNCTION refuse_closed_company();
CREATE TRIGGER refuse_closed_company AFTER INSERT ON entries REFERENCING NEW TABLE AS added
 FOR EACH STATEMENT EXECUTE FUNCTION refuse_closed_company();
CREATE TRIGGER refuse_closed_company AFTER INSERT ON entry_versions REFERENCING NEW TABLE AS added
 FOR EACH STATEMENT EXECUTE FUNCTION refuse_closed_company();
CREATE TRIGGER refuse_closed_company AFTER INSERT ON exports REFERENCING NEW TABLE AS added
 FOR EACH STATEMENT EXECUTE FUNCTION refuse_closed_company();
CREATE TRIGGER refuse_closed_company AFTER INSERT ON fee_reapplications REFERENCING NEW TABLE AS added
 FOR EACH STATEMENT EXECUTE FUNCTION refuse_closed_company();
CREATE TRIGGER refuse_closed_company AFTER INSERT ON fiscal_documents REFERENCING NEW TABLE AS added
 FOR EACH STATEMENT EXECUTE FUNCTION refuse_closed_company();
CREATE TRIGGER refuse_closed_company AFTER INSERT ON import_rows REFERENCING NEW TABLE AS added
 FOR EACH STATEMENT EXECUTE FUNCTION refuse_closed_company();
CREATE TRIGGER refuse_closed_company AFTER INSERT ON imports REFERENCING NEW TABLE AS added
 FOR EACH STATEMENT EXECUTE FUNCTION refuse_closed_company();
CREATE TRIGGER refuse_closed_company AFTER INSERT ON inbound_messages REFERENCING NEW TABLE AS added
 FOR EACH STATEMENT EXECUTE FUNCTION refuse_closed_company();
CREATE TRIGGER refuse_closed_company AFTER INSERT ON internal_alerts REFERENCING NEW TABLE AS added
 FOR EACH STATEMENT EXECUTE FUNCTION refuse_closed_company();
CREATE TRIGGER refuse_closed_company AFTER INSERT ON membership_units REFERENCING NEW TABLE AS added
 FOR EACH STATEMENT EXECUTE FUNCTION refuse_closed_company();
CREATE TRIGGER refuse_closed_company AFTER INSERT ON memberships REFERENCING NEW TABLE AS added
 FOR EACH STATEMENT EXECUTE FUNCTION refuse_closed_company();
CREATE TRIGGER refuse_closed_company AFTER INSERT ON outbound_messages REFERENCING NEW TABLE AS added
 FOR EACH STATEMENT EXECUTE FUNCTION refuse_closed_company();
CREATE TRIGGER refuse_closed_company AFTER INSERT ON owner_email_changes REFERENCING NEW TABLE AS added
 FOR EACH STATEMENT EXECUTE FUNCTION refuse_closed_company();
CREATE TRIGGER refuse_closed_company AFTER INSERT ON payment_methods REFERENCING NEW TABLE AS added
 FOR EACH STATEMENT EXECUTE FUNCTION refuse_closed_company();
CREATE TRIGGER refuse_closed_company AFTER INSERT ON pending_questions REFERENCING NEW TABLE AS added
 FOR EACH STATEMENT EXECUTE FUNCTION refuse_closed_company();
CREATE TRIGGER refuse_closed_company AFTER INSERT ON sales_channels REFERENCING NEW TABLE AS added
 FOR EACH STATEMENT EXECUTE FUNCTION refuse_closed_company();
CREATE TRIGGER refuse_closed_company AFTER INSERT ON subscription_commands REFERENCING NEW TABLE AS added
 FOR EACH STATEMENT EXECUTE FUNCTION refuse_closed_company();
CREATE TRIGGER refuse_closed_company AFTER INSERT ON subscription_effects REFERENCING NEW TABLE AS added
 FOR EACH STATEMENT EXECUTE FUNCTION refuse_closed_company();
CREATE TRIGGER refuse_closed_company AFTER INSERT ON subscription_events REFERENCING NEW TABLE AS added
 FOR EACH STATEMENT EXECUTE FUNCTION refuse_closed_company();
CREATE TRIGGER refuse_closed_company AFTER INSERT ON subscription_invoices REFERENCING NEW TABLE AS added
 FOR EACH STATEMENT EXECUTE FUNCTION refuse_closed_company();
CREATE TRIGGER refuse_closed_company AFTER INSERT ON subscription_packages REFERENCING NEW TABLE AS added
 FOR EACH STATEMENT EXECUTE FUNCTION refuse_closed_company();
CREATE TRIGGER refuse_closed_company AFTER INSERT ON subscription_parts REFERENCING NEW TABLE AS added
 FOR EACH STATEMENT EXECUTE FUNCTION refuse_closed_company();
CREATE TRIGGER refuse_closed_company AFTER INSERT ON subscription_quotes REFERENCING NEW TABLE AS added
 FOR EACH STATEMENT EXECUTE FUNCTION refuse_closed_company();
CREATE TRIGGER refuse_closed_company AFTER INSERT ON suppliers REFERENCING NEW TABLE AS added
 FOR EACH STATEMENT EXECUTE FUNCTION refuse_closed_company();
CREATE TRIGGER refuse_closed_company AFTER INSERT ON support_access_grants REFERENCING NEW TABLE AS added
 FOR EACH STATEMENT EXECUTE FUNCTION refuse_closed_company();
CREATE TRIGGER refuse_closed_company AFTER INSERT ON support_access_views REFERENCING NEW TABLE AS added
 FOR EACH STATEMENT EXECUTE FUNCTION refuse_closed_company();
CREATE TRIGGER refuse_closed_company AFTER INSERT ON tax_settings REFERENCING NEW TABLE AS added
 FOR EACH STATEMENT EXECUTE FUNCTION refuse_closed_company();
CREATE TRIGGER refuse_closed_company AFTER INSERT ON tenant_limit_overrides REFERENCING NEW TABLE AS added
 FOR EACH STATEMENT EXECUTE FUNCTION refuse_closed_company();
CREATE TRIGGER refuse_closed_company AFTER INSERT ON units REFERENCING NEW TABLE AS added
 FOR EACH STATEMENT EXECUTE FUNCTION refuse_closed_company();
CREATE TRIGGER refuse_closed_company AFTER INSERT ON whatsapp_opt_ins REFERENCING NEW TABLE AS added
 FOR EACH STATEMENT EXECUTE FUNCTION refuse_closed_company();
CREATE TRIGGER refuse_closed_company AFTER INSERT ON whatsapp_queries REFERENCING NEW TABLE AS added
 FOR EACH STATEMENT EXECUTE FUNCTION refuse_closed_company();
CREATE TRIGGER refuse_closed_company AFTER INSERT ON whatsapp_status_events REFERENCING NEW TABLE AS added
 FOR EACH STATEMENT EXECUTE FUNCTION refuse_closed_company();
