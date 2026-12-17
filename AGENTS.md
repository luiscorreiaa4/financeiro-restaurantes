# AGENTS.md

Guia para as IAs que trabalham neste repositório (Claude Code, Codex e Antigravity). Leia antes de qualquer tarefa. O Claude Code lê este arquivo pelo `CLAUDE.md`, que o importa.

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
| `docs/agentes-ia.md` | Como cada IA (Claude Code, Codex, Antigravity) acha regras, skills, agentes e hooks, e a tabela de espelhos entre elas. |

Índice completo em `docs/README.md`: na raiz de `docs/` só o que é referência permanente; o trabalho em andamento fica em `docs/planos/`.

**Antes de implementar qualquer funcionalidade, localize o RF e as regras (`RFnn.Rn`) em `docs/requisitos.md` buscando pelo título `### RFnn`. Não leia o arquivo inteiro: ele é grande. Em conflito entre um plano e `requisitos.md`, vale `requisitos.md`; aponte o conflito em vez de escolher sozinho.**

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
- IA do produto: Claude Haiku para extração e Sonnet para casos difíceis e relatórios; saída estruturada (`output_config.format`) na extração, tool use só em consultas e relatórios; transcrição com gpt-transcribe (o gpt-4o-transcribe será desligado em 26/02/2027).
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

- **Fluxo de etapa ou pendência (DD-18).** Use `$` no Codex e `/` no Claude Code e Antigravity. `gerar-plano F11` planeja e aguarda aprovação antes de gravar os documentos. Em chat novo, `executar-plano F11` apresenta a classificação. Responda “Aprovo a tabela, executar” para iniciar. Para cada CRÍTICA e a revisão conjunta, use `revisao-independente F11` em contexto novo. O ID localiza o pedido pendente. Na dúvida, pergunte qual tarefa ou rodada. Troque F11 pelo ID real. Confira `docs/agentes-ia.md`.
- **Modelos por cliente.** Revisão com Opus apenas no Claude Code, Astra no Codex e Gemini Carbon no Antigravity. Valem os padrões do cliente atual, sem autorização extra. **Nunca use Opus no Antigravity**, nem em subagentes, fallback ou revisão. Sem o revisor disponível, entregue o pedido para outro chat do mesmo cliente e aguarde o parecer.
- **Superpowers.** Use `brainstorming` ou `grilling`, `writing-plans`, `test-driven-development` e `verification-before-completion`. Respeite os modos e aprovações do projeto. Os desenhos em `docs/superpowers/specs/` e planos em `docs/superpowers/plans/` citam RF/CA e decisões. Regra nova entra primeiro em decisões e requisitos na execução autorizada. O OpenSpec foi abandonado (DD-18).
- **Regras por área** carregam sozinhas no Claude Code (`.claude/rules/`, pelo caminho do arquivo) e no Antigravity (`.agents/rules/`, por glob). O Codex não carrega regra por caminho: **antes de editar, confira a tabela "Regras por área" abaixo e leia as regras do caminho que vai tocar.**
- **Regras de módulo:** leia `apps/web/CLAUDE.md` antes de mexer no painel (cache, dinheiro, testes, E2E) e `apps/api/src/dev/CLAUDE.md` antes de mexer no chat de desenvolvimento. Valem para qualquer IA, apesar do nome. O `apps/web/AGENTS.md` é gerado pelo `next dev` e fica fora do git.
- Mudança de schema: edite `packages/db/schema`, gere a migration com drizzle-kit e revise o SQL; tabela nova segue a regra `tabela-nova.md` (RLS, GRANT, testes).
- Migration nova: os testes de integração (Testcontainers) aplicam sozinhos, mas `pnpm db:migrate` no banco de desenvolvimento precisa das variáveis do `.env`, que nenhuma IA lê. Deixe o comando como pendência para o Luís rodar (ou use as variáveis que ele informar no chat).
- **O `.env` é do Luís.** Nunca leia, mostre, copie ou edite `.env` nem variantes privadas `.env.*`. Não liste as variáveis nem use esses arquivos em comandos ou worktrees. Tarefa que precisa de segredo vira pendência com o comando exato para ele rodar. O `.env.example` pode ser lido.
- Mudou prompt ou schema de extração em `packages/ai`: rodar os evals (`pnpm --filter @app/ai eval`, gasta crédito; peça ao Luís antes) e não deixar a taxa de acerto cair.
- Toda regra nova em `packages/core` vem com teste.
- Testar o canal e a IA sem WhatsApp: `pnpm dev:chat` (chat de terminal, só para desenvolvimento; ver seção 3.6 de `docs/planos/canal-whatsapp.md`; usuários de exemplo em `pnpm db:seed:dev`). O WhatsApp real só é ligado no fim, na E10 (`CHANNEL_MODE=whatsapp`).
- Prefira mudanças pequenas e verificáveis. Verifique pelo menor conjunto que prova a mudança (skill `testes-direcionados`: ciclo só no arquivo mexido, conclusão uma vez com os testes do assunto, typecheck do pacote e biome dos arquivos tocados). `pnpm typecheck && pnpm lint && pnpm test` inteiros só nos gatilhos da skill (schema, config, dependência, contrato compartilhado), no fechamento de etapa e antes de PR.
- Commit e push só quando o Luís pedir; nunca force push, nunca push direto em `main`, nunca `git reset --hard` nem `git clean`.

