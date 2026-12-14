# CLAUDE.md

Guia para o Claude Code trabalhar neste repositório. Leia antes de qualquer tarefa.
As regras de negócio estão em `docs/requisitos.md` (veja "Onde está cada coisa" abaixo). Visão de produto e negócio em `docs/produto.md`, arquitetura em `docs/arquitetura.md`, escopo por fase em `docs/escopo-por-fase.md`.
Planos de desenvolvimento por módulo: `docs/planos/canal-whatsapp.md` (etapas E1 a E14) e `docs/planos/painel.md` (etapas F0 a F13). Cada plano tem uma tabela de progresso no topo: "próxima etapa" é a primeira com status "A fazer". Atualize a tabela ao concluir uma etapa e siga o "Fechamento de etapa" do plano, que inclui propor (sem criar) regras, skills, hooks e `CLAUDE.md` de módulo para o que repetiu na etapa.

## O produto em uma frase

Controle financeiro **gerencial** para restaurantes pequenos e médios, alimentado por **WhatsApp** (texto, áudio e foto de nota). A IA interpreta a mensagem, registra receitas e despesas e devolve uma confirmação clara. Um painel web mostra gráficos, permite editar lançamentos e exportar para Excel.

Não é sistema fiscal: não emite nota e não apura imposto. A pedido do dono, mostra uma **estimativa** de imposto por regime tributário (RF39, DD-05), sempre com aviso. Somos aliados do contador, que também tem login (leitura e exportação, DD-03).

## Onde está cada coisa

Hierarquia da documentação, da mais forte para a mais fraca:

| Documento | Papel |
|---|---|
| `docs/requisitos.md` | **O quê** e as regras de negócio (39 RFs, 14 RNFs, matriz de permissões, pendências). Versão 1.27 (08/12/2026). Fonte da verdade. |
| `docs/decisoes.md` | **Por quê**: registro de decisões (D1 a D7, D-F1 a D-F9, DE-xx das etapas, DN-xx de 29/10/2026, DD-xx da reunião de descoberta de 05/11/2026). Resumo em `docs/DESCOBERTA.md`. |
| `docs/arquitetura.md` | **Como**: stack, fluxo, modelo de dados e divergências do modelo atual em relação aos requisitos. |
| `docs/produto.md` | Visão de produto e de negócio: problema, público, custos, validação, riscos. |
| `docs/escopo-por-fase.md` | Escopo por fase, por RF (MVP, v1.1, Fase 2). |
| `docs/planos/canal-whatsapp.md`, `docs/planos/painel.md` | Ordem de execução. Listam os RFs que cada etapa entrega e **não** copiam regra de negócio. |
| `docs/planos/andamento.md` | Situação do projeto e pendências técnicas abertas. Tarefas de cada sócio em `docs/planos/matheus.md` e `docs/planos/luis.md` (locais, fora do git). |
| `docs/planos/pendencias.md` | **Índice** das pendências abertas por etapa (só links; o texto mora em `andamento.md`, `requisitos.md` §5 e nos outros). Pendência nova entra na fonte e ganha uma linha aqui; ao fechar, tire a linha. |

Índice completo em `docs/README.md`: na raiz de `docs/` só o que é referência permanente; o trabalho em andamento fica em `docs/planos/`.

**Antes de implementar qualquer funcionalidade, localize o RF e as regras (`RFnn.Rn`) em `docs/requisitos.md` buscando pelo título `### RFnn` com Grep. Não leia o arquivo inteiro: ele é grande. Em conflito entre um plano e `requisitos.md`, vale `requisitos.md`; aponte o conflito em vez de escolher sozinho.**

Regra de manutenção:

