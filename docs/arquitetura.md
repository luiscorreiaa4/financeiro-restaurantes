# Arquitetura

> **Papel deste documento:** diz **como** o sistema é construído (parte técnica). O que o produto faz e as regras de negócio estão em [`requisitos.md`](requisitos.md); o porquê das escolhas, em [`decisoes.md`](decisoes.md). Em conflito, valem os requisitos. A seção "Divergências entre o modelo de dados atual e os requisitos" lista o que o código ainda não reflete.

## Decisões e porquês

### Backend em TypeScript (Node), não em outra linguagem

- **Uma linguagem só** no monorepo: tipos compartilhados entre API, painel, schemas de extração da IA e banco. Um schema Zod define o formato do lançamento uma vez e serve para validar a saída do LLM, a API e os formulários do painel.
- O trabalho do backend é **I/O**: webhooks, chamadas a APIs de IA, banco, filas. Node é excelente nisso.
- SDKs oficiais de Anthropic, OpenAI e da Meta são de primeira linha em TypeScript.
- Python só faria sentido para treino de modelos ou análise de dados pesada, que não é o caso: usamos modelos via API e o Postgres faz as agregações.
- Go ou Rust trariam desempenho que não precisamos, ao custo de duplicar tipos e velocidade de desenvolvimento.

### Fastify para a API

Maduro, rápido, ótimo suporte a Zod (`fastify-type-provider-zod`) e plugins para tudo (rate limit, CORS, multipart). Hono é alternativa válida se um dia formos para edge, mas o webhook e os workers rodam melhor num processo Node tradicional.

### Next.js para o painel, sem React Native no MVP

- O lançamento diário é pelo WhatsApp; o painel é consulta e edição. Uma web app responsiva instalável (PWA) atende desktop e celular com um código só.
- Next.js (App Router) dá roteamento, SSR para carregamento rápido em celular fraco e um ecossistema enorme (shadcn/ui, Recharts).
- O painel **consome a API** (`apps/api`), não acessa o banco direto. Isso mantém regras de permissão num lugar só e deixa a porta aberta para um app Expo no futuro reaproveitando a mesma API e `packages/core`.

### Drizzle ORM (não Prisma, não SQL puro)

- Escrito em TypeScript, tipos inferidos do schema, sem etapa de geração de client.
- Fica perto do SQL: relatórios com `GROUP BY`, janelas e CTEs são naturais, e caímos para SQL cru quando precisar sem perder tipagem.
- Funciona bem com RLS (`SET LOCAL` por transação) e com Postgres puro.
- Migrations em SQL legível e versionado, revisáveis em PR.

### Fila no próprio Postgres (pg-boss)

Áudio, foto e chamadas de IA levam segundos; o webhook não pode esperar. pg-boss dá retries, agendamento (resumo semanal, recorrentes) e jobs únicos sem adicionar Redis. Se o volume crescer muito, migrar para BullMQ/Redis é localizado.

### Multi-tenant com Row Level Security

Todas as tabelas de cliente têm `tenant_id`. Políticas RLS garantem no banco que uma conta nunca vê dados de outra, mesmo com bug na aplicação. A aplicação conecta com um papel sem `BYPASSRLS` e define `app.tenant_id` por transação. Migrations e jobs administrativos usam papel separado.

### IA: extração estruturada, cálculo no banco

- O LLM recebe a mensagem (texto ou transcrição), o contexto do tenant (categorias, fornecedores frequentes, unidades, formas de pagamento, data de hoje) e responde com **saída estruturada** (`output_config.format`, decisão D1) validada pelo schema Zod de lançamentos. Nada de parsing de texto livre. Tool use fica para consultas e relatórios (RF20, RF30).
- Saída validada; se inválida, uma nova tentativa com o erro; se persistir, pergunta ao usuário (RF12.R18).
- Roteamento: Haiku por padrão; Sonnet só por **sinais objetivos** (saída inválida, mensagem longa, foto difícil), nunca pela "confiança" declarada pelo modelo (RNF08.R3).
- Camada de provedor em `packages/ai` para trocar modelos sem tocar no domínio.
- **Evals:** conjunto versionado de mensagens reais anonimizadas com o resultado esperado. Rodam em CI quando `packages/ai` muda.