## Regras por área

No Claude Code e no Antigravity estas regras carregam sozinhas. **No Codex, leia a regra da linha antes de editar um arquivo do caminho.** As cópias para Codex e Antigravity ficam em `.agents/rules/`; as do Claude Code, em `.claude/rules/` (mesmo conteúdo).

| Ao editar | Leia antes |
|---|---|
| qualquer arquivo | `biome-escopo.md` |
| `**/*.test.ts`, `**/test/**` | `testes.md`, `dicionario-testes.md` |
| `**/*.int.test.ts`, `**/test/**`, `**/package.json` | `testes-integracao-ambiente.md` |
| `apps/web/**` | `apps/web/CLAUDE.md` |
| `apps/web/e2e/**` | `e2e-painel.md` |
| `apps/web/features/**` | `sensivel-falha-fechado.md` |
| `apps/api/src/http/**` | `rota-de-tenant.md`, `escrita-idempotente.md`, `sensivel-falha-fechado.md` |
| `apps/api/src/http/reports/**`, `packages/core/src/reports/**`, `packages/core/src/contracts/reports.ts`, `packages/core/src/permissions/report-scope.ts`, `packages/db/src/report-reader.ts` | `rota-de-relatorio.md` |
| `apps/api/test/**` | `rota-de-tenant.md`, `pergunta-pendente.md` |
| `apps/api/src/modules/**` | `pergunta-pendente.md` |
| `apps/api/src/infra/**`, `apps/api/src/jobs/**`, `apps/api/src/modules/inbound/**`, `apps/api/src/worker.ts` | `pg-boss.md` |
| `apps/api/src/dev/**` | `apps/api/src/dev/CLAUDE.md` |
| `packages/core/src/**` | `sensivel-falha-fechado.md` |
| `packages/db/src/**` | `escrita-idempotente.md`, `sensivel-falha-fechado.md` |
| `packages/db/schema/**` | `escrita-idempotente.md`, `tabela-nova.md` |
| `packages/db/migrations/**`, `packages/db/test/fixtures.ts` | `tabela-nova.md` |
| `AGENTS.md`, `CLAUDE.md`, `.claude/**`, `.agents/**`, `.codex/**`, `scripts/agentes/**` | `espelho-agentes.md` |

O mapa de testes (assunto → arquivo → comando) é único para as três IAs: `.claude/dicionario-testes.md`.

## Espelhos entre IAs

Para retomar uma etapa em outra IA, use a mesma pasta de trabalho e o mesmo plano. Consulte o progresso local em `.superpowers/sdd/<plano>/progress.md` e confira o estado do Git antes de prosseguir. Hooks e perfis dependem da configuração do cliente. Siga as restrições do projeto mesmo com a automação desligada.

Cada regra, skill, agente e hook existe em até três lugares: `.claude/` (Claude Code), `.agents/` (Codex e Antigravity) e `.codex/` (Codex). **Mudou um, mude os espelhos na mesma mudança**, seguindo a skill `espelhar-agentes`. A tabela de correspondência está em `docs/agentes-ia.md`.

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
