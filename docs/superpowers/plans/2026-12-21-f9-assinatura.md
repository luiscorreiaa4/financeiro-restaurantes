# F9 · Plano de implementação da assinatura e encerramento

> Para agentes: usar `executar-plano` do projeto, `superpowers:executing-plans` e `superpowers:subagent-driven-development` conforme a classe. A aprovação do desenho e do plano permite gravar estes documentos. Classificação e execução são etapas separadas.

**Goal** — Cumprir RF37.CA01–04 e RF01.R15–16, incluindo E14b-7 e o retorno imediato das novas escritas após contratação.

**Architecture** — Política pura no core, trava e estado por empresa no Postgres, adaptador de cobrança substituível e tarefas idempotentes via pg-boss. Codex mantém domínio, persistência, API e contratos. Antigravity recebe os contratos verificados e implementa a interface em seguida.

**Tech Stack** — TypeScript strict, Node 24, pnpm, Fastify, Zod, Drizzle, PostgreSQL 16+, pg-boss, Next.js App Router, TanStack Query, shadcn, Vitest, Testcontainers e Playwright.

**Spec** — [docs/superpowers/specs/2026-12-21-f9-assinatura-design.md](../specs/2026-12-21-f9-assinatura-design.md)

**Origem** — [F9 no painel](../../planos/painel.md#f9-assinatura-plano-e-encerramento-da-conta--m-nova), [E14b-7 na fonte](../../planos/andamento.md#da-e14-importações-e-xml-de-nf-e-04122026), [índice divergente](../../planos/pendencias.md) e [RF37](../../requisitos.md#rf37--assinatura-plano-período-de-teste-e-encerramento-da-conta). Base 1.32 de 16/12/2026. F1 concluída. Mapeamento local do painel `docs/planos/mapeamento-painel.md` considerado só no recorte aprovado da Spec, seções 1, 7 e 8.

**Exclusões** — Provedor e dinheiro reais, P03 definitiva, ativação de e-mail/WhatsApp/S3 reais, F0-1, F8, F11, E13, correções independentes de F6b-2 ou F13b-3, auditoria final e deploy. D3 trata apenas a parte de ações indevidas nas importações. Nenhuma alteração de prompt ou eval pago.

## Global Constraints

- [AGENTS.md](../../../AGENTS.md), [guia web](../../../apps/web/CLAUDE.md), [decisões](../../decisoes.md), [arquitetura](../../arquitetura.md), [requisitos](../../requisitos.md) e Spec, seções 1–8. Conferir regras por caminho em `.agents/rules/` antes de editar. RF02, RF04–06, RF11–15, RF17, RF19–21, RF23–26, RF29, RF31 manual, RF35–38, RNF01–05, RNF08, RNF11 e RNF13. F9 não altera a matriz de folha.
- Usar `classes-e-modelos.md` e `reference.md` da skill do projeto. Extrair à mão cada brief alfanumérico com as restrições, as dependências e as provas. Registrar bases, diferenças, resultados e parecer em `.superpowers/sdd/2026-12-21-f9-assinatura/` na execução. Preservar trabalho alheio e o mesmo checkout na troca de cliente.
- **16 tarefas · 13 CRÍTICAS · 3 NATIVAS · 0 HAIKU.** Cada CRÍTICA é delegada, inclusive mocks e provas de autorização, e revisada antes da próxima. Codex usa Sol ou Astra como executor e Astra revisor independente. Antigravity usa Neon ou Carbon nas críticas e Gemini Carbon revisor, sempre em contexto novo. NATIVA fica com o orquestrador. Sem Opus no Antigravity. Uma revisão conjunta cobre todas as críticas e integrações. Um escritor por vez. Não há commit implícito nas sugestões.
- Cada tarefa de código começa com teste vermelho específico, alteração mínima e nova execução após edição. Ao concluir o assunto, testar os arquivos afetados, `pnpm --filter @app/core typecheck`, `pnpm --filter @app/db typecheck`, `pnpm --filter @app/api typecheck` ou `pnpm --filter @app/web typecheck` conforme os pacotes tocados e Biome apenas nos arquivos da tarefa. Adicionar cada assunto novo à tabela do pacote em `.claude/dicionario-testes.md`. Sem repetir comandos sem edição. Usar nível 3 de `testes-direcionados` nos gatilhos estruturais e no fechamento.
- Dinheiro inteiro em centavos, datas civis separadas de instantes, UUID v7 para linhas e UUID v4 para tentativa do navegador. Autorização na API com contexto revalidado e escopo da unidade. RLS e `withTenant`. Sem dados de tenant em cache compartilhado, log ou erro. Sem arquivos de ambiente privados, operação em produção, migração local pelo agente ou envio externo real.
- Bases de caminho abaixo: `core/` = `packages/core/src/`, `db/` = `packages/db/`, `api/` = `apps/api/` e `web/` = `apps/web/`. Arquivos criados aparecem com o caminho proposto. Nomes de migrations são gerados pelo Drizzle.

## Review Focus

| Falha que a revisão deve procurar | Responsáveis e prova |
|---|---|
| Teste vencido ainda escreve, reenvio vira lançamento ou muda de empresa | A2, B1, B4, B5 · CA01, mensagem atrasada, nova contratação e corrida no commit |
| Duas vagas para o último lugar, cobrança repetida ou alteração por preço adulterado | A2, B2, B3, C2 · CA04, duas conexões e evento duplicado |
| Empresa B, folha ou preços aparecem a quem perdeu acesso | B1, B3, C1–C3, D2–D4 · A/B, duas unidades, permissões, resposta crua, cache e download |
| Exportação só contém o mês/unidade da tela ou perde histórico | B6, C3, D3 · CA03, conta sem unidade, janela longa, mês com mais de 100 mil linhas |
| Reversão concorre com eliminação ou há arquivos remanescentes | B6, C3 · CA02, nova geração, falha por fase, manifesto, outra empresa e replay |
| Interface anuncia sucesso antes da API ou restaura dados de aba antiga | C1–C3, D1–D4 · contrato real/falso, troca de sessão, erro de rede e celular |

## Antes da execução autorizada

- [ ] Classificar em chat novo, confirmar bases e dependências da F1 e aprovação da tabela. Depois de autorizado, conferir `git status --short --branch`, `git diff --stat`, `docker info`, versões instaladas e estado local. Nunca sobrescrever alteração concorrente.
- [ ] Caracterizar o comportamento atual com `pnpm --filter @app/core exec vitest run src/access/panel-context.test.ts` e `pnpm --filter @app/api exec vitest run test/route-inbound.int.test.ts test/imports-jobs.int.test.ts`. Registrar o que já falha. Reproduzir a lacuna E14b-7 com o cenário B4 antes de corrigi-la. Não atribuir resultado ao planejamento.
- [ ] Preparar Orion e Cedro, empresas fictícias A e B, duas unidades em A, uma em B. Incluir dono, gerente com e sem folha, lançador com e sem painel, contador, dono sem unidade, usuário sem vínculo e equipe interna. Incluir um usuário dono em A e gerente em B. Validar permitido, negação cruzada, ausência de efeito colateral e corpo sem campos proibidos em todas as fronteiras.

## A · Preparação e regras no Codex

### Task A1: Formalizar as decisões da F9 — NATIVA

**Depende** da conferência inicial. **Executor** Sol, orquestrador. **Risco** aplicar uma exceção de autorização não registrada. **Modify** `docs/decisoes.md`, `docs/requisitos.md`, `docs/arquitetura.md` e `docs/planos/pendencias.md`. **Consumes** Spec §1. **Produces** DD e versão referenciáveis por todas as tarefas.

- [ ] Conferir RF02.R1/R9, RNF02.R8, DD-33/43, RF37, RF29, RNF03.R4 e a fonte E14b-7. Registrar as mudanças da Spec primeiro em decisões e requisitos, com os números reservados **DD-55** e **1.33**. Preservar DD-56 e 1.34 para a F11. Se houver outra ocupação, sinalizar a colisão antes de editar. Incluir a exceção de entrega, contagem de convidados, áudio bloqueado e prazo de reversão.
- [ ] Ajustar arquitetura de acesso restrito e portabilidade. Corrigir F11 para F9 no índice sem dar baixa. Conferir `rg -n "E14b-7|owner_no_unit|RF37" docs/planos/pendencias.md docs/arquitetura.md docs/requisitos.md` e `git diff --check`. Evidência: referências coerentes, item ainda aberto e sessão sem vínculo preservada.
- [ ] Usar a [divisão entre IAs](../../planos/divisao-ias.md#3-como-aproveitar-as-três-simultaneamente). A F9 integra as migrations primeiro. A F11 testa depois o PDF e as perguntas como leitura autorizada e inclui os próprios dados no encerramento de B6.

Sugestão `docs: registra regras de assinatura e escopo da E14b-7`.

### Task A2: Política efetiva, cotas e preços — CRÍTICA

**Depende** A1. **Executor** Astra delegado. **Risco** financeiro e autorização por conta. **Create** `core/subscription/{catalog,policy,pricing,index}.ts` e `core/subscription/{policy,pricing}.test.ts`. **Modify** `core/index.ts`, `core/access/panel-context.ts`, `core/signup/signup-defaults.ts`, `core/media/limits.ts`, `core/internal/effective-limits.ts`. **Test** também `core/internal/effective-limits.test.ts`.

**Consumes** `AccountStatus`, `Actor`, `LimitOverrides` e `Clock`. **Produces** `effectiveAccount(snapshot: AccountSnapshot, now: Date): EffectiveAccount`, `decideAccountAction(account: EffectiveAccount, actor: Actor, intent: AccountIntent): AccountDecision`, `quotePlan(input: QuoteInput, catalog: PlanCatalog): PlanQuote` e `effectiveLimits(overrides, plan)`. Definir juntos os tipos discriminados da Spec, seções 2 e 4. Manter `accountAllows` como decisão básica de leitura/escrita.

- [ ] TDD RF01.R15–16 e RF37.R1–3. Exercitar instante anterior, igual e posterior a `trialEndsAt`, D+7/D+8 em São Paulo, teste sem contratação, extensão, atraso, cancelamento e fechamento terminal.
- [ ] RF04/05, RF21 e CA04. Com três unidades e teto de uma, exigir `excessUnits === 2`. Usuários convidados contam uma vez. Contador e desativado não contam. Checar `totalCents === 26000` para 10.000 + duas de 8.000. Testar 239/240/300 consultas, 1.000 e override zero. Não converter preço ausente em gratuidade.
- [ ] `pnpm --filter @app/core exec vitest run src/subscription src/internal/effective-limits.test.ts src/usage/query-quota.test.ts`. Evidência: tabela de transições e invariantes em verde, sem infra no core.

Sugestão `feat(core): centraliza acesso e política comercial provisória`.

## B · Backend no Codex

### Task B1: Persistência, concorrência e isolamento — CRÍTICA

**Depende** A2. **Executor** Astra delegado. **Risco** RLS, migração e corrida de autorização. **Create** `db/schema/subscription.ts`, migration SQL e metadados gerados, `db/src/{subscription-repo,account-write}.ts`, `db/test/subscription.int.test.ts`. **Modify** `db/schema/{index,tenant-base,messages}.ts`, `db/src/{index,signup-repo,panel-access-store,tenant-trial-admin,schema.test}.ts`, `db/test/fixtures.ts`. **Test** `db/test/isolation.int.test.ts` e `db/test/panel-access-store.int.test.ts`.

**Consumes** política A2 e `Transaction`. **Produces** `lockAccount(tx, tenantId): Promise<AccountSnapshot>` e `assertWritableIn(tx, tenantId, actor, intent, clock): Promise<void>` com erro tipado. Leituras de estado atual e histórico, comandos, efeitos e pacotes conforme Spec §5.

- [ ] Testar abertura de nova empresa e migração de dados legados, com plano desconhecido, data nula, restrição anterior e conta encerrada. Emitir inconsistências sem expor identificadores pessoais. Não presumir contratação ou reinício do teste.
- [ ] Seguir `tabela-nova.md`. Gerar com `pnpm db:generate --name f9_subscription`, revisar SQL, FKs, CHECK, índices parciais e escopo autor/empresa, FORCE RLS, GRANT e REVOKE. Atualizar `TABLES`, `insertsFor`, `createTenant` e lista/contagem do schema. Projetar estado efetivo sem leitura ampla da assinatura por papéis técnicos.
- [ ] Testar A/B, ausência de contexto, referência cruzada, histórico não editável e bloqueio entre duas conexões. Suspender o escritor, alterar situação na segunda conexão e comprovar releitura após a trava. `pnpm --filter @app/db exec vitest run test/subscription.int.test.ts` e, ao concluir schema, `pnpm --filter @app/db test:int`. Evidência: SQL revisado e meta-teste verde. **Luís** aplica `pnpm db:migrate` no banco local.

Sugestão `feat(db): protege o ciclo da assinatura por empresa`.

### Task B2: Cobranças, relógio e efeitos idempotentes — CRÍTICA

**Depende** B1. **Executor** Astra delegado. **Risco** cobrança duplicada ou liberação indevida. **Create** `api/src/modules/subscription/{billing-gateway,apply-event,reconcile,dispatch-effects}.ts`, `api/src/infra/{fake-billing-gateway,subscription-worker}.ts` e `api/test/subscription-billing.int.test.ts`. **Modify** `api/src/{composition,worker}.ts`, `api/src/modules/internal/effective-limits-for.ts`, `api/src/http/internal/internal-routes.ts`, `db/src/{tenant-trial-admin,tenant-limits-store,internal-reader}.ts`.

**Consumes** B1 e A2. **Produces** `BillingGateway` da Spec §4, `applyBillingEvent(event: BillingEvent): Promise<EventOutcome>` e `reconcileAccount(tenantId, now): Promise<ReconcileResult>`.

- [ ] Usar relógio e adaptador falsos, rejeitar produção. Emitir, falhar e pagar a fatura, contratar, elevar, reduzir, reverter e recusar valor divergente. Testar sequência 1, 3, 2, 2, reconciliação de lacuna e pagamento tardio após cancelamento. A entrada não aceita cartão nem marca de quitação do cliente.
- [ ] Simular D+1, D+7 e D+8, extensão F10 e atraso do cron. Revalidar excedente na virada, sem reduzir o contrato se a conta cresceu. Conferir as mesmas cotas no painel, canal e F10. Separar P20. Processar efeitos persistidos, fila com DLQ criada antes, validação Zod, lotes e `perJobResults`. Repetir após queda entre commit e envio.
- [ ] `pnpm --filter @app/api exec vitest run test/subscription-billing.int.test.ts test/internal-routes.int.test.ts`. Evidência: uma cobrança por comando e um aviso por marco/destinatário, estado correto com relógio avançado e nenhuma chamada externa.

Sugestão `feat(api): reconcilia assinaturas e cobranças simuladas`.

### Task B3: Fechar as escritas do painel — CRÍTICA

**Depende** B1–B2. **Executor** Astra delegado. **Risco** alteração após revogação ou vaga duplicada. **Modify** `api/src/http/panel/panel-context.ts`, `api/src/http/entries/entries-routes.ts`, `api/src/http/settings/{catalog,categories,suppliers,units,members,accountants,tax,fee-reapply,support-access}-routes.ts`, `api/src/http/restricted/restricted-units-routes.ts`, `api/src/modules/members/{create-member,update-member}.ts`, `api/src/modules/accountants/invite-accountant.ts` e `db/src/{panel-entry-writer,catalog-settings-repo,categories-settings-repo,suppliers-settings-repo,unit-settings-repo,members-repo,member-directory,tax-repo,fee-reapply-repo,support-access-store}.ts`. **Create/Test** `api/test/subscription-panel.int.test.ts`.

**Consumes** `assertWritableIn`. **Produces** `checkCapacityIn(tx, tenantId, delta): Promise<CapacityDecision>` em `db/src/account-write.ts` e recusas uniformes antes dos efeitos.

- [ ] Cobrir a matriz da Spec §3 por rota, inclusive POSTs de prévia, exclusão em lote, mescla, reativação restrita e revogação de suporte. Provar 403 `account_read_only` para escrita em somente leitura, negativa de escopo sem informação alheia e exportação preservada. Nenhuma versão, contato ou fornecedor criado no ramo negado.
- [ ] Serializar vaga e mudança de situação. Duas ativações disputam a última vaga, só uma vence. Contato global não pode ser criado antes da reserva ou alterado fora da autorização. Testar falha intermediária, usuário compartilhado e encerramento de sessões após redução.
- [ ] `pnpm --filter @app/api exec vitest run test/subscription-panel.int.test.ts test/settings-members.int.test.ts test/restricted-units.int.test.ts test/entries-panel.int.test.ts`. Evidência: matriz HTTP e comparação SQL antes/depois.

Sugestão `fix(api): revalida escrita e capacidade na transação do painel`.

### Task B4: Recusar lançamentos bloqueados no WhatsApp — CRÍTICA

**Depende** B1–B2. **Executor** Astra delegado. **Risco** E14b-7, CA01 e troca de empresa. **Create** `api/src/modules/inbound/account-decision.ts` e `api/test/subscription-inbound.int.test.ts`. **Modify** `core/ports/ports.ts`, `core/conversation/sender.ts`, `db/src/{inbound-processing-repo,inbound-sender-repo,sender-directory,tenant-conversation-repo,choice-store,entry-store,message-reprocess}.ts`, `api/src/modules/inbound/{route-inbound,process-inbound,messages}.ts`, `api/src/modules/entries/entry-handlers.ts`, `api/src/modules/queries/query-handlers.ts` e `api/src/modules/internal/reprocess-message.ts`.

**Consumes** `ClaimedInboundMessage.receivedAt` e histórico B1. **Produces** `decideInboundAccount(message, sender, now): Promise<InboundAccountDecision>` com empresa fixada, escopo de consulta e impedimento definitivo de lançamento.

- [ ] Reproduzir em teste antes da correção: planilha de A bloqueada cai na análise ou produz efeito. Injetar remetente com A e B, preferências e citação. Cobrir troca de vínculo antes do claim e recusa sem redirecionar. Conferir mensagem original única e status final.
- [ ] Executar texto, áudio, foto, XML, CSV, XLSX, OFX, correção, desfazer, pergunta de lançamento, consulta livre, resumo e pergunta de consulta. Asserções da Spec §3: aviso literal de fim do teste uma vez, zero downloads bloqueados, lotes, perguntas de lançamento, fornecedores, lançamentos e versões. Permitir consulta autorizada com cota e registrar IA realmente consumida. Não mostrar valores ou dados comerciais na recusa.
- [ ] Vencer, receber, contratar, só então consumir. Repetir job e tentar reprocessar pela F10. A mensagem antiga nunca grava. Uma nova grava exatamente uma vez. Inverter a corrida durante a extração e simular falha de aviso após commit.
- [ ] `pnpm --filter @app/api exec vitest run test/subscription-inbound.int.test.ts test/whatsapp-queries.int.test.ts test/entries-flow.int.test.ts test/reprocess.int.test.ts`. Evidência: contagens SQL e dos adaptadores, sem rede e sem alteração do caminho rápido do webhook.

Sugestão `fix(whatsapp): preserva mensagens bloqueadas sem gerar lançamentos`.

### Task B5: Importação e automações sob a mesma política — CRÍTICA

**Depende** B3–B4. **Executor** Astra delegado. **Risco** efeitos parciais ou repetidos. **Modify** `api/src/http/imports/imports-routes.ts`, `api/src/modules/imports/{import-access,analyze-import,apply-import,register-panel-nfe,undo-import}.ts`, `api/src/modules/fiscal/register-nfe-xml.ts`, `api/src/modules/fee-reapply/run-fee-reapply.ts`, `db/src/{import-repo,entry-store,fee-reapply-repo}.ts`. **Create/Test** `api/test/subscription-jobs.int.test.ts`.

**Consumes** A2, B1, B4. **Produces** `undoIn(tx, input): Promise<UndoOutcome>` e adaptação dos writers de análise, aplicação, XML e taxas. Expor a decisão de intenção da A2 para as integrações futuras da E13.

- [ ] Bloquear antes de upload, criação e fila. Forçar mudança de situação entre download e commit, antes da análise, de cada decisão e de aplicar. Limpar upload órfão. Aplicar e desfazer incluem conciliação, fornecedores, versões e marca do lote atomicamente. Distinguir recuperação de XML já salvo de tentativa de novo lançamento.
- [ ] Parar reaplicação entre lotes e no retry de conflito. Preservar progresso confirmado, não criar efeitos posteriores e gravar erro técnico terminal. Simular intenção de recorrência e envio em cada estado, sem implementar E13.
- [ ] `pnpm --filter @app/api exec vitest run test/subscription-jobs.int.test.ts test/imports-routes.int.test.ts test/imports-jobs.int.test.ts test/entries-nfe.int.test.ts test/fee-reapply-job.int.test.ts`. Evidência: matriz de formatos e canais sem escrita parcial, inclusive com perda de acesso à folha.

Sugestão `fix(api): protege importações e automações contra mudança de situação`.

### Task B6: Portabilidade e encerramento irreversível — CRÍTICA

**Depende** B1–B5. **Executor** Astra delegado. **Risco** perda ou retenção indevida de dados. **Create** `api/src/modules/subscription/{full-export,close-account,purge-files}.ts`, `db/src/account-closure.ts`, `api/test/subscription-closure.int.test.ts` e `db/test/account-closure.int.test.ts`. **Modify** `core/ports/ports.ts`, `api/src/modules/exports/{generate-export,export-authorization}.ts`, `api/src/infra/{media/local-media-store,exports/local-export-store,subscription-worker}.ts`, `api/src/composition.ts`, `db/src/{exports-repo,entry-reader}.ts`. Usar as estruturas de B1. Qualquer ajuste SQL adicional segue a mesma regra de migration.

**Consumes** geração de cancelamento, RF29 e armazenamento. **Produces** `requestFullExport(owner, requestId): Promise<PackageRef>`, `closeIfEligible(tenantId, generation, now): Promise<ClosureResult>` e `purgeTenantFiles(manifest): Promise<PurgeEvidence>`.

- [ ] Provar CA03 no dia 30 com duas unidades, uma inativa, lixeira e histórico. Testar conta vazia, mais de 24 meses, 100.001 lançamentos no mesmo período e perda do papel antes do download. Comparar IDs e versões do ZIP com SQL independente, sem omissão ou duplicata.
- [ ] Simular D84, D90, D91, múltiplos donos, entrega tardia, indisponibilidade de arquivo, falha no aviso e expiração do link. Pendente impede eliminação. Após sucesso tardio garantir a janela da Spec §6. Reverter e cancelar novamente, enviar job da geração anterior e exigir zero efeito.
- [ ] Exercitar CA02 com armazenamento em memória e pasta sintética isolada. Provar ausência em SQL e na enumeração de mídias, auxiliares, órfãos e exportações. Interromper antes e depois do commit e durante remoção. Provar que o manifesto retoma sem falso sucesso, sem liberar download ou remover objetos de B, mesmo com identidade compartilhada. Validar retenções mínimas, ausência de PII na prova e reaplicação após restauração sintética.
- [ ] `pnpm --filter @app/db exec vitest run test/account-closure.int.test.ts` e `pnpm --filter @app/api exec vitest run test/subscription-closure.int.test.ts test/exports-worker.int.test.ts`. Evidência: inventário por tabela e prefixo, corrida controlada entre reversão e fechamento, isolamento e falhas recuperadas.

Sugestão `feat(api): entrega exportação integral e comprova eliminação por empresa`.

## C · Contrato e integração no Codex

### Task C1: Fixar DTOs, comandos e exemplos — CRÍTICA

**Depende** A2 e B1. Pode ser preparada antes de B2 se a classificação mantiver as dependências e as revisões. **Executor** Sol delegado. **Risco** quebra de contrato e divulgação de dados. **Create** `core/contracts/subscription.ts`, `core/contracts/subscription.test.ts` e `api/test/support/subscription-examples.ts`. **Modify** `core/contracts/index.ts`.

**Consumes** tipos A2 e Spec §7. **Produces** `subscriptionViewSchema`, `invoicePageSchema`, `quoteRequestSchema`, `quoteResponseSchema`, `subscriptionCommandSchema`, `subscriptionResultSchema`, `subscriptionErrorSchema`, `ownedSubscriptionListSchema`, `fullExportRequestSchema`, `fullExportPackageSchema` e tipos inferidos. Reusar `exportLinkResponseSchema`.

- [ ] Construir exemplos sintéticos dos quatro estados e das quatro ações, fatura vazia e paginada, cotação com excedentes, erro de versão, pacote em andamento, parte vencida e usuário sem unidade. Fixar os literais de §7, motivos RF37.R5 e nulabilidade de teste. Testar `safeParse` positivo e negativo para cada família.
- [ ] Recusar valor inseguro ou fracionário, plano desconhecido, campo estranho, cartão, empresa no corpo, valor escolhido pelo cliente, ação com campos de outra e motivo inválido. Exemplos sanitizados reutilizáveis pelo fake sem importar a API no bundle web.
- [ ] `pnpm --filter @app/core exec vitest run src/contracts/subscription.test.ts src/contracts/exports.test.ts`. Evidência: catálogo de exemplos aceitos e rejeitados e exports públicos conferidos.

Sugestão `feat(core): publica contratos da assinatura e portabilidade`.

### Task C2: Autorizar e servir assinatura e faturas — CRÍTICA

**Depende** B2, B3 e C1. **Executor** Sol delegado. **Risco** fraude de preço, cobrança repetida ou vazamento. **Create** `api/src/http/subscription/subscription-routes.ts` e `api/test/subscription-routes.int.test.ts`. **Modify** `api/src/{app,composition}.ts` e `db/src/subscription-repo.ts`.

**Consumes** C1, autorização da F2 e serviço B2. **Produces** `GET/PATCH /api/subscription`, `POST /api/subscription/quote` e `GET /api/subscription/invoices` da Spec §7.

- [ ] TDD por rota e papel. Exercitar 401, 403, origem, contexto divergente, dono de A e gerente de B, acesso direto e corpo cru sem preços indevidos. Conferir que a F10 continua apenas com metadados permitidos. Testar vencimento e regularização sem exigir conta gravável.
- [ ] Confirmar CA04 com excedentes, cotação vencida, adulteração e corrida de capacidade. Forçar colisão pela chave com transação aberta, verificar replay após nova versão, outra empresa, outro autor e corpo trocado. Um comando e uma cobrança. Reautorizar antes de devolver dados e testar o ramo de colisão por mutação temporária.
- [ ] `pnpm --filter @app/api exec vitest run test/subscription-routes.int.test.ts test/panel-context.int.test.ts`. Evidência: respostas reais validadas por C1, erros fixos e ausência de mutação indevida.

Sugestão `feat(api): integra cotação e gestão de assinatura do dono`.

### Task C3: Entregar acesso limitado e pacote integral — CRÍTICA

**Depende** B6 e C2. **Executor** Astra delegado. **Risco** alcançar outra empresa ou liberar a sessão restrita. **Create** `api/src/http/restricted/restricted-subscription-routes.ts`, `api/src/http/subscription/full-export-routes.ts` e `api/test/restricted-subscription.int.test.ts`. **Modify** `api/src/{app,composition}.ts`, `db/src/panel-access-store.ts` e `api/src/modules/exports/export-authorization.ts`.

**Consumes** C1, B6 e sessão verificada. **Produces** `GET /api/restricted/owned`, operações de `/api/restricted/owned/:membershipId` e `/api/subscription/exports` da Spec §7. Para cada base de pacote, implementar `POST /`, `GET /:id`, `POST /:id/parts/:partId/link` e entrega autenticada em `GET /:id/parts/:partId/download` com token temporário.

- [ ] Testar `owner_no_unit` com duas empresas e dono sem unidade em A com sessão completa por B. Conferir vínculo atual em todas as operações, inclusive link e entrega sem cabeçalho de contexto. Nenhum acesso geral ao tenant de A. `no_membership`, contador, equipe sem vínculo, troca de titular e empresa fechada não obtêm dados. IDs cruzados têm o mesmo 404.
- [ ] Cobrir pedido integral sem filtro, progresso e link no dia 30, restrição após D90, janela excepcional e expiração. Não ampliar autorização da exportação comum. Forçar revogação entre pedido, geração e download.
- [ ] `pnpm --filter @app/api exec vitest run test/restricted-subscription.int.test.ts test/restricted-units.int.test.ts test/exports-routes.int.test.ts`. Evidência: respostas e negativas da matriz, vínculo validado e nenhuma alteração no contexto geral.

Sugestão `feat(api): limita assinatura e portabilidade ao vínculo do dono`.

## Repasse entre clientes

- [ ] Antes de D1, conferir aprovação de B1–B6 e C1–C3 na versão entregue. Registrar no progresso local branch, bases, hashes dos contratos, exemplos, comandos, pareceres, decisões e eventuais limitações. Informar caminhos da Spec e deste plano ao Antigravity. Não copiar credenciais nem executar dois escritores em paralelo.
- [ ] Codex mantém `packages/core`, `packages/db` e `apps/api`. Antigravity recebe `apps/web`, testes da interface e linhas correspondentes do dicionário na sua vez. Se faltar um campo, devolver a C1–C3 para revisão dos impactos e repetir provas afetadas antes da retomada. Sem contratos paralelos no frontend.
- [ ] O repasse inclui descrições de sucesso, erro e respostas sintéticas, sem depender de backend em produção. D1 recebe dados de apresentação já preparados. D2–D4 assumem as decisões sensíveis da interface e a API falsa.

## D · Interface no Antigravity

### Task D1: Compor página e estados visuais — NATIVA

**Depende** do repasse. **Executor** orquestrador Helium High. **Risco** navegação e acessibilidade. **Create** `web/app/(app)/configuracoes/assinatura/page.tsx`, `web/features/subscription/{subscription-view,invoice-list}.tsx` e `web/features/subscription/subscription-view.test.tsx`. **Modify** `web/features/settings/settings-pages.tsx`, `web/components/account-banner.tsx` e `web/e2e/routes.ts`. **Test** `web/features/settings/settings-index.test.tsx` e `web/lib/routes-list.test.ts`.

**Consumes** dados de apresentação e callbacks tipados. **Produces** `SubscriptionView` visual e composição com `PageGuard action="subscription:manage"`, card pelo filtro existente e link do dono. Sem decisão de autorização, cálculo, cliente de dados, simulação de papéis ou cache nesta tarefa. Qualquer ampliação sensível vai a D2–D4.

- [ ] Testar título, ordem recebida, conteúdo vazio, carregamento, erro e nova tentativa. Usar grade de planos, Badge local, select nativo, Textarea, AlertDialog, tabela e cartões conforme Spec §8. Preservar foco e contraste. Sem cópia de paleta, extração transversal ou novo item principal.
- [ ] `pnpm --filter @app/web exec vitest run features/subscription/subscription-view.test.tsx features/settings/settings-index.test.tsx lib/routes-list.test.ts`. Evidência: rota listada, cartão visível com a ação existente e componentes sem dependência de outra feature.

Sugestão `feat(web): compõe a página de assinatura nas configurações`.

### Task D2: Integrar cotação, alterações e concorrência — CRÍTICA

**Depende** D1 e C2. **Executor** Neon delegado. **Risco** cobrança, permissão e cache. **Create** `web/features/subscription/{subscription-api,use-subscription}.ts`, `web/features/subscription/subscription-screen.tsx` e `web/features/subscription/subscription-screen.test.tsx`. **Modify** página D1 e `web/components/account-banner.test.tsx`.

**Consumes** C1–C2. **Produces** `subscriptionApi(client: ApiClient)` e `useSubscription(ctx)`, consulta, cotação e mutações validadas. Ações disponíveis vêm da assinatura e o controle de visibilidade global de `allowedActions`.

- [ ] Cobrir `read_only` com regularização, `pending` com escrita, cancelamento por motivo, confirmação e reversão. Dar total do servidor diferente da soma aparente e exigir seu valor formatado. Conferir 422 com quantidades exatas e sem cálculo na tela.
- [ ] Usar `tenantKey`, `useRef` e chave UUID por tentativa idêntica. Simular duplo clique, offline, 503, conflito de versão e troca de empresa em outra aba. Preservar entrada sem reenviar para a outra empresa. Ao confirmar, invalidar consultas da empresa, atualizar casca e ações. Não expor preço de A ao abrir B.
- [ ] `pnpm --filter @app/web exec vitest run features/subscription/subscription-screen.test.tsx components/account-banner.test.tsx`. Evidência: chamada única, reenvio com a mesma chave, valores do servidor e contexto atualizado.

Sugestão `feat(web): integra assinatura e regularização com a API`.

### Task D3: Entregar histórico, exportação e modo restrito — CRÍTICA

**Depende** D2 e C3. **Executor** Neon delegado. **Risco** vazamento de fatura, pacote ou informação restrita. **Create** `web/features/subscription/{owned-subscriptions,full-export}.tsx` e `web/features/subscription/owned-subscriptions.test.tsx`. **Modify** `web/app/(restricted)/acesso-restrito/page.tsx`, `web/app/(app)/empresas/page.tsx`, `web/components/context-switcher.tsx`, cliente, tela e histórico de D1–D2, `web/features/imports/{new-import-screen,import-detail-screen,import-preview,import-rows,undo-dialog}.tsx`. **Test** também `web/features/imports/import-detail-screen.test.tsx`.

**Consumes** C1 e C3. **Produces** `OwnedSubscriptions` e `FullExport` compostos pelas páginas, sem dependência entre features. Progresso, paginação, validade e autorização vêm do servidor.

- [ ] Mostrar empresa selecionada explicitamente, permitir escolha entre vínculos próprios e descartar resposta de A que chegue depois da troca para B. Não criar cookie de empresa artificial. Cobrir uma única empresa regular mais uma sem unidade. Histórico e pacote não aparecem para terceiros.
- [ ] Consultar progresso apenas enquanto pendente. Gerar link por parte sob demanda, sem guardar URL. Testar expiração e entrega tardia. Ocultar upload, mapeamento, decisão, confirmação e desfazer sem escrita, sem ampliar visibilidade de linhas ou folha. Conferir perda do papel com a página aberta.
- [ ] `pnpm --filter @app/web exec vitest run features/subscription/owned-subscriptions.test.tsx features/imports/import-detail-screen.test.tsx`. Evidência: sem consultas indevidas, exposição transitória ou vazamento de dados entre vínculos.

Sugestão `feat(web): integra portabilidade e acesso limitado do dono`.

### Task D4: Provar o contrato na API falsa e no navegador — CRÍTICA

**Depende** D1–D3. **Executor** Neon delegado. **Risco** uma simulação permissiva mascarar erro real. **Create** `web/e2e/fake-subscription.mjs`, `web/e2e/subscription.spec.ts` e `web/features/subscription/fake-subscription-contract.test.ts`. **Modify** `web/e2e/{fake-api.mjs,routes.spec.ts,imports.spec.ts}` e personas de contexto. **Consumes** C1 e matriz real de C2–C3. **Produces** prova de paridade, desktop e Mobile Chrome.

- [ ] Validar respostas falsas com os schemas públicos e exemplos verificados. Isolar persona por sessão, testar reset e semear `fr_ctx` apenas quando aplicável. Não inferir segurança do resultado do fake. Incluir negativas diretas de papel, unidade, vínculo e contexto dos testes reais.
- [ ] Cobrir teste vencido, retomada, pendência, atraso, redução recusada e agendada, cancelamento, reversão, exportação, faturas, conta sem unidade, acesso negado e troca de empresa. Medir 360 px, sem rolagem horizontal, foco e alvos de 44 px em toque. `POST /__reset` antes e depois, um worker.
- [ ] `pnpm --filter @app/web exec vitest run features/subscription/fake-subscription-contract.test.ts` e `pnpm --filter @app/web exec playwright test e2e/subscription.spec.ts e2e/imports.spec.ts e2e/routes.spec.ts --workers=1`. Evidência: projetos Desktop Chrome e Mobile Chrome com os cenários aprovados e divergências reconciliadas com Codex.

Sugestão `test(web): cobre assinatura e integração do painel em celular e desktop`.

## E · Revisão e fechamento

### Task E1: Integrar evidências e fechar a etapa — NATIVA

**Depende** de A1–D4, 13 revisões de CRÍTICAS e parecer conjunto aprovado. **Executor** orquestrador Sol no retorno ao Codex. **Risco** marcar a etapa sem prova. Esta tarefa consolida evidências. Correções de código voltam à respectiva tarefa, classe e revisão. **Create** `docs/planos/F9-roteiro.md`. **Modify** `docs/planos/{painel,andamento,pendencias}.md` e conferir `.claude/dicionario-testes.md`. **Consumes** bases originais e relatórios. **Produces** rastreabilidade CA01–04, E14b-7 e pendências residuais.

- [ ] Pedir a revisão conjunta em contexto novo no cliente de fechamento, Astra no Codex ou Gemini Carbon no Antigravity. Incluir bases originais, todos os caminhos de A2, B1–B6, C1–C3, D2–D4 e integrações de A1/D1. Conferir autorização, dinheiro, filas, idempotência, RLS, limpeza e paridade web/API. Não aceitar parecer de versão anterior a uma correção.
- [ ] Executar `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm test:int` e, em PowerShell com CI habilitado para a execução, `$env:CI='true'` seguido de `pnpm --filter @app/web test:e2e`. Restaurar o valor anterior de CI. Usar ambiente sintético isolado. Conferir `git diff --check` e comparar estatísticas com e sem `--ignore-cr-at-eol`. Evidência: resultados efetivos, sem atribuir aprovação a verificações não realizadas.
- [ ] Roteiro para o fim do desenvolvimento com contas fictícias, desktop e celular, URLs `/configuracoes/assinatura`, `/acesso-restrito`, `/empresas`, `/importacoes` e `/exportacoes`, mensagens de exemplo, simulação de cobrança e relógio controlado. Cobrir CA01–04, arquivo bloqueado, reativação sem replay, empresa vizinha intacta e eliminação apenas em ambiente descartável.
- [ ] Conferir “Pronto quando” da F9. Só então atualizar data e situação no painel, encerrar E14b-7 na fonte e retirar a linha do índice. Não fechar pendências vizinhas inteiras. Separar bloqueios de desenvolvimento, preparação para piloto (P03, provedor, retenção, envio real e migração local pelo Luís) e auditoria final de design, usabilidade, qualidade, otimização e segurança. Validação humana posterior não bloqueia a etapa ou PR.
- [ ] Propor, sem criar, melhorias recorrentes de regra, skill, hook, guia de módulo e subagente. Entregar resultados, pendências, autores e revisores efetivos, desvios e sugestões de commits.

Sugestão `docs: fecha F9 e registra roteiro de assinatura e encerramento`.