### Foto de nota: QR Code primeiro

1. Detectar QR Code na imagem; se for NFC-e, consultar a página da SEFAZ e extrair itens e totais (dados oficiais).
2. Sem QR: modelo multimodal lê a imagem e extrai para o mesmo schema.
3. A imagem original fica guardada como origem do lançamento.

## Fluxo de uma mensagem

```
WhatsApp ──► POST /webhooks/whatsapp
              ├─ valida assinatura (X-Hub-Signature-256)
              ├─ grava inbound_messages (status=received), idempotente por wa_message_id
              ├─ enfileira job "process-inbound"
              └─ 200 OK  (< 1 s)

worker process-inbound
  ├─ identifica usuário pelo telefone → tenant, papéis, unidade padrão
  ├─ é resposta a uma confirmação? → fluxo de correção
  ├─ é comando ("desfazer", "ajuda")? → trata direto
  ├─ áudio → baixa mídia → S3 → transcreve
  ├─ imagem → baixa mídia → S3 → QR NFC-e ou leitura multimodal
  ├─ LLM extrai lançamentos (schema Zod)
  ├─ falta informação essencial? → pergunta e guarda estado pendente
  ├─ grava entries + entry_versions (transação, RLS)
  ├─ registra ai_usage
  └─ envia confirmação (guarda wa_message_id da resposta para permitir correção por reply)
```

## Desenvolvimento sem WhatsApp (chat de terminal)

Durante o desenvolvimento, o canal é testado por um **chat de terminal** (`pnpm dev:chat`), só para teste e sem interface visual. Ele monta payloads no formato real da Cloud API, assina e envia ao webhook local; a resposta sai por um `DevMessageSender` e aparece no próprio terminal. Por isso tudo (webhook, fila, IA, banco) roda de verdade, sem precisar da Meta, do CNPJ nem de número. O WhatsApp real é configurado **no fim do desenvolvimento**, trocando só os adaptadores na composição (`CHANNEL_MODE=whatsapp`). Detalhe, comandos, salvaguardas e checklist em `docs/planos/canal-whatsapp.md`, seção 3.6.

## Modelo de dados (rascunho)

> Este desenho é o da E2. Os requisitos v1.0 acrescentam campos e tabelas: veja a seção "Divergências entre o modelo de dados atual e os requisitos", logo depois.