- Decisão nova ou mudança de regra entra primeiro em `docs/decisoes.md` e `docs/requisitos.md` (subindo a versão no topo), e depois nos planos, que só referenciam.
- O `.docx` v1.0 (`docs/Documento_de_Requisitos_v1.0.docx`) é um retrato e não deve ser editado. Uma versão nova é gerada a partir do `.md` (pandoc) quando os sócios pedirem.
- Pendência `[PROVISÓRIO – Pxx]` em `requisitos.md`: vale a proposta escrita ao lado. Isole o valor em configuração ou constante única, com o ID no comentário, e não trate como bloqueio (a decisão final é do Matheus).

## Stack

| Camada | Escolha |
|---|---|
| Linguagem | TypeScript em tudo (strict) |
| Monorepo | pnpm workspaces + Turborepo |
| API / webhook / workers | Node 24 LTS + Fastify + Zod |
| Fila de jobs | pg-boss (usa o próprio Postgres, sem Redis) |
| Banco | PostgreSQL 16+, com Row Level Security por tenant |
| ORM | Drizzle ORM + drizzle-kit (migrations em SQL versionadas) |
| Web | Next.js (App Router), Tailwind, shadcn/ui, Recharts; responsivo/PWA |
| Auth | Better Auth, acesso por senha ou por código (OTP) no e-mail, mais autocadastro do dono (RF01 a RF03); código por WhatsApp e segundo fator na v1.1 |
| Arquivos | Armazenamento compatível com S3 (áudios, fotos, exportações) |
| IA | Claude (Haiku para extração, Sonnet para casos difíceis e relatórios) via saída estruturada (`output_config.format`) na extração, tool use só para consultas e relatórios; transcrição com gpt-transcribe (o gpt-4o-transcribe será desligado em 26/02/2027) |
| Testes | Vitest (unitário/integração), Testcontainers para Postgres, Playwright (e2e web, depois) |
| Lint/format | Biome |
| Observabilidade | pino (logs estruturados) + Sentry |

App nativo (Expo/React Native) **não** está no MVP: o lançamento diário é pelo WhatsApp e o painel é PWA.

## Estrutura

```
apps/
  api/        Fastify: webhook do WhatsApp, API do painel, workers (pg-boss)
  web/        Next.js: painel (lançamentos, gráficos, configurações)
packages/
  db/         schema Drizzle, migrations, seeds, helpers de RLS
  core/       domínio puro: dinheiro, categorias, regras de lançamento, permissões
  ai/         prompts, schemas de extração, clientes de LLM e transcrição, evals
  whatsapp/   cliente da Cloud API da Meta, parsing de webhooks, templates
  config/     tsconfig, biome e env compartilhados
docs/
```

`packages/core` não importa nada de infra (sem banco, sem HTTP). Regras de negócio moram lá e são testadas sem mocks.

## Regras inegociáveis

Cada regra aponta para o requisito que a detalha em `docs/requisitos.md`.

1. **Dinheiro é inteiro em centavos** (`bigint` no banco, `number` seguro ou `bigint` no TS). Nunca `float`. Formatação só na borda (`formatBRL`). (RNF13)
2. **Toda tabela de dados de cliente tem `tenant_id`** e política de RLS. Toda query do app roda com `SET LOCAL app.tenant_id` dentro de transação. Teste de isolamento obrigatório para tabelas novas. (RNF02)
3. **A IA nunca faz contas nem inventa números.** Ela extrai dados para um schema Zod; o sistema valida, calcula e grava. Relatórios em linguagem natural: a IA escolhe consultas/ferramentas pré-definidas e parametrizadas; o banco calcula. (RNF13.R3, RF20, RF30)
4. **Nada é apagado de verdade.** Lançamentos usam soft delete (`deleted_at`) e toda alteração gera registro em `entry_versions` (quem, quando, antes/depois, canal). (RNF04, RF24, RF25)
5. **Todo lançamento guarda a origem**: os do WhatsApp, `inbound_message_id` com o texto, a transcrição ou a mídia original; os criados no painel (RF26), sem mensagem, a versão 1 de `entry_versions` com canal `web`, autor e data. (RF12.R12, RF25, DD-37)
6. **Webhook responde 200 em menos de 1 s.** Valida assinatura, grava a mensagem bruta, enfileira job, responde. Processamento é sempre assíncrono e idempotente (chave: `wa_message_id`). (RF11, RNF05)
7. **Salvar direto, confirmar sempre.** Cada lançamento gera resposta curta no WhatsApp com o que foi registrado e como corrigir. Na dúvida sobre informação essencial, a IA pergunta antes. (RF12.R17, RF15, RF16)
8. **Custos de IA são medidos** por tenant em `ai_usage` (tokens, minutos de áudio, custo estimado). (RNF08)
9. **Segredos só em variáveis de ambiente**, validadas com Zod na inicialização (`packages/config/env`). Nunca logar conteúdo de mensagens, CPFs ou valores de salário em logs. (RNF01.R6, RNF11)

