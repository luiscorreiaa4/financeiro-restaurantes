# F10 — Painel interno de operação (RF38): desenho

> Data: 16/12/2026. Planos: `docs/superpowers/plans/2026-12-16-f10a-painel-interno-leitura.md`, `2026-12-16-f10b-painel-interno-suporte.md` e `2026-12-16-f10c-indicacao-cota.md`.

## Context

A F10 é a etapa do painel interno (RF38): uma área só da equipe do produto (Luís e Matheus) para acompanhar o custo de IA por restaurante, a saúde do processamento de mensagens e as contas, e para fazer ações de suporte registradas, sem ler o conteúdo dos clientes. Ela fecha também o código de indicação no cadastro (RF01.R14, adiado da F1b pela DD-25) e o aviso de 80% da cota de consultas (RF21.R3, pendência E12a-4). "Pronto quando" do `painel.md`: o Luís vê o custo de IA por restaurante no mês e o motivo de cada mensagem que falhou, sem ler o conteúdo.

Hoje: `ai_usage` grava custo em micro-dólares por mensagem, mas nada soma por mês nem entre empresas; não há papel de banco que leia várias empresas; não há conceito de equipe interna; o plugin de segundo fator do Better Auth está no pacote instalado (1.7.18), sem uso; `audit_log` exige `tenant_id`; não há colunas de limite por empresa (a cota de 300 consultas é constante global); a F9 (plano e situação) ainda não foi feita.

## 1. Intenção e porquê

A equipe precisa saber, antes do piloto crescer, quanto cada restaurante custa em IA e por que uma mensagem falhou, para corrigir rápido e manter o custo dentro da assinatura (RNF08.R2). O suporte precisa de ferramentas mínimas (estender teste, ajustar limites, trocar e-mail do dono, reprocessar mensagem) e, quando o dono pedir ajuda, de um acesso de leitura temporário e transparente. Tudo isso **sem** dar à equipe acesso ao conteúdo financeiro ou às mensagens dos clientes (RF38.R2, R3; CA01, CA02).

## 2. Objetivos, não objetivos e antiobjetivos

**Objetivos**
- Equipe entra com senha + app autenticador; só e-mails da lista (RF38.Obs1).
- Contas, custo e uso de IA por empresa e mês, saúde do processamento, alertas de custo (RF38, RF21.R4, RNF08.R2, CA01, CA03, RNF08.CA01).
- Ações de suporte registradas (RF38 Suporte, Obs2; RF03.Obs2).
- Acesso de suporte autorizado pelo dono, no padrão de mercado (RF38.R3 ampliado, CA02).
- Código de indicação no autocadastro (RF01.R14); aviso de 80% da cota (RF21.R3).

**Não objetivos**
- Plano, preço, situação da conta e transições (F9). "Estender teste" só move `trial_ends_at`.
- Segundo fator para o dono e demais usuários (v1.1, DN-03).
- Painel do cliente "visto como suporte" (escolhido: lista no `/interno`).
- Código de indicação automático por contador (RF36.R3 fica para depois).
- E-mail real (F8; hoje a porta grava em arquivo, DD-21).

**Antiobjetivos (falha mesmo que "funcione")**
- A equipe conseguir ler texto, transcrição, mídia ou lançamento sem autorização vigente, por qualquer caminho (inclusive um bug de código: o banco tem de recusar).
- Sessão interna aberta por login de código no e-mail (sem segundo fator).
- Alerta que bloqueia cliente (RF21.R4: nunca bloqueia).
- Folha de pagamento visível ao suporte.

## 3. Restrições

- Regras inegociáveis do `CLAUDE.md` (centavos/micros inteiros, RLS, nada apagado, segredos em env, sem conteúdo em log).
- Custo de IA é **micro-dólar inteiro** (`cost_usd_micros`, 1 US$ = 1.000.000). Painel interno mostra em US$; nunca converte para real.
- Mês de negócio em `America/Sao_Paulo` (mesma regra de `whatsapp_queries`).
- Sem dependência nova: plugin `twoFactor` vem no `better-auth` instalado; QR reaproveita o que o `/bem-vindo` já usa.
- `requisitos.md` manda; regra nova entra antes em `decisoes.md` (DD-54) e `requisitos.md` (1.32).

## 4. Abordagens consideradas (segundo fator)