```
tenants              id, name, plan, created_at
units                id, tenant_id, name, timezone
users                id, name, email, phone_e164 (opcional, DD-20), created_at; tabela de usuário do Better Auth (DD-19)
memberships          id, tenant_id, user_id, role, permissions jsonb, all_units, default_unit_id, preferred_at (unidades de acesso em `membership_units`)
sessions             id, user_id, token, expires_at, ip_address, user_agent, keep_connected (Better Auth; sem tenant_id; só o papel app_auth, DD-24)
accounts             id, user_id, account_id, provider_id, password (hash), tokens (Better Auth; só app_auth)
verifications        id, identifier, value, expires_at (códigos de acesso por e-mail; só app_auth)
auth_audit           id, user_id, email_hash, event (otp_sent|login|login_failed|password_locked|logout|password_reset|password_changed|password_set|other_sessions_revoked|name_changed), ip, user_agent, created_at (só insere e lê, app_auth)
signup_verifications id, email, kind (code|notice), code_hash, attempts, ip, expires_at, receipt_hash, receipt_expires_at, consumed_at, created_at (códigos, avisos e comprovantes do autocadastro, F1b; global, só app_auth, DD-25)
categories           id, tenant_id (null = padrão do sistema), parent_id, name, kind (revenue|expense|investment|deduction), nature (fixed|variable), dre_group
suppliers            id, tenant_id, name, document (cnpj/cpf), aliases text[]
payment_methods      id, tenant_id, name, fee_percent_bp, fee_fixed_cents
sales_channels       id, tenant_id, name, fee_percent_bp
inbound_messages     id, tenant_id, user_id, wa_message_id unique, type (text|audio|image), text, media_key, transcription, status, error, received_at
entries              id, tenant_id, unit_id, type (expense|revenue), occurred_on date,
                     description, quantity numeric, quantity_unit, amount_cents bigint,
                     fee_cents bigint, net_cents bigint,
                     category_id, supplier_id, payment_method_id, sales_channel_id,
                     inbound_message_id, confirmation_wa_message_id,
                     ai_confidence, created_by, created_at, updated_at, deleted_at
entry_versions       id, tenant_id, entry_id, version, snapshot jsonb, changed_by, channel (whatsapp|web|import|system), changed_at
recurring_rules      id, tenant_id, unit_id, template jsonb, day_of_month, auto_post boolean, active
pending_questions    id, tenant_id, user_id, inbound_message_id, draft jsonb, question, expires_at
ai_usage             id, tenant_id, inbound_message_id, provider, model, input_tokens, output_tokens, audio_seconds, cost_usd_micros, created_at
audit_log            id, tenant_id, actor_id, action, target, metadata jsonb, created_at
```

Notas:
- `fee_percent_bp` em pontos-base (320 = 3,20%) para evitar decimal.
- `net_cents = amount_cents - fee_cents` calculado no domínio, não pelo LLM.
- Índices principais: `entries (tenant_id, unit_id, occurred_on)`, `entries (tenant_id, category_id, occurred_on)`.
- Folha de pagamento: categorias do grupo Pessoal ficam marcadas como sensíveis; a API filtra por permissão (RF06.R3).

## Contexto do painel

- Empresa e unidade ativas do painel vêm do cookie `fr_ctx` (DD-31), revalidado a cada requisição contra `memberships` e `tenants.status`.
- `X-Context` diferente do contexto do cookie responde 409.
- **Modo restrito (DD-33):** sessão sem `PanelContext`. Uma função pura do core classifica o acesso em `full`, `restricted` ou `refused`. Sessões `no_membership` podem usar `GET /api/me`, `POST /api/companies` e `sign-out`. Sessões `owner_no_unit` também podem usar as rotas específicas de reativação de unidade (DD-43). A F9 acrescenta assinatura e portabilidade integral em rotas de vínculo próprio (DD-55). Elas releem sessão e vínculo de Dono ativo de empresa sem unidade ativa, inclusive quando o Dono abre o painel por outra empresa. As rotas de tenant que exigem `PanelContext` recusam a sessão restrita por construção (RNF02.R8).
- Escritas da API: hook global que confere `Origin` (RNF01.R10, DD-33), com o webhook do WhatsApp como única exceção.
- `app_auth` lê `tenants(id, name, status)`, `units(id, tenant_id, status)` e `membership_units` (migration 0017); o painel lê dados de tenant pelo papel `app` com `withTenant`.

## Divergências entre o modelo de dados atual e os requisitos

Situação conferida contra `packages/db/schema` e `packages/core` em 29/10/2026. As linhas abaixo são o retrato de 29/10/2026; o que a E11 fechou está no parágrafo de atualização logo depois. Cada linha diz o que falta, o RF que exige e a etapa que resolve. Etapas E11 a E13 e F9, F10 são novas (ver os planos). Valores marcados `[PROVISÓRIO – Pxx]` em `requisitos.md` ficam em configuração ou constante única.

