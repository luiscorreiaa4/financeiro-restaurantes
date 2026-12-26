-- RF05/RF36. Contrato do chamador: withTenant, assinatura FOR UPDATE,
-- revalidação de situação/ator/capacidade, vínculo e só então usuário global.
-- Sem privilégio geral sobre users ou sobre os dados de autenticação.
CREATE FUNCTION invite_new_contact(company uuid, actor uuid, person uuid, link uuid,
  display_name text, email text, phone text, member_role text, all_units boolean,
  panel_access boolean, default_unit uuid, permissions jsonb, invited_at timestamptz)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF company IS DISTINCT FROM nullif(current_setting('app.tenant_id',true),'')::uuid
      OR NOT EXISTS (SELECT 1 FROM public.memberships m WHERE m.tenant_id=company
        AND m.user_id=actor AND m.role='owner' AND m.status='active' AND m.deactivated_at IS NULL)
      OR (phone IS NULL AND member_role <> 'accountant')
      OR ((panel_access OR member_role='accountant') AND email IS NULL)
  THEN RAISE insufficient_privilege; END IF;
  INSERT INTO public.users (id,name,email,phone_e164) VALUES (person,display_name,email,phone);
  INSERT INTO public.memberships (id,tenant_id,user_id,role,status,all_units,panel_access,
    default_unit_id,permissions,display_name,invited_by,invited_at)
  VALUES (link,company,person,member_role,'invited',all_units,panel_access,default_unit,
    permissions,display_name,actor,invited_at);
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION invite_new_contact(uuid,uuid,uuid,uuid,text,text,text,text,boolean,boolean,uuid,jsonb,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION invite_new_contact(uuid,uuid,uuid,uuid,text,text,text,text,boolean,boolean,uuid,jsonb,timestamptz) TO app;
--> statement-breakpoint
-- Trava o contato antes do plano de edição. A FK de um vínculo novo espera
-- essa mesma linha. Mesmo vínculo em outra empresa desativado impede a troca.
CREATE FUNCTION change_member_contact(company uuid, actor uuid, link uuid, person uuid,
  phone text, new_email text, check_only boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE previous_email text;
BEGIN
  IF company IS DISTINCT FROM nullif(current_setting('app.tenant_id',true),'')::uuid
      OR NOT EXISTS (SELECT 1 FROM public.memberships m WHERE m.tenant_id=company
        AND m.user_id=actor AND m.role='owner' AND m.status='active' AND m.deactivated_at IS NULL)
      OR NOT EXISTS (SELECT 1 FROM public.memberships m WHERE m.tenant_id=company
        AND m.id=link AND m.user_id=person AND m.role <> 'accountant')
  THEN RAISE insufficient_privilege; END IF;
  SELECT email INTO STRICT previous_email FROM public.users WHERE id=person FOR UPDATE;
  IF EXISTS (SELECT 1 FROM public.memberships WHERE user_id=person AND tenant_id<>company)
  THEN RETURN false; END IF;
  IF check_only IS NOT FALSE THEN RETURN true; END IF;
  UPDATE public.users SET phone_e164=coalesce(phone,phone_e164), email=new_email,
    email_verified=CASE WHEN new_email IS DISTINCT FROM previous_email THEN false ELSE email_verified END,
    updated_at=now() WHERE id=person;
  IF new_email IS DISTINCT FROM previous_email THEN
    DELETE FROM public.accounts WHERE user_id=person;
    DELETE FROM public.sessions WHERE user_id=person;
    DELETE FROM public.verifications WHERE identifier LIKE 'reset-password:%' AND value=person::text;
  END IF;
  RETURN true;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION change_member_contact(uuid,uuid,uuid,uuid,text,text,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION change_member_contact(uuid,uuid,uuid,uuid,text,text,boolean) TO app;
--> statement-breakpoint
-- Após o plano validado com o vínculo travado, antes de mudar o papel do
-- próprio dono. Revogar o contador não encerra sessões (RF36, DD-51).
CREATE FUNCTION end_member_sessions(company uuid, actor uuid, link uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE person uuid;
BEGIN
  IF company IS DISTINCT FROM nullif(current_setting('app.tenant_id',true),'')::uuid
      OR NOT EXISTS (SELECT 1 FROM public.memberships m WHERE m.tenant_id=company
        AND m.user_id=actor AND m.role='owner' AND m.status='active' AND m.deactivated_at IS NULL)
  THEN RAISE insufficient_privilege; END IF;
  SELECT m.user_id INTO person FROM public.memberships m WHERE m.tenant_id=company
    AND m.id=link AND m.role IN ('staff','manager','owner') FOR UPDATE;
  IF person IS NULL THEN RAISE insufficient_privilege; END IF;
  DELETE FROM public.sessions WHERE user_id=person;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION end_member_sessions(uuid,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION end_member_sessions(uuid,uuid,uuid) TO app;
--> statement-breakpoint
-- Depois de travar a assinatura e conferir o vínculo, protege somente
-- a sessão exata do autor até o commit. Não devolve token ou dados de login.
CREATE FUNCTION lock_panel_session(company uuid, member uuid, person uuid, session_id uuid)
RETURNS timestamptz LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT s.expires_at FROM public.sessions s
  JOIN public.memberships m ON m.user_id=s.user_id
  WHERE company=nullif(current_setting('app.tenant_id',true),'')::uuid
    AND m.tenant_id=company AND m.id=member AND m.status='active' AND m.deactivated_at IS NULL
    AND s.id=session_id AND s.user_id=person
  FOR SHARE OF s
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION lock_panel_session(uuid,uuid,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION lock_panel_session(uuid,uuid,uuid,uuid) TO app;