- **A (escolhida pelo Luís): plugin `twoFactor` do Better Auth + marca na sessão.** Login por senha → código TOTP; o hook de criação de sessão grava `sessions.second_factor_at` quando a sessão nasce da verificação do segundo fator. A API interna só aceita sessão com a marca e e-mail na lista. Sem dependência nova. Efeito: quem é da equipe e dono de restaurante digita o código também para o painel normal.
- B: verificação TOTP própria na porta do `/interno`. Não mexe no login, mas exige código de segurança nosso e declarar `@better-auth/utils`.
- C (descartada): login separado para a equipe; duplicaria a autenticação.

Fato conferido (⚠️ resolvido): o plugin só intercepta `/sign-in/email`, `/sign-in/username` e `/sign-in/phone-number`; `/sign-in/email-otp` abre sessão sem segundo fator. Por isso a marca na sessão é obrigatória: sem ela, quem entrou por código no e-mail passaria.

Acesso de suporte (RF38.R3), escolhido pelo Luís depois de ver o padrão de mercado (Salesforce Grant Login Access, Customer Lockbox, Google Access Approval/Transparency, Shopify, Zendesk): **lista somente leitura no `/interno`**, mais revogação pelo dono, motivo obrigatório da equipe, sem folha e trilha visível ao dono. Rejeitados: entrar no painel do cliente (mexe em `fr_ctx` e permissões); só o mínimo do requisito; adiar.

Código de indicação: **a equipe cadastra no `/interno`** (Luís). Rejeitados: código automático por contador; os dois.

## 5. O que foi decidido (e por quem)

**Do Luís**
1. Três subetapas: **F10a** leitura (acesso da equipe, contas, custo, saúde, alertas); **F10b** ações de suporte; **F10c** indicação e aviso de 80%. Um desenho, três planos.
2. Segundo fator pela abordagem A. App autenticador genérico (TOTP, RFC 6238): Google Authenticator, Microsoft Authenticator, Authy, 1Password, Bitwarden.
3. Acesso de suporte: lista no `/interno` + revogação + motivo + sem folha + trilha visível ao dono.
4. Códigos de indicação cadastrados pela equipe no `/interno`.
5. Alertas: **US$ 5/mês por empresa** e **US$ 0,015/mensagem**, **provisórios**: pendência nova **P20** ("limites de custo de IA: estudo de custo real antes de fixar"), constante única com `[PROVISÓRIO – P20]`.