**Atualização de 06/11/2026 (E11, mudança `e11-modelo-de-dados`).** Fechadas no `core` e no `db` (migrations 0006 a 0010): quarto papel `accountant`, permissões adicionais e a matriz 2.3 como teste; lista de unidades de acesso (`membership_units`), unidade padrão, situação do vínculo, painel e convite; aceite do aviso de folha na `audit_log`; unidade com apelidos, CNPJ, município, UF, status e canal padrão da receita; tipo, apelidos e status de forma de pagamento e canal, cartão padrão, "Não informada" e "Não informado"; Exige Quantidade, palavras de apoio e status da categoria; `entries.paid_on`, `orders`, receita com canal obrigatório, sinal `channel_to_review`, motivo e autor da exclusão e `restorable_until`; canal `email`; `tax_settings` e `tax_rules`. **Fechado em 09/11/2026 (DE-25, DE-26):** `trocar unidade`, `trocar empresa`, empresa citada no texto e contador só por e-mail (`users.phone_e164` opcional; o celular é obrigatório por regra de domínio para dono, gerente e lançador; o canal ignora o vínculo de contador). **Continuam abertas** (nas telas e etapas indicadas nas tabelas abaixo): herança da subcategoria só no domínio (sem constraint), unicidade de apelidos só no domínio, a lista de colunas de `tenants` e `users` do autocadastro (F1, F9).

**Atualização de 09/11/2026 (F1b, migration 0014).** O schema passa a ter **26 tabelas** (nova `signup_verifications`, global, sem `tenant_id`, com RLS forçada e política só para `app_auth`, sem acesso de `app` nem `app_ingest`). O papel `app_auth` ganhou `INSERT` (sem `SELECT`, `UPDATE` nem `DELETE`) em `tenants`, `units`, `membership_units`, `payment_methods`, `sales_channels` e `tax_settings`, mais `INSERT` em `users` e `memberships` (que ele já lia), cada um com a política `<tabela>_auth_insert` (`WITH CHECK (true)`). O Postgres checa chaves estrangeiras compostas como dono da tabela, sem RLS, então elas funcionam sem `SELECT`; `RETURNING` falha (42501) e por isso o cadastro gera os ids no código. O `23505` chega com o nome da restrição, que o código usa para separar CNPJ e celular em uso. O `users` foi movido para `tenant-base.ts` no código (a SQL não mudou) para evitar ciclo de importação com `tenants`. Quatro eventos novos em `auth_audit`: `signup_code_sent`, `signup_verified`, `signup_completed`, `company_created`. Decisão em DD-25.

### Papéis e permissões (`packages/core`)

| Onde | O que falta | RF | Etapa |
|---|---|---|---|
| `ROLES = ["owner", "manager", "staff", "accountant"]` | Feito: os quatro papéis (`staff` = LANCADOR, `accountant` = CONTADOR, MVP desde DD-03) estão no `core` desde a E11; o painel os usa na F2 (`can()`, `allowedActions`, DD-31). | RF06, RF36 | E11 (feita), F2 (feita) |
| `can()` e `categoryIsSensitive` (só `owner` age sobre folha) | Permissões adicionais VER_FOLHA, EXPORTAR_DADOS, RECEBER_RESUMO_SEMANAL, CONSULTAR_RELATORIOS_WHATSAPP; gerente com VER_FOLHA vê folha; **o contador vê folha sempre (DD-04), sem criar, editar ou excluir**; aviso e aceite do dono na auditoria. | RF05.R7, RF06.R3 | E11 |
| Testes de permissão | A matriz da seção 2.3 de `requisitos.md` como teste (todas as ações × papéis). | RF06.CA06 | E11 |

### Conta, unidade e colaborador

