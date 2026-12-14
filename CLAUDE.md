# CLAUDE.md

Guia para o Claude Code trabalhar neste repositório. Leia antes de qualquer tarefa.

Este arquivo guarda só o que vale em **toda** sessão. **Não registre aqui estado de etapas, datas, migrations aplicadas nem histórico**: a situação do projeto e as pendências abertas moram em `docs/planos/andamento.md` e nas tabelas de progresso dos planos (ver "Onde está cada coisa").

## O produto em uma frase

Controle financeiro **gerencial** para restaurantes pequenos e médios, alimentado por **WhatsApp** (texto, áudio e foto de nota). A IA interpreta a mensagem, registra receitas e despesas e devolve uma confirmação clara. Um painel web mostra gráficos, permite editar lançamentos e exportar para Excel.

Não é sistema fiscal: não emite nota e não apura imposto. A pedido do dono, mostra uma **estimativa** de imposto por regime tributário (RF39, DD-05), sempre com aviso. Somos aliados do contador, que também tem login (leitura e exportação, DD-03).

## Onde está cada coisa

Hierarquia da documentação, da mais forte para a mais fraca:

| Documento | Papel |
|---|---|
| `docs/requisitos.md` | **O quê** e as regras de negócio (RFs, RNFs, matriz de permissões, pendências `Pxx`). Fonte da verdade; a versão está no topo do arquivo. |
| `docs/decisoes.md` | **Por quê**: registro de decisões (D, D-F, DE, DN, DD). Resumo em `docs/DESCOBERTA.md`. |
| `docs/arquitetura.md` | **Como**: stack, fluxo, modelo de dados e divergências do modelo atual em relação aos requisitos. |
| `docs/produto.md` | Visão de produto e de negócio: problema, público, custos, validação, riscos. |
| `docs/escopo-por-fase.md` | Escopo por fase, por RF (MVP, v1.1, Fase 2). |
| `docs/planos/canal-whatsapp.md` (E1 a E14), `docs/planos/painel.md` (F0 a F13) | Ordem de execução. Listam os RFs de cada etapa e **não** copiam regra de negócio. |
| `docs/planos/andamento.md` | Situação do projeto e pendências técnicas abertas. Tarefas dos sócios em `docs/planos/matheus.md` e `docs/planos/luis.md` (locais, fora do git). |
| `docs/planos/pendencias.md` | **Índice** das pendências abertas por etapa (só links; o texto mora em `andamento.md`, `requisitos.md` §5 e nos outros). Pendência nova entra na fonte e ganha uma linha aqui; ao fechar, tire a linha. |

Índice completo em `docs/README.md`: na raiz de `docs/` só o que é referência permanente; o trabalho em andamento fica em `docs/planos/`.

**Antes de implementar qualquer funcionalidade, localize o RF e as regras (`RFnn.Rn`) em `docs/requisitos.md` buscando pelo título `### RFnn` com Grep. Não leia o arquivo inteiro: ele é grande. Em conflito entre um plano e `requisitos.md`, vale `requisitos.md`; aponte o conflito em vez de escolher sozinho.**

Cada plano tem uma tabela de progresso no topo: "próxima etapa" é a primeira com status "A fazer". Ao concluir uma etapa, atualize a tabela e siga o "Fechamento de etapa" do plano, que inclui propor (sem criar) regras, skills, hooks e `CLAUDE.md` de módulo para o que repetiu na etapa.

Regra de manutenção:

- Decisão nova ou mudança de regra entra primeiro em `docs/decisoes.md` e `docs/requisitos.md` (subindo a versão no topo), e depois nos planos, que só referenciam.
- Pendência `[PROVISÓRIO – Pxx]` em `requisitos.md`: vale a proposta escrita ao lado. Isole o valor em configuração ou constante única, com o ID no comentário, e não trate como bloqueio (a decisão final é do Matheus).

## Stack (decisões; a lista completa está em `docs/arquitetura.md`)

- TypeScript em tudo (strict), monorepo pnpm + Turborepo, lint e format com Biome.
- API, webhook e workers: Node 24 + Fastify + Zod; fila com pg-boss (usa o próprio Postgres, sem Redis).
- Banco: PostgreSQL 16+ com Row Level Security por tenant; Drizzle ORM e drizzle-kit (migrations em SQL versionadas).
- Web: Next.js (App Router), Tailwind, shadcn/ui, Recharts; responsivo e PWA. App nativo **não** está no MVP.
- Auth: Better Auth, por senha ou código (OTP) no e-mail, mais autocadastro do dono; código por WhatsApp e segundo fator ficam para a v1.1.
- IA: Claude Haiku para extração e Sonnet para casos difíceis e relatórios; saída estruturada (`output_config.format`) na extração, tool use só em consultas e relatórios; transcrição com gpt-transcribe (o gpt-4o-transcribe será desligado em 26/02/2027).
- Arquivos (áudios, fotos, exportações) em armazenamento compatível com S3. Logs com pino e erros no Sentry.
- Testes: Vitest, Testcontainers para o Postgres e Playwright no e2e web.

