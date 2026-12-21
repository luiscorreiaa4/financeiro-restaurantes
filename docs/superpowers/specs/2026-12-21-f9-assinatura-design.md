# F9 · Assinatura, planos e encerramento da conta

Desenho aprovado em 21/12/2026 · [Plano de implementação](../plans/2026-12-21-f9-assinatura.md) · [Origem F9](../../planos/painel.md#f9-assinatura-plano-e-encerramento-da-conta--m-nova)

## 1. Objetivo e precedência

Entregar [RF37.R1–R6, Obs1–5 e CA01–04](../../requisitos.md#rf37--assinatura-plano-período-de-teste-e-encerramento-da-conta) e RF01.R15–16 com a mesma decisão de acesso em painel, WhatsApp, importações e automações. A prova central é contratar depois de vencer o teste, voltar a lançar imediatamente e manter as mensagens antigas sem lançamento.

Base de leitura em 21/12/2026: requisitos **1.32** de 16/12/2026. Ver [decisões](../../decisoes.md) DN-02, DN-11, DD-06/07, DD-31–33, DD-36, DD-42/43, DD-45, DD-48–51 e DD-53/54, [arquitetura](../../arquitetura.md#contexto-do-painel) e [andamento](../../planos/andamento.md). F1 concluída. A F2 já tem controle de leitura. F5, F6, F10, F13 e E14 fornecem os fluxos que a F9 integra.

**E14b-7 pertence à F9.** O [índice](../../planos/pendencias.md) aponta F11, enquanto a [fonte](../../planos/andamento.md#da-e14-importações-e-xml-de-nf-e-04122026) registra conta somente leitura ou cancelada e a planilha guardada que falha na análise. Prevalece RF37. Corrigir a etapa em A1 e retirar a pendência só em E1, com evidência. F11 permanece responsável pelo PDF e pelas perguntas do painel.

A aprovação cobre este recorte. As seções 2, 6 e 7 do [mapeamento do painel](../../planos/mapeamento-painel.md) e a [divisão entre IAs](../../planos/divisao-ias.md) servem de apoio. Não há aprovação automática de outros endpoints, extrações de componentes, F0-1, F11 ou E13. Provedor real, preços definitivos, identidade visual, captura por e-mail, recorrências, alertas de produto, envio real da Meta, S3 e deploy ficam fora.

### Mudanças a registrar antes do código

A1 registra a **DD-55** e a versão **1.33** dos requisitos antes de ajustar arquitetura e planos. A F11 tem reservadas a DD-56 e a versão 1.34. Integrar as migrations da F9 primeiro. Na F11, estender o inventário de encerramento da seção 6 às novas tabelas e filas. Em `read_only`, preservar PDF e perguntas para quem tem permissão de leitura.

- RF02.R1/R9, CA10 e RNF02.R8 limitam a sessão restrita. DD-33 e a arquitetura a descrevem sem contexto. DD-43 já prevê reativar uma unidade em rota própria. Documentar essa exceção e a nova permissão de assinatura e exportação integral **só para dono ativo de empresa sem unidade ativa**, inclusive com outra empresa acessível. Preservar as restrições de `no_membership`.
- RF37.Obs2/3, RF11, RF13 e RF20. Guardar o conteúdo original e a referência recebida, aceitar consultas autorizadas por texto e orientar o envio por texto no caso de áudio bloqueado. Não baixar o anexo para descobrir a intenção.
- RF04.Obs2, RF05.Obs4, RF21.R3, RF37.R1–3 e P03. Registrar contagem de vagas, precedência da cota, carência e tratamento da virada de ciclo. DD-54 C10 mantém a extensão interna. A F9 determina o efeito sobre a situação.
- RF37.R6, Obs4/5, CA02/03, RF29 e RNF03.R4. Distinguir o momento irreversível de encerramento da confirmação de remoção física. Explicitar a exceção por entrega pendente e o acesso limitado após o prazo. Preservar a exigência de ausência de dados e arquivos no sucesso de CA02.

## 2. Situação efetiva e autorização

O domínio puro recebe um retrato da empresa, o relógio e a intenção. O adaptador busca dados e grava a transição. `tenants.plan/status`, início e fim do teste continuam compatíveis com F1/F2/F10. A assinatura detalha ciclo, quantidade contratada, vencimento, referência opaca, mudança agendada, motivo do bloqueio, cancelamento e versão. O histórico permite reconstituir intervalos mesmo após reativação.

| Situação | Painel e exportação | Escritas e canal |
|---|---|---|
| `active` | Matriz RF06 e escopo da unidade | Permissão comum e limites. Pagamento `pending` em D+1 a D+7 ainda permite escrever, com aviso ao dono. |
| `read_only` | Leituras e exportações permitidas pelo papel. Assinatura só do dono. | Impedir mutações de negócio. Consultas por texto, ajuda e suporte seguem disponíveis. O dono pode contratar ou regularizar. |
| `canceled` | Até D90, só o dono lê e exporta. Após esse dia, se a entrega atrasar, apenas entrega, reversão e suporte. | Sem operações de negócio pelo canal. Reversão pelo dono até o fechamento. |
| `closed` | Empresa indisponível, inclusive links e sessões antigas. Outros vínculos independentes continuam válidos. | Nenhum acesso comercial, reprocessamento ou reativação. Só limpeza técnica pendente. |

**Precedência.** Encerramento é terminal. Depois prevalecem cancelamento vigente e bloqueio prévio sem causa reconhecida. Um teste sem contratação confirmada vence quando `now >= trialEndsAt`, inclusive com cobrança inicial pendente. Em contrato vigente, considerar a fatura exigível mais antiga em aberto. No dia do vencimento ainda está em dia, a partir de D+8 fica `overdue` em somente leitura. Datas civis seguem `America/Sao_Paulo`, instantes seguem `timestamptz`, intervalos incluem início e excluem fim. Falta ou incoerência de estado impede escrever e gera diagnóstico sem dados pessoais.

Recalcular ao ler o contexto, ao consumir jobs e depois de obter a trava de escrita. Uma varredura atrasada não concede prazo adicional. Estender teste pelo suporte conserva o limite atual de 1 a 90 dias por operação a partir do maior entre agora e fim anterior, com trilha da F10. Só remove a restrição de teste expirado quando a conta ainda é de teste. Contratação confirmada libera imediatamente. Pagamento liquida a fatura correspondente. Reversão recalcula a situação sem perdoar dívida nem reiniciar teste.

**Transação.** Preservar `accountAllows` e as permissões por ator, inclusive folha e unidade. `requireWritable()` é uma barreira antecipada. Na transação `withTenant`, travar primeiro a linha de `subscriptions` da empresa, depois os recursos em ordem estável, reler o relógio e validar situação, ator e capacidade antes de qualquer efeito. Transições e extensão interna usam a mesma ordem. Não manter a trava durante IA, armazenamento ou rede. Restringir o contato global de colaboradores a operação de banco delimitada na transação de negócio, sem conceder acesso geral a `users`. Preservar derrubada de sessões em redução de acesso.

Um bloqueio indiscriminado por método HTTP impediria exportar ou regularizar. Um guard só na rota deixaria uma corrida até a gravação. Separar leitura, mutação de negócio, gestão comercial, revogação, trilha técnica e eliminação. Nunca passar a intenção como autoridade escolhida pelo navegador.

## 3. Inventário de escritas e exceções

| Origem | Evidência atual e cobertura de F9 |
|---|---|
| Painel financeiro | `apps/api/src/http/entries/entries-routes.ts` e `packages/db/src/panel-entry-writer.ts`. Criar, editar, excluir, restaurar e excluir em lote. Preservar verificação de versão, autoria, regras de folha e idempotência. Prévia, origem, lixeira e histórico são leituras. |
| Configurações | `apps/api/src/http/settings/`. Formas, canais, categorias, fornecedores e mescla, imposto, taxas, unidades, membros, contadores e suporte. Incluir convite, alteração, desativação e reativação, inclusive `restricted-units-routes.ts`. Verificar capacidade em criação/reativação e mudança de papel. Recusar concessão de suporte bloqueada, preservar revogação. |
| Sessão e operação | Login, perfil, contexto, criação de outra empresa, ativação de convidado já contado, opt-in, auditoria, cota e uso de IA não são lançamentos. Autorizar cada efeito só quando cabível. Uma mudança de contexto não pode redirecionar uma escrita. A F10 preserva metadados RF38 sem receber valores de cobrança ou cartão. |
| Canal | `modules/inbound/route-inbound.ts`, `modules/entries/entry-handlers.ts`, `entry-store.ts`. Criação simples e múltipla, fornecedores, pergunta de lançamento e resposta, correção por reply, desfazer, áudio, imagem, nota e documento. Separar ajuda, cancelamento de pergunta do próprio tipo, escolha de contexto, resumos e consulta livre. |
| Importações | `http/imports/imports-routes.ts`, `modules/imports/`, `modules/fiscal/register-nfe-xml.ts` e `import-repo.ts`. XML manual, CSV, XLSX e OFX pelos dois canais. Conferir upload, lote, mapeamento, análise, decisão, confirmação, conciliação, aplicação e desfazer. `loadImportActor` já confere parte do fluxo. Tornar alterações e marca de desfazer atômicas. |
| Automações | `run-fee-reapply.ts` já verifica o autor por lote. Cobrir também cada gravação, conflitos e tentativas, reprocessamento F10, análise/aplicação e XML. Conservar lotes confirmados antes do bloqueio e registrar interrupção dos restantes. Jobs técnicos de entrega, falha e limpeza têm política própria. E13 deverá chamar a mesma política antes de gerar recorrências ou enviar resumos, com permissão e consentimento atuais. |

### E14b-7, inclusive fila atrasada

1. Manter o webhook RF11 rápido e idempotente por `wa_message_id`. Guardar `raw` e o instante de recebimento do banco. Expor `receivedAt` no claim do worker. Hoje o claim não entrega esse campo.
2. Resolver empresa conforme RF11.R5, preferência, citação, unidade e reply. Conservar histórico mínimo de vínculos e mudanças de roteamento desde a ativação da F9 para distinguir mudanças entre chegada e consumo. Persistir atribuição no primeiro processamento. Se a empresa na chegada for incerta, recusar sem redirecionar para outra. Revalidar vínculo atual. Mensagens sem associação segura não são atribuídas por semelhança de telefone durante a limpeza.
3. Calcular a situação na chegada, inclusive vencimento ainda não materializado. Persistir impedimento de escrita por mensagem. Revalidar agora e no commit. Se alguma verificação recusar, o reenvio nunca promove a mensagem bloqueada. Repetição após commit reconhece o efeito já gravado. Uma consulta também exige autorização atual antes da resposta.
4. Bloquear mídia antes de download, OCR, transcrição, arquivo, lote ou análise. Para texto livre, a extração existente distingue `query` em `entry-handlers.ts`. Preservar sua medição, permitir só a leitura autorizada e impedir rascunho de lançamento. Rascunho `kind: "query"` continua no interpretador de consultas. Nenhum fluxo fecha a pergunta de outro tipo.
5. Ao tentar lançar depois do teste, enviar uma vez “O período de teste terminou. Peça ao responsável para escolher um plano.” Para áudio, também orientar a consulta por texto. Em atraso ou cancelamento, aviso genérico de indisponibilidade sem valores. Manter desconhecido e contador no tratamento genérico. Concluir recusa como processamento terminal com aviso deduplicado. Falha de transporte repete só a entrega pendente. Reativação vale para novas mensagens.

## 4. P03 e cobrança

Um catálogo versionado em `packages/core/src/subscription/catalog.ts` centraliza `[PROVISÓRIO – P03]`. `TRIAL_DAYS` e a cota em `media/limits.ts` passam a derivar dele. Integrar cadastro inicial e de outra empresa, leitor interno, canal e painel de uso.

| Parâmetro | Tratamento |
|---|---|
| Teste e piloto | Toda empresa nasce `trial` ativa por 14 dias. Equipe estende pilotos conforme RF01.R15, 60 a 90 dias. Elegibilidade `founder` explícita, sem venda aberta ou inferência pelo tempo de teste. |
| Cotas | `essential` 300 e `professional` 1.000 consultas WhatsApp/mês. Manter provisoriamente o padrão existente de 300 para teste e fundador até definição. Sobreposição por empresa precede catálogo, inclusive zero. RF20.Obs5, RF21.R3 e mês da F10c. Aviso ao dono a 80%, recusa no canal a 100%, painel sem essa cota. P20 continua separado. |
| Capacidade | Unidades ativas dentro da quantidade contratada e do plano. Contar vínculos ativos ou convidados de dono, gerente e lançador. Excluir contador e desativado. Não contar duas vezes ao aceitar convite. Medir no tenant inteiro, mesmo com unidade selecionada. |
| Preço e ciclo | Mensal ou anual, em centavos seguros, primeira unidade e preço reduzido das adicionais por ciclo. Faixa sugerida de R$ 99 a R$ 199 não define tabela final. Preço de fundador, desconto e tetos ausentes só em cenários sintéticos. Configuração incompleta impede oferta comercial real. |
| Mudança | Direção definida pelo catálogo e direitos, sem deduzir pelo preço do fundador. Upgrade na confirmação. Redução no próximo ciclo, conferir excedentes ao pedir e ao aplicar. Se crescer nesse intervalo, manter plano e cobrança anteriores e avisar. Não inativar cadastros automaticamente. |

Exemplo independente para o simulador: primeira unidade de 10.000 e duas adicionais de 8.000 custam **26.000 centavos**. Três unidades ativas e destino com limite de uma devem informar exatamente duas a inativar.

### Adaptador e eventos

`BillingGateway.submit(command): Promise<BillingReceipt>` e `reconcile(subscriptionRef, afterSequence): Promise<BillingEvent[]>` isolam o provedor. O simulador usa relógio e roteiro injetados, recusa produção e não expõe uma rota de quitação. Regularizar solicita uma ação hospedada, nunca recebe cartão. O simulador devolve uma referência sintética e o teste injeta o evento confirmado. Sem provedor selecionado, não implementar checkout real, webhook público, nem ativar venda.

Cada evento validado contém `providerEventId, subscriptionRef, sequence, kind, occurredAt`. Contratação e mudança confirmadas referenciam comando, plano, ciclo e quantidade. Emissão, falha e pagamento identificam a fatura, com valor em centavos e BRL conferidos contra a obrigação, vencimento na emissão. Cancelamento e reversão referenciam comando e geração. O cancelamento local efetivo registra a intenção e interrompe a cobrança futura. Um evento atrasado não altera uma geração posterior.

Sequência por assinatura começa em 1 sobre base 0. Migração importa o último cursor confiável se houver origem externa. Duplicata idêntica é inócua. Com lacuna, reter o evento e consultar desde o último aplicado. Conflito de identidade, valor ou ordem fica isolado com alerta até reconciliação comprovada. Registrar evento, versão, mudança e efeitos pendentes na mesma transação. Uma tentativa repetida nunca envia uma segunda cobrança.

## 5. Persistência, jobs e proteção

- Criar `subscriptions` 1:1, `subscription_invoices`, `subscription_events`, `subscription_commands`, `subscription_effects`, registros de intervalos e roteamento, pacotes/partes e manifesto de eliminação. Identificadores UUID v7, chaves compostas com empresa, índices únicos nas tentativas, sequência e deduplicação. Histórico imutável para o papel comum. Guardar referências opacas, nunca cartão, tokens de download, corpos de provedor ou texto livre em logs.
- Usar `tenant_id`, RLS forçada, política de empresa, GRANT mínimo, revogação de mutação do histórico, fixtures e meta-teste RNF02. O cadastro via `app_auth` insere a assinatura na mesma transação. O contexto recebe só a projeção necessária sem abrir a leitura comercial para `app_auth` ou `app_ingest`. Toda operação de tenant do app usa `withTenant`.
- Inventariar planos, datas ausentes e inconsistências antes do preenchimento. Preservar restrições existentes. Não inventar datas para legados sem fim de teste, reabrir cancelamentos ou presumir pagamento. Separar inconsistências para correção antes da conversão, inclusive seeds. Manter a verificação da transição efetiva independente do cron.
- Agendar reconciliação diária no fuso de São Paulo, recuperando vencidos e efeitos em atraso. Função limitada fornece IDs e prazos ao despachante. Consumir efeito sob escopo da empresa com chave por geração, ação, marco e destinatário. A fila usa o papel administrativo, a gravação de negócio usa `app`. A tabela transacional de efeitos evita depender de GRANT em `pgboss`. Repetir com atraso e limite, DLQ e alerta para falhas persistentes. Nada de conteúdo de cliente no job.
- Conferência nos tipos instalados: `pg-boss` 12.38.0, `dist/index.d.ts` 113–116 e `dist/types.d.ts` 872–884, 1012–1091 admitem `schedule` com `tz`, `key` e `missed: "once"` e lotes com `perJobResults`. Isso só recupera a última ocorrência, daí a varredura de todo o atraso. Não combinar `transactional: true` com `perJobResults`. Drizzle 0.45.4, `pg-core/query-builders/select.d.ts` 586 permite `.for("update")`. Provar permissões e concorrência reais em Testcontainers.

## 6. Cancelamento, portabilidade e eliminação

O pedido grava solicitante, instante, geração UUID, motivo RF37.R5 e texto opcional. O dia civil da solicitação é D0. Leitura normal do dono até o final de D90. Cobrir D30, D90 e D91. Toda ação tardia valida geração e situação sob a mesma trava usada para reverter.

1. Exportação integral sob demanda para dono a qualquer momento antes do encerramento dentro da janela aplicável. Em D84 iniciar também a entrega automática a cada dono ativo, por geração e destinatário. Incluir todas as unidades, inclusive inativas, lançamentos ativos, lixeira e versões. Congelar a seleção no pedido e ordenar por competência, criação e ID. Usar o gerador CSV ZIP da F5. Formar janelas contíguas de até 24 meses e até 100 mil lançamentos por parte com cursor estável, inclusive se um só dia exceder o teto. Cada versão acompanha o lançamento. Sem dados, gerar os dois cabeçalhos. Não truncar nem enfraquecer os limites da exportação filtrada.
2. Validar autorização de novo na geração, aviso, criação do link e download. Um link dura no máximo uma hora, limitado também à validade do arquivo. Aviso privado sem anexo público, com prova de aceitação pelo adaptador e pacote disponível. Não exigir clique. Se aviso atrasar, regenerar para garantir sete dias de disponibilidade depois da entrega, eliminando cada arquivo ao vencer RF29.R5. Registrar o prazo por destinatário. Conferir alterações de titulares antes do encerramento.
3. Em D91 ou depois, se faltar dono elegível, aviso, parte ou janela de entrega, suspender eliminação, alertar a equipe e repetir. Sem acesso geral extra. A reversão segue disponível até `closed`. Fechar somente após o marco mais tardio entre o início de D91 e o fim da última janela garantida de sete dias. Problema persistente exige acompanhamento e justificativa, sem autorização para retenção indefinida.
4. Impedir novas operações e drenar uploads e jobs em curso, incluindo geração e download. Revalidar geração, ausência de reversão e condições em transação administrativa específica e limitada. Uma reversão vencedora invalida a geração. Se o fechamento vencer, remover dados SQL ou anonimizar irreversivelmente e marcar `closed` no mesmo commit. Tornar links e acesso da conta inválidos. A aplicação comum jamais recebe DELETE de histórico.
5. Inventariar por FK mensagens recebidas e enviadas, eventos relacionados mesmo com tenant ainda nulo se a associação for comprovada, anexos, consultas, opt-ins, pendências, lançamentos, versões, itens, documentos, importações, configurações, cadastros, vínculos, suporte, uso de IA, efeitos, auditorias e exportações. Sanear metadados identificáveis, inclusive de cobrança e do tenant residual. Preservar identidades e acessos pertencentes a outras empresas. Separar obrigações de cobrança por fundamento, campos e prazo documentados. Guardar prova mínima sem conteúdo com geração, categorias, quantidades e instantes.
6. No commit, persistir manifesto técnico sem texto pessoal. Remover imediatamente mídias, arquivos auxiliares `.type`, importações, temporários, exportações e órfãos por prefixos estritos da empresa. Hoje `MediaStore` não oferece exclusão. Acrescentar enumeração e remoção delimitadas, inclusive para armazenamento em memória e local. Falhas deixam o material isolado, com alerta e repetição idempotente. Só confirmar conclusão após nova enumeração vazia e conferência SQL. Restauração exige reaplicar o registro de eliminações antes de reabrir os dados.

Os 90 dias são regra do produto. A [LGPD, arts. 15, 16, 39, 46 e 47](https://www.planalto.gov.br/ccivil_03/_ato2015-2018/2018/lei/l13709.htm) e a [orientação da ANPD](https://www.gov.br/anpd/pt-br/acesso-a-informacao/perguntas-frequentes) fundamentam a minimização, a proteção e a avaliação das exceções. Validar juridicamente os prazos, a contingência de entrega e as obrigações efetivas antes de produção. O desenho técnico não certifica conformidade.

## 7. Contrato de repasse ao Antigravity

Codex é o único escritor de `packages/core/src/contracts/subscription.ts` e de sua exposição em `contracts/index.ts`. Schemas Zod estritos, datas civis `YYYY-MM-DD`, instantes ISO, dinheiro inteiro em centavos, IDs opacos. A web valida sucesso e erros de domínio, não redefine DTOs. Os nomes a seguir fixam a interface de trabalho da F9. APIs futuras do provedor ficam atrás do adaptador.

### Sessão completa

Usar `requirePanelContext`, `requireTenantRoute`, `requirePermission("subscription:manage")`, conferência de origem nas escritas e política específica da ação. Não exigir `requireWritable` para regularizar uma conta bloqueada. Vínculo e empresa são derivados da sessão, nunca do corpo. Informações de preço e cancelamento só ao dono.

| Operação | Entrada e saída |
|---|---|
| `GET /api/subscription` | `SubscriptionView` com `version, catalogVersion, accountStatus, restrictionReason, plan, billingCycle, contractedUnits, trialEndsAt, paymentStatus, nextBillingOn, paymentMethodLabel, usage, limits, catalog, scheduledChange, cancellation, dataAvailableUntil, deliveryUntil, actions`. Campos inaplicáveis nulos. Meio de pagamento só por tipo, sem dados de cartão. |
| `GET /api/subscription/invoices` | Cursor opcional. `{items,nextCursor}` em ordem decrescente de data e ID. Item `{id,issuedOn,dueOn,amountCents,paymentStatus,plan,billingCycle}`. Sem URL permanente. Histórico vazio é válido. Comprovante externo depende de provedor futuro. |
| `POST /api/subscription/quote` | `{plan,billingCycle,contractedUnits,expectedVersion}` retorna `{quoteId,expiresAt,version,catalogVersion,totalCents,discountCents,effectiveOn,direction,excessUnits,excessUsers}`. Recotação no servidor, sem cobrança. ID vinculado a dono, empresa e seleção, validade técnica proposta de 15 minutos ou até mudança da versão. |
| `PATCH /api/subscription` | União por `action` com `expectedVersion` e `clientRequestId` UUID v4. `changePlan` usa `quoteId`, `cancel` usa `reason,reasonText?`, `reverse` usa `cancellationId` e `regularize` usa `invoiceId`. Resposta `{commandId,status,subscription,nextAction}`. `status` aplicado ou pendente, `nextAction` nula ou instrução opaca do adaptador sem cartão. |
| `POST /api/subscription/exports` | `{clientRequestId}` cria pacote integral, devolve `{id,status}`. Sem filtro comercial ou unidade do navegador. |
| `GET /api/subscription/exports/:id` | `{id,status,parts,errorCode}`. Estados `queued, generating, ready, failed`. Partes ordenadas com `id,position,rowCount,available,expiresAt`. |
| `POST /api/subscription/exports/:id/parts/:partId/link` | Só o dono solicitante recebe `{url,expiresAt}`. Navegação autenticada no caminho de download da parte, sem `X-Context` no link. Conferir sessão, autor, escopo, validade e conta no servidor. |

`usage` e `limits` cobrem unidades, usuários e consultas mensais. O catálogo fornece somente opções elegíveis, ciclos, limites e preços por unidade. `paymentStatus` distingue `up_to_date, pending, overdue`. `cancellation` inclui ID, solicitante, instante, motivo e eventual texto. Os seis motivos seguem RF37.R5, com identificadores em inglês. `actions` lista capacidades efetivas para cotar, trocar, cancelar, reverter, regularizar, consultar faturas e exportar. O card depende da ação global `subscription:manage`, os botões dependem das capacidades específicas. Um destino pode ser cotado e ainda assim exceder limites.

Reautorizar primeiro. Relê tentativa por empresa, autor e chave antes de comparar a versão. Mesma chave retorna o primeiro comando, inclusive se o corpo mudar, com dados atuais autorizados, sem repetir efeito. Nova seleção gera nova chave. Tratar colisão 23505 pelo índice exato fora da transação. Revalidar cotação e capacidade no commit. Em processamento, 202. Replay autorizado, 200. Rede, 5xx e `already_submitted` preservam tentativa. Distinguir falha definitiva de exportação já registrada.

Erros por código fixo. 401 segue o cliente global, 403 bloqueia, 404 esconde recurso alheio, 409 distingue `context_changed`, `subscription_stale`, `quote_expired` e `already_submitted`, 410 indica link vencido, 429 limita pedidos, 503 indisponibilidade, status 0 rede. Para CA04, validar `{code:"plan_limits_exceeded",excessUnits,excessUsers}` em 422 somente depois de autorizar o dono. Registrar a exceção de contagens à regra geral de erro mínimo. Mesmo padrão de validação de erro estruturado já existe em `entries-routes.ts`. Nenhum nome de colaborador ou unidade nesse erro.

### Dono sem unidade

`GET /api/restricted/owned` lista `{items:[{membershipId,tenantName,accountStatus}]}` de empresas não encerradas, sem unidade ativa, com vínculo ativo de dono da própria sessão. Aceitar `owner_no_unit` e sessão completa com outra empresa elegível. Negar `no_membership`, equipe sem vínculo e acessos cruzados. Sob `/api/restricted/owned/:membershipId` repetir `/subscription`, `/subscription/quote`, `/subscription/invoices` e as operações de pacote em `/exports`. A autoridade vem do vínculo relido, com 404 uniforme para alvo inelegível. Conferir o mesmo no worker, no link e na entrega. Não criar `fr_ctx` artificial nem ampliar a sessão restrita.

## 8. Interface e limites do reaproveitamento

- `/configuracoes/assinatura` no grupo `(app)` com `PageGuard` e card em `features/settings/settings-pages.tsx`. Registrar em `e2e/routes.ts`. Sem novo item de menu principal. Link no `AccountBanner` só para dono, informação genérica para demais papéis. Datas e valores detalhados ficam na tela, sem ampliar `/api/me`. Depois de transição atualizar casca, limpar consultas afetadas e revalidar o contexto.
- `/acesso-restrito` conserva suporte, criação de empresa e `RestrictedUnits`. Mostrar o bloco comercial apenas para `owner_no_unit`. Em `/empresas` compor o mesmo bloco para vínculos elegíveis fora do contexto atual. Garantir caminho até a lista mesmo com só uma empresa visível no seletor, hoje condicionado a `me.companies.length > 1`. Não depender do papel da empresa ativa para autorizar outra.
- Sessão completa usa `tenantKey` e `X-Context`. Operações restritas seguem o padrão `browserApi(() => null)` com estado local por vínculo, sem cache compartilhado. Descartar respostas em trânsito por geração ao trocar de vínculo ou desmontar. Limpar dados anteriores antes de renderizar. Usar `Suspense`, fronteira por bloco, `useIsClient` onde necessário e textos fixos de erro.
- Usar `Card`, `Badge`, `Textarea`, seletor nativo e `AlertDialog`. `StatusBadge` só aceita cadastro ativo/inativo, `NativeSelect` pertence a lançamentos e `Facts/Fact/QueryBlock` à área interna. Aplicar o padrão visual local sem importar entre features ou extrair genéricos agora. Formatar com `formatCents`, `formatBusinessDate` e `formatInstant`. Nenhuma conta, ordenação ou desconto calculados na tela.
- Planos em uma coluna no celular. Confirmar redução, cancelamento com motivo e reversão. Histórico em tabela e cartões, estado vazio, indisponibilidade, erro e nova tentativa. Alvo de toque de 44 px, foco acessível e 360 px sem rolagem horizontal. Desabilitar envio com trava síncrona. Em `read_only` ocultar criação, mapeamento, decisões, confirmação e desfazer das importações, preservando leitura e folha restrita.
- Entregar exemplos sintéticos validados e matriz de erros antes do repasse. Antigravity assume apenas D1–D4. Revisão cruzada da integração em E1. Conferências de viabilidade em leitura trataram concorrência, idempotência, autorização sem unidade, entrega tardia e paginação. As provas executáveis são tarefas futuras.