| Tabela | O que falta | RF | Etapa |
|---|---|---|---|
| `tenants` (só `name`, `plan` default `trial`) | **F1b (migration 0014, 09/11/2026) fechou:** razão social, CNPJ (14 dígitos, único entre contas com situação ≠ `closed`), segmento, faixa de faturamento, situação (`active`, `read_only`, `canceled`, `closed`), início e fim do teste, aceite dos termos (data, versões de termos, privacidade e DPA, e `terms_accepted_by` → `users`). **Seguem pendentes:** código de indicação (F10) e plano TESTE/ESSENCIAL/PROFISSIONAL/FUNDADOR (F9); o regime tributário não é coluna de `tenants`, vai para `tax_settings` (DD-25). Lista original: razão social; CNPJ (único se situação ≠ ENCERRADA); segmento; regime tributário; faixa de faturamento; código de indicação; plano TESTE/ESSENCIAL/PROFISSIONAL/FUNDADOR; início e fim do teste; situação ATIVA/SOMENTE_LEITURA/CANCELADA/ENCERRADA; aceite dos termos (data e versões). | RF01, RF37 | F1 (autocadastro), F9 (assinatura) |
| `users` (`email` opcional, sem senha) | Senha (hash forte com sal), e-mail verificado, bloqueio por tentativas, sessões ativas. | RF01.R10 a R12, RF02 | F1 |
| Autenticação | Códigos de uso único, tentativas de senha, sessões e limites de envio; endpoint próprio de autocadastro (o Better Auth não cria usuário no login comum). | RF01 a RF03, RNF01 | F1 |
| `units` (nome, fuso) | Apelidos (até 5, únicos na empresa); CNPJ da unidade; município e UF; status ATIVA/INATIVA; regra "não inativar a última ativa"; **canal padrão da receita** (`default_sales_channel_id`, DD-08). | RF04 | F6 (tela), E11 (dados) |
| `memberships` (`unit_id` nulo = todas; `permissions jsonb`) | Lista de unidades de acesso (tabela colaborador × unidade, mantendo "TODAS"); unidade padrão; situação CONVIDADO/ATIVO/DESATIVADO (hoje só `deactivated_at`); `invited_by`, data do convite; acesso ao painel; as 4 permissões adicionais validadas por enum. Pendência P13. | RF05.R5 a R8 | E11 |
| `whatsapp_opt_ins` | Revogação do consentimento (`parar`) e novo opt-in (`voltar`); hoje só acrescenta. Pendência P14. | RF05.R9, RF19 | E10 |

### Cadastros de apoio

| Tabela | O que falta | RF | Etapa |
|---|---|---|---|
| `categories` (tem `kind` com investment/deduction, `nature`, `dre_group`, `is_sensitive`) | Exige Quantidade; palavras de apoio (até 30); status ATIVA/INATIVA; origem SISTEMA/EMPRESA (hoje `tenant_id` nulo); herança de tipo, grupo e sensível pela subcategoria; no máximo dois níveis; categoria própria sempre filha de uma padrão. A lista do seed é provisória (P01, P02, P05). | RF07 | E6 (palavras de apoio e Exige Quantidade para a IA), F6c (edição e realinhamento das categorias do sistema, DD-43): **feita em 25/11/2026**, lista do RF07.Obs2 em `SYSTEM_CATEGORIES`, script `db:realign-categories`, subcategorias do dono com herança |
| `payment_methods` | Tipo (DINHEIRO, PIX, DEBITO, CREDITO, VOUCHER, BOLETO, TRANSFERENCIA, OUTRO); apelidos (até 10); status; "forma de cartão padrão" da empresa (usada por "cartão" sem especificar); forma "Não informada". | RF08, RF12.R8 | E6 (padrão e apelidos), F6 |
| `sales_channels` | Tipo (SALAO, DELIVERY_PROPRIO, APLICATIVO, RETIRADA, OUTRO); apelidos; status; regra: canal APLICATIVO com comissão substitui a taxa da forma de pagamento (P06); canal "Não informado". | RF09 | E7 (cálculo), F6 |
| `suppliers` (tem `aliases`) | Categoria habitual; origem MENSAGEM/NOTA_FISCAL/PAINEL/IMPORTACAO; status; CPF mascarado; mesclagem; unicidade do documento na empresa. | RF10 | E7 (criação automática), F6c (mesclagem, DD-43): **feita em 25/11/2026** (migration 0025: `status`, `merged_into_id`, `origin`, único de documento por empresa, CPF mascarado, mesclagem); falta a categoria habitual |