**Chamadas minhas (para o Luís conferir)**
- C1. Lista autorizada em variável de ambiente `INTERNAL_STAFF_EMAILS` (vírgula), validada com Zod; mudança passa por deploy.
- C2. Papel de banco novo **`app_internal`** com GRANT **por coluna** só de metadado e políticas `FOR SELECT TO app_internal USING (true)` nas tabelas de metadado. Texto, transcrição, mídia, `raw` e telefone do remetente das mensagens ficam sem GRANT: o banco recusa (RF38.R2). Conexão por `DATABASE_INTERNAL_URL` com pool próprio; a migration cria o papel `NOLOGIN` se não existir (idempotente) e o `init.sql` o cria com login em banco novo; no banco dev existente o Luís roda `ALTER ROLE app_internal LOGIN PASSWORD ...` (pendência, fora do git).
- C3. Saúde do processamento lida de `inbound_messages` (status `failed` + código em `error`, que já é código curto) e `whatsapp_status_events`; não do esquema `pgboss` (só admin lê). "Em fila" = `received` + `processing`; "tempo médio" = média de `updated_at − received_at` das processadas nas últimas 24 h.
- C4. Alerta (CA03): gancho depois de `markProcessed` no `process-inbound` (com `.catch`, nunca retenta o job): soma o custo do mês da empresa, decide no core, grava em `internal_alerts` (uma vez por empresa, mês e tipo) e manda e-mail à equipe pela porta `EmailSender` (método novo `sendInternalAlert`; o worker passa a montar o sender). Também aparece no `/interno` com marcador.
- C5. Alerta por mensagem só com **30 ou mais** mensagens processadas no mês (média instável antes). Faz parte da P20.
- C6. Sessão interna: exige `second_factor_at` nas últimas **12 h**; depois disso, novo login. Sem "confiar neste aparelho" (`trustDevice` não é oferecido). Desativar o 2FA não tem tela no MVP (só script do Luís).
- C7. Pessoa da equipe sem vínculo com empresa pode abrir sessão (o `session.create.before` hoje recusa sem unidade ativa): exceção só para e-mail da lista; `/api/me` classifica como `internal` e `/` leva a `/interno`.
- C8. Equipe nasce por script `pnpm internal:invite <email> <nome>` (Luís roda com as variáveis dele): cria o usuário se não existir e manda o link de definir senha (fluxo da F1c). Ativa o 2FA na tela `/interno/ativar` (senha → QR → código → códigos de reserva).
- C9. Trilha interna em tabela própria **`internal_audit`** (`tenant_id` opcional), append-only. Registra toda escrita e a abertura do detalhe de uma conta; listas não.
- C10. "Estender teste" só altera `tenants.trial_ends_at` (GRANT de UPDATE só nessa coluna para `app_internal`); a passagem para somente leitura é da F9.
- C11. "Ajustar limites" = sobreposição por empresa em tabela `tenant_limit_overrides` (limite de custo, referência por mensagem, cota mensal de consultas); vazio usa o padrão. A cota de consultas do canal e o aviso de 80% leem o valor efetivo.
- C12. Troca do e-mail do dono pelo suporte segue RF03.Obs3: a equipe registra **como** confirmou a identidade (método em lista fechada + nota) e o e-mail novo; o sistema manda código de 6 dígitos ao e-mail novo (15 min, 3 tentativas); o dono dita o código; vale a troca, **todas as sessões do dono caem** e os dois endereços recebem aviso (`sendSecurityNotice`). E-mail já usado por outro usuário é recusado.
- C13. Reprocessar: só mensagem `failed`; muda para `received` (condicional, limpa `error`) e reenfileira com `singletonKey = wa_message_id`. Idempotente: clique duplo não gera dois jobs.
- C14. **(Decisão do Luís: o banco também barra.)** A leitura de lançamentos pelo suporte roda com o papel **`app_internal`**, que tem SELECT nas colunas de `entries` necessárias (data, tipo, descrição, categoria, valor, forma, unidade, `deleted_at`) e em `categories` (nome, sensível), mas com política RLS `FOR SELECT TO app_internal USING (` existe autorização em `support_access_grants` da mesma empresa com `revoked_at IS NULL AND expires_at > now()` `AND` a categoria não é sensível `)`. Sem autorização vigente, a consulta volta vazia mesmo com bug no código; folha nunca aparece. A API ainda confere a autorização (para responder 403 `support_access_required` em vez de lista vazia) e grava `support_access_views` com o motivo **na mesma transação** da leitura. Lista do mês (cursor) e totais do servidor (soma no banco sob a mesma política). Lançamentos na lixeira não aparecem.
- C19. Troca de e-mail (C12): o e-mail é do usuário, então vale em todas as empresas dele; a equipe escolhe, na conta, qual dono (vínculo `owner` ativo) é o alvo; todas as sessões desse usuário caem.
- C20. Só e-mail da lista ativa o segundo fator: gancho `before` recusa `/two-factor/enable` (403) para quem não está em `INTERNAL_STAFF_EMAILS` (o 2FA do dono é v1.1).
- C21. Equipe que também tem empresa: `/` segue para o painel normal e o menu mostra "Painel interno" (só se `/api/me` disser `internalStaff: true`). Só quem é da equipe e não tem empresa vai direto a `/interno`.
- C22. Depois de ativar o 2FA, a tela encerra a sessão e manda ao `/login` (senha + código): a marca `second_factor_at` nasce só pelo caminho de login testado.
- C23. Reprocessar recusa (409 `message_has_entries`) se já existe lançamento ligado à mensagem; ⚠️ conferir na tarefa se o `route` grava lançamento e marca em transação única. Custo de IA de nova tentativa é custo real e entra na soma. O `singletonKey` só barra job pendente ou ativo: barra o clique duplo e permite reprocessar depois.
- C24. `tenants.plan`, `status`, `trial_started_at` e `trial_ends_at` já existem: entram no GRANT de `app_internal` sem esperar a F9.
- C25. O "último lançamento" da lista de contas vem de uma função `SECURITY DEFINER` (`internal_last_entry_at()`, só `max(created_at)` por empresa), e **não** de GRANT em `entries`: políticas permissivas do mesmo papel se somam com OU, e um `USING (true)` em `entries` anularia a política condicionada à autorização (C14). `entries` tem uma única política para `app_internal`, a do C14.
- C15. O dono autoriza em **Configurações > Acesso do suporte** (permissão nova `support:grant`, só DONO): "Autorizar por 24 h", "Revogar", lista de acessos (quem, quando, motivo). Uma autorização vigente por vez; autorizar de novo com uma vigente renova para 24 h a partir de agora.
- C16. Código de indicação: lista em `referral_codes` (código normalizado em maiúsculas, nome do parceiro, tipo `accountant`|`other`, ativo); só no **autocadastro** (não em "Criar outra empresa"); inexistente ou inativo → 422 `referral_code_not_found` com texto e o cadastro segue se o campo for apagado (RF01.R14). Conta guarda `tenants.referral_code_id`.
- C17. Aviso de 80%: `GET /api/usage/queries` (só DONO, RF21.Obs1) devolve `used`, `quota`, `ratioPermille` e `warn` calculados no servidor; faixa no dashboard só para o dono.
- C18. F1b-9 e F1b-13 (fuso da unidade no `valid_from` e mapa `timezoneForUf`), que o índice manda para a F10, entram na F10c como uma tarefa pequena; se crescerem, voltam ao `andamento.md`.