## Convenções

- Código, nomes de tabelas e identificadores em **inglês**; textos para o usuário em **português do Brasil**.
- Glossário: lançamento = `entry`; despesa = `expense`; receita = `revenue`; unidade/restaurante = `unit`; conta/empresa cliente = `tenant`; fornecedor = `supplier`; forma de pagamento = `payment_method`; canal de venda = `sales_channel`; categoria = `category`.
- Papéis (RF06): DONO = `owner`, GERENTE = `manager`, LANCADOR = `staff`, CONTADOR = `accountant` (MVP desde 05/11/2026, RF36 e DD-03; no código desde a E11; vê folha após o aviso ao dono, DD-04). Permissões adicionais: VER_FOLHA, EXPORTAR_DADOS, RECEBER_RESUMO_SEMANAL, CONSULTAR_RELATORIOS_WHATSAPP. O mapeamento completo dos enums do documento para o código está nas notas de `docs/requisitos.md`.
- Datas de negócio em `date` (sem hora), fuso padrão `America/Sao_Paulo`. Timestamps em `timestamptz`.
- IDs: UUID v7.
- Validação de entrada com Zod em toda fronteira (HTTP, webhook, saída do LLM, jobs).
- Erros de domínio tipados (`Result`/erros nomeados), não strings soltas.
- Commits no padrão Conventional Commits.

## Como trabalhar aqui

- **Fluxo de cada etapa (DD-18):** use o Superpowers. `superpowers:brainstorming` (ou `mattpocock-skills:grilling`, para ser questionado a fundo) fecha o desenho, `superpowers:writing-plans` gera o plano, `superpowers:test-driven-development` guia a implementação e `superpowers:verification-before-completion` vale antes de dar por pronto. O desenho aprovado fica em `docs/superpowers/specs/` e o plano em `docs/superpowers/plans/`. Esses documentos **citam** os RF/CA de `docs/requisitos.md` e **não copiam** regra; regra nova entra antes em `decisoes.md` e `requisitos.md`. O OpenSpec foi abandonado (DD-18); não use `/opsx:*`.
- Painel (`apps/web`): leia `apps/web/CLAUDE.md` antes de mexer (cache, dinheiro, testes, E2E).
- Antes de mudar schema: editar `packages/db/schema`, gerar migration com drizzle-kit, revisar o SQL gerado, incluir política RLS.
- Migration nova: os testes de integração (Testcontainers) aplicam sozinhos, mas `pnpm db:migrate` no banco de desenvolvimento precisa das variáveis do `.env`, que o Claude não lê. Deixe o comando como pendência para o Luís rodar.
- Mudou prompt ou schema de extração em `packages/ai`: rodar os evals (`pnpm --filter @app/ai eval`) e não deixar a taxa de acerto cair.
- Toda regra nova em `packages/core` vem com teste.
- Testar o canal e a IA sem WhatsApp: `pnpm dev:chat` (chat de terminal, só para desenvolvimento, criado na E5; ver seção 3.6 de `docs/planos/canal-whatsapp.md`; usuários de exemplo em `pnpm db:seed:dev`). O WhatsApp real só é ligado no fim, na E10 (`CHANNEL_MODE=whatsapp`).
- Prefira mudanças pequenas e verificáveis. Verifique pelo menor conjunto que prova a mudança (skill `testes-direcionados`: ciclo só no arquivo mexido, conclusão uma vez com os testes do assunto, typecheck do pacote e biome dos arquivos tocados). `pnpm typecheck && pnpm lint && pnpm test` inteiros só nos gatilhos da skill (schema, config, dependência, contrato compartilhado), no fechamento de etapa e antes de PR.