### Lançamento e histórico

| Tabela | O que falta | RF | Etapa |
|---|---|---|---|
| `entries` | **`paid_on` (data de pagamento, opcional, padrão = `occurred_on`; DD-02) e `orders` (pedidos, opcional; DD-13); receita com `sales_channel_id` obrigatório (DD-08).** Sinais de revisão (CATEGORIA_A_REVISAR, **CANAL_A_REVISAR**, POSSIVEL_DUPLICIDADE, DATA_ANTIGA) e ação "marcar como revisado"; canal de origem `EMAIL`; motivo da exclusão, quem excluiu e restaurável até (hoje só `deleted_at`); documento fiscal com chave de acesso (44 dígitos, única por empresa) e itens agrupados por categoria; o id da confirmação enviada já existe (`confirmation_wa_message_id`) e a posição na mensagem de origem também (`position`). Feita na F3c (DD-37, migration 0019): coluna `client_request_id` (idempotência do lançamento criado pelo painel, RF26.R3), única por empresa e autor (índice parcial) e exclusiva com `inbound_message_id`; fornecedores têm índice único por empresa em `lower(trim(nome))` (migration 0020, DD-38); lançamento do painel não tem mensagem de origem, a origem é a versão 1 de `entry_versions` com canal `web`. | RF12.R12, R13, RF14, RF24, RF26 | E7, E9, F3, F3c |
| `entry_versions` (`action`: create, update, delete; `channel`: whatsapp, web, import, system) | Ação `restore` (RESTAURACAO); canal `email`. O documento chama os canais de WHATSAPP, PAINEL, IMPORTACAO, EMAIL, SISTEMA (mapeamento em `requisitos.md`). | RF25.R4 | E7, F3 |
| `entries.ai_confidence` | RNF08.R3 proíbe rotear por "confiança" declarada pelo modelo; a coluna pode ficar só informativa (revisar na E6). | RNF08.R3 | E6 |
| `pending_questions` (tem `expires_at`) | Situação ABERTA/RESPONDIDA/CANCELADA/EXPIRADA; no máximo uma aberta por colaborador; validade de 24 h aplicada; cancelamento por mensagem nova de lançamento. Coluna `kind` (`clarify` ou `choice`, a lista numerada de `trocar unidade` e `trocar empresa`, DE-25, migration 0013). | RF15 | E7 |
| `inbound_messages` (status received, processing, needs_answer, processed, failed; tipo text, audio, image, unsupported) | Já equivale às situações e aos tipos do RF11. Falta retenção de áudio em 90 dias (só a transcrição permanece). A atribuição à empresa citada no texto (só em mensagens de texto) e a empresa escolhida por `trocar empresa` (`memberships.preferred_at`) foram feitas na E11 (DE-25). | RF11.R5, RF13.R4, RNF03 | E7, E9, E10 |
| `outbound_messages` | Envio idempotente da confirmação por (mensagem de origem, finalidade). Pendência P14. | RF16.Obs1 | E7 |
| `ai_usage` | Tokens de leitura e escrita de cache; limite de custo por empresa e alerta; consulta por empresa e por mensagem no painel interno. | RNF08.R1, RF21.R4, RF38 | E6 (cache), E10, F10 |
| `audit_log` (`tenant_id` obrigatório) | Cobrir login, bloqueios, troca de senha ou e-mail, papel e permissões, exportações, taxas, importações e ações do painel interno; ações sem empresa (login, painel interno) exigem `tenant_id` opcional ou trilha própria. | RNF04.R4, RF38 | F1, F2, F10 |