## Estrutura

`apps/api` (webhook, API do painel, workers), `apps/web` (painel), `packages/{db,core,ai,whatsapp,config}`. `packages/core` é domínio puro: **não importa nada de infra** (sem banco, sem HTTP). Regras de negócio moram lá e são testadas sem mocks.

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
- Papéis (RF06): DONO = `owner`, GERENTE = `manager`, LANCADOR = `staff`, CONTADOR = `accountant` (RF36, DD-03; vê folha após o aviso ao dono, DD-04). Permissões adicionais: VER_FOLHA, EXPORTAR_DADOS, RECEBER_RESUMO_SEMANAL, CONSULTAR_RELATORIOS_WHATSAPP. O mapeamento completo dos enums do documento para o código está nas notas de `docs/requisitos.md`.
- Datas de negócio em `date` (sem hora), fuso padrão `America/Sao_Paulo`. Timestamps em `timestamptz`.
- IDs: UUID v7.
- Validação de entrada com Zod em toda fronteira (HTTP, webhook, saída do LLM, jobs).
- Erros de domínio tipados (`Result`/erros nomeados), não strings soltas.
- Commits no padrão Conventional Commits.

## Como trabalhar aqui

- **Fluxo de cada etapa (DD-18):** `/gerar-plano <etapa>` faz o desenho e o plano e `/executar-plano <etapa>` executa (ambas aceitam `próxima`; ver `.claude/skills/`). Por baixo, use o Superpowers. `superpowers:brainstorming` (ou `mattpocock-skills:grilling`, para ser questionado a fundo) fecha o desenho, `superpowers:writing-plans` gera o plano, `superpowers:test-driven-development` guia a implementação e `superpowers:verification-before-completion` vale antes de dar por pronto. O desenho aprovado fica em `docs/superpowers/specs/` e o plano em `docs/superpowers/plans/`. Esses documentos **citam** os RF/CA de `docs/requisitos.md` e **não copiam** regra; regra nova entra antes em `decisoes.md` e `requisitos.md`. O OpenSpec foi abandonado (DD-18) e suas skills saíram do repositório.
- Regras por área ficam em `.claude/rules/` (carregam quando se mexe nos arquivos do caminho) e `CLAUDE.md` de módulo: leia `apps/web/CLAUDE.md` antes de mexer no painel (cache, dinheiro, testes, E2E).
- Mudança de schema: edite `packages/db/schema`, gere a migration com drizzle-kit e revise o SQL; tabela nova segue `.claude/rules/tabela-nova.md` (RLS, GRANT, testes).
- Migration nova: os testes de integração (Testcontainers) aplicam sozinhos, mas `pnpm db:migrate` no banco de desenvolvimento precisa das variáveis do `.env`, que o Claude não lê. Deixe o comando como pendência para o Luís rodar (ou use as variáveis que ele informar no chat).
- Mudou prompt ou schema de extração em `packages/ai`: rodar os evals (`pnpm --filter @app/ai eval`, gasta crédito) e não deixar a taxa de acerto cair.
- Toda regra nova em `packages/core` vem com teste.
- Testar o canal e a IA sem WhatsApp: `pnpm dev:chat` (chat de terminal, só para desenvolvimento; ver seção 3.6 de `docs/planos/canal-whatsapp.md`; usuários de exemplo em `pnpm db:seed:dev`). O WhatsApp real só é ligado no fim, na E10 (`CHANNEL_MODE=whatsapp`).
- Prefira mudanças pequenas e verificáveis. Verifique pelo menor conjunto que prova a mudança (skill `testes-direcionados`: ciclo só no arquivo mexido, conclusão uma vez com os testes do assunto, typecheck do pacote e biome dos arquivos tocados). `pnpm typecheck && pnpm lint && pnpm test` inteiros só nos gatilhos da skill (schema, config, dependência, contrato compartilhado), no fechamento de etapa e antes de PR.

## Comandos

```
pnpm install
pnpm dev            # sobe api e web
pnpm dev:worker     # worker da fila (pg-boss); rode em outro terminal junto de pnpm dev
pnpm dev:chat       # chat de terminal que simula o WhatsApp (precisa de dev e dev:worker)
pnpm db:generate    # gera migration a partir do schema
pnpm db:migrate     # aplica migrations
pnpm db:seed        # categorias padrão e dados de exemplo
pnpm db:seed:dev    # restaurantes e usuários de exemplo para o chat (recusa NODE_ENV=production)
pnpm test
pnpm test:int      # integração (Testcontainers; precisa do Docker)
pnpm typecheck
pnpm lint
pnpm --filter @app/ai eval   # mede a IA (gasta crédito)
```