## 6. Como funciona (o necessário para planejar)

### 6.1 Acesso da equipe (F10a)
- `create-auth.ts`: plugin `twoFactor({ issuer: "Financeiro Restaurantes", skipVerificationOnEnable: false })`; tabela `two_factors` mapeada; `ALLOWED_PATHS` ganha `/two-factor/enable`, `/two-factor/verify-totp`, `/two-factor/verify-backup-code` (e o que o `enable` precisar, conferido na T de auth).
- `databaseHooks.session.create.before`: se o path é de verificação do segundo fator, grava `secondFactorAt = now` (campo adicional da sessão); se o usuário não tem unidade ativa mas o e-mail está na lista, permite.
- Guarda `requireInternalStaff` em `/api/internal/*`: sessão válida + e-mail na lista + `two_factor_enabled` + `second_factor_at` com menos de 12 h. Senão 403 `internal_second_factor_required` (ou `forbidden` se não é da lista; resposta igual para não revelar a lista a quem não é).
- Web: `/login` trata `twoFactorRedirect` com um segundo passo (campo de 6 caixas da F1 + "usar código de reserva"). `app/(internal)/interno/*` com casca própria; `proxy.ts` exige cookie.

### 6.2 Banco
- F10a (migration 0033): papel `app_internal` (`init.sql`, teste de papéis), `users.two_factor_enabled`, `sessions.second_factor_at`, `two_factors` (só `app_auth`), `internal_audit` (INSERT/SELECT `app_internal`, sem UPDATE/DELETE), `internal_alerts` (`tenant_id`, `kind`, `month`, `value_usd_micros`, `threshold_usd_micros`, `created_at`; único em `(tenant_id, kind, month)`; INSERT do `app` sob a empresa, SELECT do `app_internal`), GRANTs por coluna em `tenants`, `units`, `memberships`, `users` (id, nome, e-mail, celular), `ai_usage`, `inbound_messages(id, tenant_id, type, status, error, received_at, updated_at)`, `whatsapp_status_events(tenant_id, status, error_code, error_title, created_at)`, `whatsapp_queries(tenant_id, created_at)`.
- F10b (0034): `tenant_limit_overrides`, `support_access_grants`, `support_access_views`, `owner_email_changes`; UPDATE(`trial_ends_at`) de `tenants` para `app_internal`; SELECT por coluna em `entries` e `categories` para `app_internal` com a política condicionada à autorização vigente (C14).
- F10c (0035): `referral_codes`, `tenants.referral_code_id`; SELECT de `referral_codes(id, code, active)` para `app_auth`.

### 6.3 Telas do `/interno`
```
/interno                 Contas: busca (nome, CNPJ, final do celular do dono), plano, situação,
                         criação, unidades, usuários ativos, último lançamento, marcador de alerta
/interno/contas/[id]     Detalhe (+ F10b: limites, estender teste, trocar e-mail do dono,
                         acesso autorizado "até 14:32" → "Ver lançamentos" pede motivo)
/interno/custos?mes=     Por empresa: custo LLM, custo transcrição, total, mensagens, média/msg,
                         consultas usadas/cota; total geral do servidor
/interno/saude           Em fila, tempo médio 24 h, falhas (horário, tipo, empresa, código)
                         (+ F10b: "Reprocessar"), falhas de envio (código, título)
/interno/alertas         Alertas por mês
/interno/indicacoes      (F10c) códigos, parceiro, ativo, contas vindas
/interno/ativar          Ativar segundo fator
```

## 7. Fica para quem constrói
Nomes internos de funções e componentes, paginação (cursor como nas listas da F3), formato exato dos textos de erro (mapas exaustivos por código, como `import-texts.ts`), layout das telas dentro do tema neutro (D-F8).