### Tabelas novas

| Tabela (proposta) | Para quê | RF | Etapa |
|---|---|---|---|
| `recurring_rules` (já no rascunho acima) | Lançamentos recorrentes e valor variável sem lançamento no mês. | RF33 | E13 (MVP desde 16/12/2026, DD-53) |
| `imports` e linhas importadas | Importação de planilhas, extratos OFX/CSV e relatórios de vendas, desfazer em 30 dias; conciliação com tolerância zero de centavo (DD-14). **Agora no MVP.** | RF35 | em andamento na E14 |
| `tax_settings` (por empresa) e `tax_rules` (tabela do sistema, versionada por vigência) | Regime, data de início, parâmetros e opção "ver imposto estimado"; regras com `valid_from` e `valid_to`, nunca editadas (linha nova a cada mudança). A tabela de regras é global (sem `tenant_id`), com leitura apenas; `tax_settings` segue a regra de tabela nova (`tenant_id` e RLS). | RF39, DD-05 | E11 (dados), F12 (tela) |
| Aceite do aviso de folha | Registro de que o dono confirmou "este acesso inclui folha" ao convidar o contador (na trilha `audit_log` ou em coluna de `memberships`). | RF36, DD-04 | E11 |
| `exports` | Pedido de exportação, situação, link assinado de 1 hora, arquivo apagado em 7 dias. | RF29 | F5 |
| `fee_reapplications` | Pedido de reaplicação de taxa a um período passado: alvo (forma ou canal), período, taxa vista na prévia, estado (`queued`, `running`, `done`, `failed`) e contagens; um só ativo por alvo; chave de tentativa por autor. | RF08 e RF09 (Alteração), DD-43 | F6a |
| Notas por XML (`fiscal_documents` já existe) | Enviadas manualmente (painel e WhatsApp como documento); deduplicação pela chave de acesso. **Sem** endereço de e-mail por empresa nem quarentena (DD-10). | RF31 | em andamento na E14 |
| `notification_preferences` e histórico de envios | Resumo semanal, alertas por exceção e preferências por colaborador. | RF34 | E13 (MVP desde 16/12/2026, DD-53) |
| `subscriptions` e cobranças | Plano, ciclo, situação do pagamento, encerramento e eliminação de dados. | RF37 | F9 |
| `internal_audit`, `internal_alerts`, `two_factors` | Trilha das ações do painel interno (sem alteração nem exclusão), alertas de custo por empresa, mês e tipo, e segredo do segundo fator da equipe. Papel de banco `app_internal`: lê só colunas de metadado, nunca texto, transcrição nem mídia (DD-54). | RF38, RF21.R4 | F10a |
| `tenant_limit_overrides`, `support_access_grants`, `support_access_views`, `owner_email_changes` | Limites por empresa, autorização do suporte por 24 horas (a RLS só abre os lançamentos não sensíveis enquanto ela vale), registro de cada visualização e troca do e-mail do Dono. | RF38, RF03 | F10b |
| `referral_codes` e `tenants.referral_code_id` | Códigos de indicação cadastrados pela equipe. | RF01.R14 | F10c |
| `ask_history` | Histórico de perguntas do usuário em linguagem natural (90 dias). | RF30 | F11 (MVP desde 16/12/2026, DD-53) |
| Limites e cotas por plano | Mensagens por hora e por dia, cota mensal de consultas, duração de áudio e tamanho de imagem como configuração por plano. | RF21 | E9, E10 |

Toda tabela nova segue a regra `.claude/rules/tabela-nova.md` (`tenant_id`, RLS, política, atualização do `schema.test.ts` e do `fixtures.ts`).

## Assinatura, portabilidade e encerramento (F9)