## Comandos

```
pnpm install
pnpm dev            # sobe api e web
pnpm db:generate    # gera migration a partir do schema
pnpm db:migrate     # aplica migrations
pnpm db:seed        # categorias padrão e dados de exemplo
pnpm test
pnpm typecheck
pnpm lint
pnpm --filter @app/ai eval
pnpm dev:worker     # worker da fila (pg-boss); rode em outro terminal junto de pnpm dev
pnpm db:seed:dev    # restaurantes e usuários de exemplo para o chat (recusa NODE_ENV=production)
pnpm dev:chat       # chat de terminal que simula o WhatsApp, só para teste (precisa de dev e dev:worker)
```

## Estado atual

Fase 0 (fundação) pronta, CI no GitHub verde em 09/11/2026. Canal WhatsApp: **E1 a E9, E11 e E12 (E12a e E12b) feitas** (núcleo, banco com RLS, webhook, fila, identificação, extração por IA, lançamento com confirmação, correção e desfazer, evals, áudio e foto); a E3 tem a ressalva do teste com mensagem real (P1 da Meta) e a E9 a de áudio e foto nunca testados com mídia real. O fluxo por etapa é o Superpowers (DD-18); a pasta `openspec/changes/e11-modelo-de-dados/` ficou só como registro da E11, que está feita (modelo de dados dos requisitos, 09/11/2026: dados, domínio, `trocar unidade`, `trocar empresa` e a empresa citada no texto, DE-25; contador só por e-mail, vínculo de contador ignorado pelo canal e pendências do review, DE-26; evals rodados e baseline atualizado; falta só o roteiro manual do `pnpm dev:chat`). A **E12a** (02/12/2026, DD-45, requisitos 1.23) trouxe as consultas pelo WhatsApp: atalhos "resumo de hoje/da semana/do mês" sem IA, pergunta livre (RESUMO e MEUS_LANCAMENTOS) por um interpretador de consultas, cota de 300 por mês e migration 0026 `whatsapp_queries`; a **E12b** (02/12/2026, DD-46, requisitos 1.24) trouxe as outras seis consultas (por categoria, fornecedor, forma de pagamento, canal, evolução e preço de insumo) e a migration 0027 `whatsapp_query_kinds`; migrations até a 0027 aplicadas no banco dev em 02/12/2026; faltam os evals novos e o roteiro à mão (Luís). A **E14a** (04/12/2026, DD-48, requisitos 1.25) trouxe o XML de NF-e pelo WhatsApp: tipo `document` no canal, `/documento` no `pnpm dev:chat`, leitura exata no core (`readNfe`, `checkNfeRecipient`, `planNfeEntries`), `ItemCategorizer` (IA só escolhe categoria), fornecedor por CNPJ e migration 0028; faltam aplicar a 0028 no banco dev, rodar os evals de itens e o roteiro à mão (`docs/planos/e14-roteiro.md`). A **E14b** (07/12/2026) trouxe a importação de planilha XLSX/CSV e relatório de vendas (lote com prévia, mapeamento por IA, duplicidade, confirmação e desfazer em 30 dias) pela API `/api/imports*` e pelo WhatsApp, e o XML pelo painel; migration 0029; telas na F13; faltam aplicar a 0029 no banco dev, rodar os evals de mapeamento e o roteiro à mão. A **E14c** (08/12/2026, DD-50, requisitos 1.27) fechou a E14 com o extrato bancário (OFX e CSV), a conciliação (`reconcile`, VALOR_A_REVISAR), a duplicidade por FITID e a migration 0030; faltam aplicar a 0030 no banco dev e o roteiro à mão. Não há outra etapa do canal que não dependa da Meta; a E13 é da v1.1. A **E10** (envio real e operação) está bloqueada pela Meta. Situação e pendências abertas em `docs/planos/andamento.md`. O `pnpm dev:chat` aceita texto, `/reply`, `/audio`, `/foto` e `/custo`; `pnpm --filter @app/ai eval` mede a IA (gasta crédito). Painel: **F0 feita** (06/11/2026: Tailwind e shadcn neutros, casca, Vitest, Playwright e jobs `e2e` e `integration` no CI) e **F1a feita** (09/11/2026: login por código e por senha com Better Auth, papel de banco `app_auth`, migrations 0011 e 0012, tela `/login` e `proxy.ts`; envio de e-mail falso até a F8; fluxo à mão no banco dev testado em 09/11/2026) e **F1b feita** (09/11/2026: autocadastro com e-mail primeiro e comprovante, gravação atômica pelo `app_auth` só com INSERT, migration 0014 e `signup_verifications`, `/bem-vindo` com link e QR do WhatsApp, "Criar outra empresa", DD-25; fluxo à mão testado em 09/11/2026 com duas empresas); **F1c feita** (09/11/2026: recuperação de senha por link temporário, "Meu perfil" com nome, senha e sessões, DD-26 e DD-27); **F2 feita** (10/11/2026: cookie de contexto `fr_ctx` revalidado pela API, seletor de empresa e unidade, menu e rotas por permissão, faixas da situação da conta, DD-31); bloco **pós-F2 feito** (11/11/2026: entrada no painel com três resultados e sessão restrita em `/acesso-restrito`, `NO_ACTIVE_UNIT` só depois da credencial, hook global de `Origin`, telas de acesso com sessão aberta, nome do perfil normalizado, `pnpm lint` da raiz verde, DD-33, requisitos 1.12); **F3a feita** (14/11/2026: leitura de lançamentos no painel: lista com filtros na URL, ordenação pelo servidor, totais do servidor, detalhe, origem e histórico; contrato em `@app/core/contracts`, `entryReader`, rotas `/api/entries*` com `requireEntryAction`, migration 0018; DD-35, DD-36, requisitos 1.14); **F3b feita** (16/11/2026: edição com versão esperada e aviso de conflito, exclusão com motivo, exclusão em lote só de dono e gerente, lixeira de 30 dias em `/lancamentos/lixeira` com restauração; `PATCH`, `DELETE`, `restore`, `batch/*` e `GET /api/trash`, `preparePanelEdit` no core, `MoneyInput`, API falsa com escrita; revisão de segurança sem Critical nem Important); **F3c feita** (16/11/2026: lançamento manual no painel, RF26: `/lancamentos/novo` com "Salvar" e "Salvar e lançar outro", `POST /api/entries` com idempotência por tentativa (`client_request_id`, migration 0019), `possible_duplicate` e `old_date`, origem sem mensagem (versão 1, canal `web`), opções com ativo, canal padrão e fuso, unidade de medida em lista fechada; DD-37, requisitos 1.15); **F4 feita** (17/11/2026: dashboard RF27 com três rotas de agregação `/api/reports/*` (`reportReader`, contas no core em `packages/core/src/reports`, contrato `.strict()`), cartões e quatro gráficos com tabela alternativa, estado na URL, estado vazio com WhatsApp, `/` redireciona por permissão, axe no E2E; DD-41, requisitos 1.19); **F5 feita** (23/11/2026: exportação Excel/CSV, RF29: XLSX e CSV em fila pg-boss, COMPLETO só do dono, download só pela API com token de 1 h, arquivo apagado em 7 dias, aviso de pronta na casca, autorização refeita no link e no download; migrations 0021 e 0022; DD-42, requisitos 1.20; roteiro à mão em `docs/planos/f5-roteiro.md`); **F6a feita** (23/11/2026: configurações do dono: formas de pagamento, canais e unidades em `/configuracoes/*` com `/api/settings/*` (`catalog:view` e `catalog:manage`), líquido calculado pelo servidor, "Não informada"/"Não informado" somente leitura, reaplicação de taxa a um período passado em fila pg-boss (`fee_reapplications`, migration 0023, taxa conferida no job), assistente `/configuracoes/primeiros-passos`, reativar unidade no `/acesso-restrito` (F2-2); DD-43, requisitos 1.21; roteiro à mão em `docs/planos/f6-roteiro.md`); **F6b feita** (24/11/2026: colaboradores em `/configuracoes/colaboradores` com `/api/settings/members` (`user:view` e `user:manage`), cadastro com texto de convite e link `wa.me`, `display_name` por vínculo (migration 0024) nos leitores de "lançado por", celular por `normalizeBrazilianPhone`, número do produto em `PRODUCT_WHATSAPP_NUMBER`, sessões encerradas ao reduzir acesso (F2-4); roteiro em `docs/planos/f6-roteiro.md`); **F6c feita** (25/11/2026: categorias do sistema iguais ao RF07.Obs2 com o script `pnpm db:realign-categories`, subcategorias do dono em `/configuracoes/categorias` com `/api/settings/categories` (herança de tipo, grupo, sensível e quantidade; folha escondida de quem não a vê), fornecedores em `/configuracoes/fornecedores` com `/api/settings/suppliers` (`supplier:view` e `supplier:manage`, total gasto e última compra no recorte do ator, CPF mascarado pelo servidor, mesclagem síncrona com prévia), migration 0025; evals da extração ainda por rodar, F6c-1; roteiro em `docs/planos/f6-roteiro.md`); **F6 inteira feita**; **F7 feita** (26/11/2026: PWA instalável com manifest, ícones provisórios e service worker mínimo que mostra a tela "Sem conexão" e não guarda dado de empresa, faixa de sem conexão na casca, item "Instalar o app", alvos de toque de 44 px em tela de toque, varredura de todas as rotas em 360 px; DD-44, requisitos 1.22; roteiro à mão em `docs/planos/f7-roteiro.md`); a **F8** (endurecimento e lançamento) foi para o fim do desenvolvimento (DD-47, 03/12/2026): vem depois de todas as funcionalidades do MVP, da identidade visual e das revisões, e a próxima etapa ainda está a definir. A **F13a** (10/12/2026, DD-51, requisitos 1.28) trouxe o contador no painel: convite com aviso de folha, revogação e reativação em colaboradores (`/api/settings/accountants`), `/empresas` para quem é contador em duas ou mais, escritório e CRC no perfil, convidado com painel entra e vira ativo, e migration 0031; faltam aplicar a 0031 no banco dev e o roteiro à mão (`docs/planos/f13-roteiro.md`). A **F13b** (14/12/2026) trouxe as importações e o XML no painel (RF35, RF31): `/importacoes`, `/importacoes/nova` e `/importacoes/[id]` (análise com polling, mapeamento das colunas, prévia, decisão por linha, conciliação do extrato, confirmação e desfazer, visão restrita para quem não vê as linhas) e o botão "Enviar nota (XML)" em Lançamentos; só `apps/web`, sem migration; roteiro à mão em `docs/planos/f13-roteiro.md` (parte B). **F13 inteira feita.** Os requisitos v1.0 (29/10/2026) e a reunião de descoberta de 05/11/2026 (requisitos v1.1) pedem ajustes nas etapas já feitas e etapas novas (E11 a E14, F9 a F13); veja as notas nos planos e a seção de divergências em `docs/arquitetura.md`. O MVP agora inclui data de pagamento, contador multicliente, imposto estimado, importação de OFX e planilha, XML manual de NF-e, DRE na tela e resumos fixos pelo WhatsApp.