- A F9 calcula a situação efetiva no core e a revalida ao montar o contexto, consumir jobs e gravar sob trava da assinatura. A projeção da situação fica disponível ao painel e ao canal. Os dados comerciais são acessíveis só pelo vínculo de Dono autorizado (RF37, DD-55).
- A portabilidade integral monta partes ZIP ordenadas por cursor com lançamentos e versões de todas as unidades em uma seleção fixada. Geração, aviso, link e download revalidam vínculo e situação. O download autenticado usa um link temporário sob o mesmo vínculo, inclusive para o Dono sem unidade ativa (RF29, RF37).
- Encerramento e reversão usam a mesma trava e geração de cancelamento. Após a janela de entrega, a transação de fechamento invalida o acesso, trata os dados SQL e persiste um manifesto técnico de remoção. A limpeza de arquivos pode ser retomada por geração. A conferência do manifesto e do inventário SQL permite atestar a eliminação (RF37, RNF03.R4).
- O fechamento é uma transação administrativa única por empresa. Um advisory lock por empresa serve de dreno: quem grava ou entrega arquivo segura o compartilhado, e o fechamento tenta o exclusivo sem esperar. Isso exige conexão direta com o Postgres, sem pooler em modo de transação. Depois de `closed`, o gatilho `refuse_closed_company` recusa dado novo (23514), e a limpeza remove os arquivos pelo prefixo da empresa, com o manifesto como prova (RF37.R6, DD-55).
- Na integração da F11, PDF e perguntas são leituras sujeitas a permissões, permitidas em `read_only` e só ao Dono até o fim de D90 quando a conta estiver `canceled`. A F11 amplia o inventário de encerramento para os próprios registros de PDF, histórico, reservas associadas e jobs, sobre a base das migrations integradas da F9.

## Infraestrutura
- **Postgres gerenciado** na região São Paulo, com backup diário e point-in-time recovery (Supabase, Neon ou AWS RDS `sa-east-1`).
- **API e workers** como containers (Railway, Render, Fly.io ou AWS ECS), mesma imagem com comando diferente.
- **Web** na Vercel ou no mesmo provedor da API.
- **Armazenamento** S3-compatível com criptografia em repouso e regra de ciclo de vida (áudios expiram em 90 dias).
- **Ambientes:** local (Docker Compose com Postgres), staging, produção. Número de WhatsApp de teste separado do de produção.
- **CI (GitHub Actions):** lint, typecheck, testes, evals quando `packages/ai` muda, migrations checadas.

## Segurança

- Assinatura do webhook validada sempre.
- Rate limit por número de telefone e por IP.
- Sessões com cookie `httpOnly`, `secure`, `sameSite=lax`.
- `/api/auth/*` passa por lista de rotas permitidas (`sign-in/email`, `sign-in/email-otp`, `email-otp/send-verification-otp`, `sign-out`); o resto do Better Auth responde 404 (F1c, DD-26).
- Recuperação por **link temporário** (uso único, 30 minutos, token no fragmento da URL; DD-27) e perfil por rotas próprias da API: `POST /api/recovery/request` e `POST /api/recovery/reset` (públicas) e, com sessão, `GET /api/profile`, `PATCH /api/profile/name`, `POST /api/profile/password`, `/password/link` e `/sessions/revoke-others`. Trocar a senha com a atual encerra as outras sessões; concluir o link (recuperação) encerra todas; as duas enviam aviso por e-mail.
- Segredos em variáveis de ambiente validadas na inicialização.
- Logs sem PII: nunca logar texto de mensagem, transcrição, CPF ou valores de salário.
- Limitações conhecidas da F1c (decisão do Luís pendente, ver `docs/planos/andamento.md`): (1) falha da auditoria depois de gravar a senha ou o nome devolve erro ao usuário mesmo com a troca feita; (2) no login por código, `TOO_MANY_ATTEMPTS` e `OTP_EXPIRED` permitem descobrir se um e-mail tem conta (a recuperação por link não tem esse problema).
- Dependências verificadas com `pnpm audit` e Dependabot/Renovate.
