# Pendências (índice)

> **Só índice.** Cada linha aponta para o arquivo que explica a pendência; o texto, o contexto e a decisão moram lá. Ao fechar uma pendência, marque na fonte e **tire a linha daqui**. Pendência nova entra primeiro na fonte e depois ganha uma linha aqui, na etapa de origem.
>
> Atualizado em 26/12/2026 (F9 feita: entraram F9-1 a F9-12; saiu E14b-7). Antes, em 17/12/2026 (F10c feita: entraram F10c-1 a F10c-4; saíram E12a-4, F1b-9, F1b-13 e F10b-5). Antes, em 17/12/2026 (F10b feita: entraram F10b-1 a F10b-6; saiu F10a-4 e ficou o resto dela em F10b-6). Antes, em 14/12/2026 (F12 feita: entraram F12-1 a F12-12; saiu F4-3). Antes, em 14/12/2026 (evals rodados: saíram E12a-1, E12b-2, E14a-2, E14b-2 e F6c-1; entrou E12b-8). Antes, em 14/12/2026 (F13b feita: entraram F13b-1 a F13b-3; saíram E14b-5 e E14c-8). Antes, em 10/12/2026 (F13a feita: entraram F13a-1 a F13a-6; saíram F2-5 e F6b-4). Antes, em 08/12/2026 (E14c feita: entraram E14c-1 a E14c-8). Antes, em 07/12/2026 (E14b feita: entraram E14b-1 a E14b-11). Antes, em 04/12/2026 (DD-48: entraram E14-1 e P19). Antes, em 02/12/2026 (migrations até a 0027 no banco dev: saíram E12a-2 e E12b-1; entrou E12b-6). Antes, em 02/12/2026 (E12b feita: saiu E12a-5; entraram E12b-1 a E12b-5). Antes, em 02/12/2026 (E12a feita: entraram E12a-1 a E12a-6). Antes, em 26/11/2026 (F7 feita: entrou F7-1; F0-1 ganhou a nota do ícone provisório). Antes, em 25/11/2026 (F6c feita: entraram F6c-1 a F6c-7). Antes, em 24/11/2026 (F6b feita: saiu F2-4; entraram F6b-1 a F6b-4). Antes, em 23/11/2026 (F6a feita: saiu F2-2). Antes, em 23/11/2026 (DD-43: entrou F6-1; F2-2 entrou com destino F6a; F2-4 passa para F6b). Antes, em 23/11/2026 (DD-42: entraram F5-1 e F5-2). Antes, em 17/11/2026 (DD-40: saiu F3b-6). Antes, em 17/11/2026 (DD-39: saíram F3-3, F3-4, F3-6, F3b-2, F3b-3, F3b-4, F3c-5 e E11-2; F3-5 reduzida; entrou F3b-6). Antes, em 17/11/2026 (entrou F3c-8). Antes, em 16/11/2026 (pendências da F3 fechadas: saíram F3b-1, F3c-3, F3c-4 e F3c-7, DD-38). Antes, em 16/11/2026 (F3b feita: saiu F2-3; entraram F3b-1 a F3b-5; F3-5 passa para a F3c). Antes, em 16/11/2026 (DD-37, RF26 no MVP: entraram F3c-1, F3c-2 e E11-2). Antes, em 14/11/2026 (F3a feita: entraram F3-3 a F3-6). Antes, em 13/11/2026 (DD-36: saiu F0-3; F0-4 sem o TanStack Table; entraram F3-1 e F3-2). Antes, em 13/11/2026 (DD-34: saíram PF2-1, PF2-2, PF2-3, PF2-4, PF2-6, PF2-7 e PF2-8, e a PF2-9, corrigida no teste; fica PF2-5). Antes, em 11/11/2026 (fechamento do bloco pós-F2, DD-33: saíram F1b-8, F1b-14, F1c-8, F1c-9, F1c-10, F1c-12, F1c-17, F2-1, F2-2, F2-6 e F2-7; entraram PF2-1 a PF2-9). Antes, em 11/11/2026 (entrevista de pendências, DD-32: F0-2 e F1c-11 saíram; "pós-F2" é o bloco de código antes da F3). Antes, em 10/11/2026 (F2 feita: F1a-1, F1b-12 e F1c-6 saíram daqui). Só entram itens abertos. Não entram: `escopo-por-fase.md` (é escopo, não pendência) e os planos das etapas.

**Fontes:** [`andamento.md`](andamento.md) (pendências técnicas, quem está travado e documentação) · [`requisitos.md` §5](../requisitos.md#5-pendências-e-decisões-em-aberto) (pendências de negócio P01 a P20) · [`contingencia-canal.md`](contingencia-canal.md) · [`politica-meta-whatsapp.md`](../politica-meta-whatsapp.md) · `matheus.md` e `luis.md` (locais, fora do git).

**Coluna "Resolver em":** a etapa em que o item deve ser tratado (pode ser diferente da etapa que o gerou). "Decisão" = depende de resposta do Luís ou do Matheus.

## Antes de testar: roteiros à mão (Luís)

Tudo o que ficou para testar à mão quando o desenvolvimento básico fechar, na ordem sugerida. Roteiro novo ganha uma linha aqui.

**Preparação (uma vez):** Docker ligado, [`guia-testes-manuais.md`](guia-testes-manuais.md) §1, depois `pnpm dev` e `pnpm dev:worker`. No computador do Luís, o banco de desenvolvimento está com as migrations até a 0033, o `app_internal` com senha e os seeds rodados (16/12/2026). Se outra etapa criar migration, rode `pnpm db:migrate` de novo.

| Ordem | O que testar | Onde está o passo a passo | ID |
|---|---|---|---|
| 1 | Canal: trocar unidade e empresa | [andamento §5](andamento.md#que-já-estão-na-e10-e-na-e11) | E11-1 |
| 2 | Canal: consultas pelo WhatsApp (`pnpm dev:chat`) | [`guia-testes-manuais.md`](guia-testes-manuais.md) §11 | E12a-3, E12b-3 |
| 3 | Canal: importações e extrato | [`e14-roteiro.md`](e14-roteiro.md) | E14b-4, E14c-2 |
| 4 | Painel: cadastro | [andamento §6](andamento.md#6-painel) · bloco "F1b" | F1b-1 |
| 5 | Painel: PWA e celular | [`f7-roteiro.md`](f7-roteiro.md) | F7-1 |
| 6 | Painel: DRE e imposto estimado | [`f12-roteiro.md`](f12-roteiro.md) | F12-1 |
| 7 | Painel: contador, importações e XML | [`f13-roteiro.md`](f13-roteiro.md) | F13a-1, F13b-1 |
| 8 | Assinatura: teste vencido no WhatsApp, contratação simulada e pacote integral (antes, `pnpm db:migrate`: 0036 a 0038) | [`F9-roteiro.md`](F9-roteiro.md) | F9-1 |
| 9 | Painel interno: preencher `INTERNAL_STAFF_EMAILS` no `.env`, convidar, ativar o app autenticador (parte A) e as ações de suporte e o acesso do dono (parte B), o código de indicação e a faixa de 80% da cota (parte C) | [`f10-roteiro.md`](f10-roteiro.md) | F10a-1, F10b-1, F10c-1 |

## Travado por fora 🔴

| ID | Pendência | Resolver em | Detalhe |
|---|---|---|---|
| B1 | Publicar o app da Meta (P15, parte 1) | E10 | [andamento §4](andamento.md#4-travado-por-fora-) |
| B2 | Erro 130497 no envio (P15, parte 2) | E10 | [andamento §4](andamento.md#4-travado-por-fora-) |
| B3 | Número de WhatsApp definitivo e nome de exibição | E10 | [andamento §4](andamento.md#4-travado-por-fora-) |
| B4 | Abrir o CNPJ (Matheus) | E10 | [andamento §4](andamento.md#4-travado-por-fora-) |
| B5 | Chave da OpenAI | E9 | [andamento §4](andamento.md#4-travado-por-fora-) |

## Canal WhatsApp (E1 a E14)

| ID | Pendência | Resolver em | Detalhe |
|---|---|---|---|
| E3-1 | Mensagem real do celular vira linha sem duplicar (P15) | E3 | [andamento §5](andamento.md#das-etapas-feitas-e3-a-e9) |
| E3-2 | Trocar fixtures sintéticas por payloads reais | E3 | [andamento §5](andamento.md#das-etapas-feitas-e3-a-e9) |
| E3-3 | Conferir `redact` do Pino; carga em rajada do webhook | antes do piloto | [andamento §5](andamento.md#das-etapas-feitas-e3-a-e9) |
| E4-1 | Política de retry, worker no Compose, queda em staging | antes do piloto | [andamento §5](andamento.md#das-etapas-feitas-e3-a-e9) |
| E5-1 | Regra do "vínculo mais antigo" (DE-07); regra de IA da Meta | E10 | [andamento §5](andamento.md#das-etapas-feitas-e3-a-e9) |
| E9-1 | Testar áudio e foto reais | E9 | [andamento §5](andamento.md#das-etapas-feitas-e3-a-e9) |
| E9-2 | Confirmar preço do `gpt-transcribe` e do cache do Haiku | E9 | [andamento §5](andamento.md#das-etapas-feitas-e3-a-e9) |
| E3a9-1 | Job que fecha pergunta de volta vencida (RF15.R4) | canal | [andamento §5](andamento.md#das-etapas-feitas-e3-a-e9) |
| E3a9-2 | Correção por resposta não cria fornecedor novo | Decisão | [andamento §5](andamento.md#das-etapas-feitas-e3-a-e9) |
| E3a9-3 | Evals no CI e casos reais | canal | [andamento §5](andamento.md#das-etapas-feitas-e3-a-e9) |
| E10-1 | Itens já planejados para a E10 | E10 | [andamento §5](andamento.md#que-já-estão-na-e10-e-na-e11) |
| E10-2 | Contingência do canal (portas limpas, sandbox Twilio, orçamentos) | E10 | [contingencia-canal](contingencia-canal.md) |
| E10-3 | Reler seção 4.7 e conferir papel de Tech Provider | E10 | [politica-meta](../politica-meta-whatsapp.md) |
| E11-1 | Roteiro manual do `pnpm dev:chat` (trocar unidade e empresa) | E11 | [andamento §5](andamento.md#que-já-estão-na-e10-e-na-e11) |
| E12a-3 | Roteiro à mão das consultas no `pnpm dev:chat` (Luís) | E12a | [andamento §5](andamento.md#da-e12a-consultas-pelo-whatsapp-02122026) |
| E12a-6 | Cota da consulta gravada antes do envio (limitação conhecida) | — | [andamento §5](andamento.md#da-e12a-consultas-pelo-whatsapp-02122026) |
| E12b-3 | Roteiro à mão das seis consultas no `pnpm dev:chat` (Luís) | E12b | [andamento §5](andamento.md#da-e12b-seis-consultas-pelo-whatsapp-02122026) |
| E12b-4 | Investimento fora do ranking por categoria: confirmar se basta | E12b | [andamento §5](andamento.md#da-e12b-seis-consultas-pelo-whatsapp-02122026) |
| E12b-5 | Busca de categoria ignora `support_words`: decidir | E12b | [andamento §5](andamento.md#da-e12b-seis-consultas-pelo-whatsapp-02122026) |
| E12b-6 | Confirmar o formato dos rótulos de nomes repetidos e registrar na DD-46 | E12b | [andamento §5](andamento.md#da-e12b-seis-consultas-pelo-whatsapp-02122026) |
| E12b-8 | "No total" consolida as unidades? (caso c12 dos evals) | Decisão | [andamento §5](andamento.md#da-e12b-consultas-pelo-whatsapp-02122026) |
| E14-1 | Liberar a chave de acesso da NF-e quando todos os lançamentos da nota vão para a lixeira (RF14); fora da E14 (DD-48) | sem etapa | [andamento §5](andamento.md#da-e14-importações-e-xml-de-nf-e-04122026) |
| E14b-1 | Aplicar a migration 0029 no banco dev (Luís) | E14b | [andamento §5](andamento.md#da-e14-importações-e-xml-de-nf-e-04122026) |
| E14b-3 | Planilha real anonimizada (Matheus) | E14b | [andamento §5](andamento.md#da-e14-importações-e-xml-de-nf-e-04122026) |
| E14b-4 | Roteiro à mão da E14b (Luís) | E14b | [andamento §5](andamento.md#da-e14-importações-e-xml-de-nf-e-04122026) |
| E14b-6 | Lotes que podem ficar parados, sem varredura | E10 | [andamento §5](andamento.md#da-e14-importações-e-xml-de-nf-e-04122026) |
| E14b-8 | Separador decimal mapeado errado arredonda sem erro | F13 | [andamento §5](andamento.md#da-e14-importações-e-xml-de-nf-e-04122026) |
| E14b-10 | Linha com erro sem categoria pode reabrir salários a quem perdeu o acesso à folha: decidir | Decisão | [andamento §5](andamento.md#da-e14-importações-e-xml-de-nf-e-04122026) |
| E14b-11 | Limites que restam na leitura de arquivo e na duplicidade simultânea | E10 | [andamento §5](andamento.md#da-e14-importações-e-xml-de-nf-e-04122026) |
| E14c-1 | Aplicar a migration 0030 no banco dev (Luís) | E14c | [andamento §5](andamento.md#da-e14-importações-e-xml-de-nf-e-04122026) |
| E14c-2 | Roteiro à mão da E14c (Luís) | E14c | [andamento §5](andamento.md#da-e14-importações-e-xml-de-nf-e-04122026) |
| E14c-3 | OFX real anonimizado dos bancos do piloto (Matheus) | E14c | [andamento §5](andamento.md#da-e14-importações-e-xml-de-nf-e-04122026) |
| E14c-4 | FITID sem a conta bancária pode dar duplicata falsa: decidir | Decisão | [andamento §5](andamento.md#da-e14-importações-e-xml-de-nf-e-04122026) |
| E14c-5 | Editar receita do extrato aplica taxa: decidir | Decisão | [andamento §5](andamento.md#da-e14-importações-e-xml-de-nf-e-04122026) |
| E14c-6 | Desfazer deixa conciliação de outro extrato apontando para a lixeira | sem etapa | [andamento §5](andamento.md#da-e14-importações-e-xml-de-nf-e-04122026) |
| E14c-7 | Busca de candidatos sem teto de período | E10 | [andamento §5](andamento.md#da-e14-importações-e-xml-de-nf-e-04122026) |

## Painel (F0 a F13)

### F0

| ID | Pendência | Resolver em | Detalhe |
|---|---|---|---|
| F0-1 | Identidade visual (marca, paleta, fonte); ícone provisório da F7 (DD-44) | F7 e F8 | [andamento §6](andamento.md#6-painel) · bloco "F0" · nota da F7 |
| F0-4 | Itens com ⚠️ no `painel.md` (PWA, CSP, Web Vitals…) | F1 a F8 | [andamento §6](andamento.md#6-painel) · bloco "F0" |

### F1 (geral)

| ID | Pendência | Resolver em | Detalhe |
|---|---|---|---|
| F1-1 | P12: ajustes do plano (autocadastro, senha, papel Contador) | F1, F2, F6 | [andamento §6](andamento.md#6-painel) · [requisitos §5](../requisitos.md#5-pendências-e-decisões-em-aberto) |
| F1-3 | Reunião de 05/11: contador, canal padrão, ticket médio (feito na F4), F12 e F13 | F2, F4, F6, F12, F13 | [andamento §6](andamento.md#6-painel) |

### F1a

| ID | Pendência | Resolver em | Detalhe |
|---|---|---|---|
| F1a-2 | `trustProxy`/IP real; produção só com autenticação real | F8 | [andamento §6](andamento.md#6-painel) · bloco "F1a" |
| F1a-3 | Fila persistente de e-mail | F8 | [andamento §6](andamento.md#6-painel) · bloco "F1a" |
| F1a-4 | Minors do review (juntar 0011 e 0012, índices de `auth_audit`…) | antes de produção | [andamento §6](andamento.md#6-painel) · bloco "F1a" |

### F1b

| ID | Pendência | Resolver em | Detalhe |
|---|---|---|---|
| F1b-1 | Roteiro à mão do cadastro | F1b | [andamento §6](andamento.md#6-painel) · bloco "F1b" |
| F1b-2 | `NEXT_PUBLIC_WHATSAPP_NUMBER` no deploy | F8, E10 | [andamento §6](andamento.md#6-painel) · bloco "F1b" |
| F1b-3 | P07: lista padrão de formas e canais | Decisão (Matheus) | [andamento §6](andamento.md#6-painel) · [requisitos §5](../requisitos.md#5-pendências-e-decisões-em-aberto) |
| F1b-4 | Texto final de Termos e Política; `LEGAL_VERSIONS` | antes do piloto (sócios e jurídico) | [andamento §6](andamento.md#6-painel) · bloco "F1b" |
| F1b-5 | `trustProxy` para cadastro e login | F8 | [andamento §6](andamento.md#6-painel) · bloco "F1b" |
| F1b-6 | Limpeza de `signup_verifications` vencidas | F8 | [andamento §6](andamento.md#6-painel) · bloco "F1b" |
| F1b-7 | Sondagem de celular e CNPJ em uso | F8 | [andamento §6](andamento.md#6-painel) · bloco "F1b" |
| F1b-10 | GRANT de `membership_units` sem uso (menor privilégio) | migration futura | [andamento §6](andamento.md#6-painel) · bloco "F1b" |
| F1b-11 | Consulta pública de CNPJ | sem etapa | [andamento §6](andamento.md#6-painel) · bloco "F1b" |
| F1b-15 | API falsa do E2E não espelha todos os erros do cadastro | F1b | [andamento §6](andamento.md#6-painel) · bloco "F1b" |
| F1b-16 | Constantes duplicadas a juntar no `core` | refatoração | [andamento §6](andamento.md#6-painel) · bloco "F1b" |
| F1b-17 | CNPJ alfanumérico na chave da NFC-e e no chat de dev; roteiro com leitor de tela | E9, E13 | [andamento §6](andamento.md#6-painel) · bloco "DD-28" |

### F1c

| ID | Pendência | Resolver em | Detalhe |
|---|---|---|---|
| F1c-4 | Troca do próprio e-mail (RF02.Obs3) | F6 | [andamento §6](andamento.md#6-painel) · bloco "F1c" |
| F1c-5 | Sem limite de tentativas na senha atual | F8 | [andamento §6](andamento.md#6-painel) · bloco "F1c" |
| F1c-7 | Aviso real de troca de senha e IP real | F8 | [andamento §6](andamento.md#6-painel) · bloco "F1c" |
| F1c-13 | Cota de envio compartilhada entre link e código | F8 | [andamento §6](andamento.md#6-painel) · bloco "F1c" |
| F1c-14 | Fila de segundo plano descarta tarefas quando enche | F8 | [andamento §6](andamento.md#6-painel) · bloco "F1c" |
| F1c-16 | `peekResetToken` não usa o relógio injetado | refatoração | [andamento §6](andamento.md#6-painel) · bloco "F1c" |

### F2

| ID | Pendência | Resolver em | Detalhe |
|---|---|---|---|
| F2-3 | Filtro de categoria sensível na resposta (RF06.R3, CA02) e matriz papel × ação por rota: acrescentar linha a cada rota nova | F3 | [andamento §6](andamento.md#6-painel) · bloco "F2" |

### F3

| ID | Pendência | Resolver em | Detalhe |
|---|---|---|---|
| F3-1 | "Ver origem" de áudio e imagem: player, imagem da nota e URL assinada (RF25.R2, R3, Obs2, CA02) | E10 | [andamento §6](andamento.md#6-painel) · bloco "Pendências deixadas pela F3" |
| F3-2 | Itens lidos da nota não são gravados em lugar nenhum (RF25.R3) | E9, E14 | [andamento §6](andamento.md#6-painel) · bloco "Pendências deixadas pela F3" |
| F3-5 | Restam dois limites: "hoje" da lixeira e do período usa `America/Sao_Paulo`, não o fuso da unidade, e as opções de filtro não escondem cadastro inativo (importa para o formulário de edição) | F6 | [andamento §6](andamento.md#6-painel) · bloco "Pendências deixadas pela F3" |
| F3c-1 | Sugestão de categoria no formulário do RF26 (fora do MVP, DD-37) | Depois do piloto | [andamento §6](andamento.md#6-painel) · bloco "Pendências deixadas pela F3" |
| F3c-8 | Mais formas de pagamento e canais padrão, com vários tipos de delivery (WhatsApp, site, iFood…); ligada a P07 | Decisão (Matheus) | [andamento §6](andamento.md#6-painel) · bloco "Pendências deixadas pela F3" |

### F4

| ID | Pendência | Resolver em | Detalhe |
|---|---|---|---|
| F4-1 | Balde "Pessoal (restrito)" do gráfico por categoria mostra participação, o que deixa deduzir a folha (RF28.Obs4) | Decisão (Luís e Matheus) | [andamento §6](andamento.md#6-painel) · bloco "F4" |
| F4-2 | `setErrorHandler` de `reports-routes.ts` converte 4xx em `invalid_request` | antes do piloto | [andamento §6](andamento.md#6-painel) · bloco "F4" |

### F5

| ID | Pendência | Resolver em | Detalhe |
|---|---|---|---|
| F5-1 | E-mail de exportação pronta, com link para `/exportacoes`, nunca o arquivo (DD-42) | F8 | [andamento §6](andamento.md#6-painel) · bloco "F5" |
| F5-2 | `ExportFileStore` em S3 e criptografia em repouso (DD-42) | E10 | [andamento §6](andamento.md#6-painel) · bloco "F5" |
| F5-3 | API e worker não sobem em produção sem o `ExportFileStore` S3; `.dev-exports/` relativo ao diretório | E10 | [andamento §6](andamento.md#6-painel) · bloco "F5" |
| F5-4 | Corrida DLQ × worker vivo pode deixar arquivo órfão | E10 | [andamento §6](andamento.md#6-painel) · bloco "F5" |
| F5-5 | Reenvio da mesma chave após 503 devolve o pedido `failed` (cliente precisa queimar a chave) | quando houver outro cliente da API | [andamento §6](andamento.md#6-painel) · bloco "F5" |
| F5-6 | `filters.q` (texto da busca) fica na linha do pedido após os 7 dias | antes do piloto | [andamento §6](andamento.md#6-painel) · bloco "F5" |
| F5-7 | Lista mostra como disponível o arquivo que o autor já não pode baixar (403 após perder folha ou unidade) | F5 (ajuste de tela) | [andamento §6](andamento.md#6-painel) · bloco "F5" |

### F6

| ID | Pendência | Resolver em | Detalhe |
|---|---|---|---|
| F6-1 | Tela de histórico de cadastro (leitura do `audit_log`; DD-43) | sem etapa | [andamento §6](andamento.md#6-painel) · bloco "F6" |
| F6b-1 | Porta `EmailSender.sendMemberInvite` e texto do e-mail de convite (provisório) | F8 | [andamento §6](andamento.md#6-painel) · bloco "F6b" |
| F6b-2 | Limite de tentativa no cadastro e na edição de colaborador (sonda de celular e e-mail: `contact_conflict`, `already_member`, `phone_in_use`, `phone_shared`, `email_shared`) | F8/F9 | [andamento §6](andamento.md#6-painel) · bloco "F6b" |
| F6b-3 | E-mail omitido ao dono quando a pessoa tem vínculo em outra empresa: confirmar a regra | Matheus | [andamento §6](andamento.md#6-painel) · bloco "F6b" |
| F6c-2 | Script `db:realign-categories` sem confirmação de ambiente; conferir duplicados antes da migration 0025 em banco real | antes de produção | [andamento §6](andamento.md#6-painel) · bloco "F6c" |
| F6c-3 | Naturezas provisórias das categorias do sistema (P01) e `requires_quantity` no CMV | Matheus | [andamento §6](andamento.md#6-painel) · bloco "F6c" |
| F6c-4 | Lançamento do canal gravado em fornecedor já mesclado (janela de corrida) e deadlock do `lockPair` | F8 | [andamento §6](andamento.md#6-painel) · bloco "F6c" |
| F6c-5 | Oráculo de CPF por 409/422 ao gerente; nome de fornecedor só de folha na lista | Matheus | [andamento §6](andamento.md#6-painel) · bloco "F6c" |
| F6c-6 | Minors adiados das revisões da F6c | sem etapa | [andamento §6](andamento.md#6-painel) · bloco "F6c" |
| F6c-7 | API falsa de fornecedores sem dígitos verificadores nem filtro de período | sem etapa | [andamento §6](andamento.md#6-painel) · bloco "F6c" |

### F7

| ID | Pendência | Resolver em | Detalhe |
|---|---|---|---|
| F7-1 | Roteiro à mão da F7 (instalação, modo avião, exportação, 360 px e máscara com leitor de tela) | F7 | [f7-roteiro.md](f7-roteiro.md) |

### F9

| ID | Pendência | Resolver em | Detalhe |
|---|---|---|---|
| F9-1 | Aplicar as migrations 0036 a 0038 no banco dev e rodar o roteiro à mão | Luís | [andamento §6](andamento.md#6-painel) · bloco "F9" |
| F9-2 | Preços, tetos e ordem dos planos: sem eles não há venda | Matheus (P03) | [andamento §6](andamento.md#6-painel) · bloco "F9" |
| F9-3 | Provedor de cobrança: adaptador, worker em produção, pagamento em dobro, comando sem resposta | antes do piloto | [andamento §6](andamento.md#6-painel) · bloco "F9" |
| F9-4 | Validar o que fica guardado depois do encerramento | antes do piloto (jurídico) | [andamento §6](andamento.md#6-painel) · bloco "F9" |
| F9-5 | Status do WhatsApp depois do encerramento guarda o telefone | E10 | [andamento §6](andamento.md#6-painel) · bloco "F9" |
| F9-6 | Empresa cancelada antes da migration 0036 não encerra nem reverte | antes do piloto | [andamento §6](andamento.md#6-painel) · bloco "F9" |
| F9-7 | Confirmar os provisórios da execução e a redação da DE-26 (4) e (5) | Luís | [andamento §6](andamento.md#6-painel) · bloco "F9" |
| F9-8 | Refatorar o canal: o que foi gravado, o que falta entregar e a autorização da mídia | depois da F9 | [andamento §6](andamento.md#6-painel) · bloco "F9" |
| F9-9 | Minors da tela da assinatura e da casca | sem etapa | [andamento §6](andamento.md#6-painel) · bloco "F9" |
| F9-10 | Minors da API e do banco (pacote integral, encerramento, alertas) | sem etapa | [andamento §6](andamento.md#6-painel) · bloco "F9" |
| F9-11 | Provas que faltam e diferenças da API falsa | sem etapa | [andamento §6](andamento.md#6-painel) · bloco "F9" |
| F9-12 | Tabelas e PDF da F11 no encerramento da conta | F11 | [andamento §6](andamento.md#6-painel) · bloco "F9" |

### F13

| ID | Pendência | Resolver em | Detalhe |
|---|---|---|---|
| F13a-1 | Rodar o roteiro à mão do contador (migration já aplicada) | Luís | [andamento §6](andamento.md#6-painel) · bloco "F13a" |
| F13a-2 | Convite do contador sem limite de envio; nomes com quebra de linha no e-mail | F8 | [andamento §6](andamento.md#6-painel) · bloco "F13a" |
| F13a-4 | Confirmar o e-mail ao trocá-lo no formulário de colaborador | sem etapa | [andamento §6](andamento.md#6-painel) · bloco "F13a" |
| F13a-5 | Auditoria mostra contato novo quando a troca é recusada | sem etapa | [andamento §6](andamento.md#6-painel) · bloco "F13a" |
| F13a-6 | Minors adiados das revisões da F13a e da F6b | sem etapa | [andamento §6](andamento.md#6-painel) · bloco "F13a" |
| F13b-1 | Rodar o roteiro à mão da parte B (importações e XML no painel) | Luís | [andamento §6](andamento.md#6-painel) · bloco "F13b" |
| F13b-2 | Total do XML pelo painel: a API precisa devolvê-lo ao lançador | sem etapa | [andamento §6](andamento.md#6-painel) · bloco "F13b" |
| F13b-3 | Minors adiados das revisões da F13b | sem etapa | [andamento §6](andamento.md#6-painel) · bloco "F13b" |

### F12

| ID | Pendência | Resolver em | Detalhe |
|---|---|---|---|
| F12-1 | Rodar o roteiro à mão do imposto (migration já aplicada) | Luís | [andamento §6](andamento.md#6-painel) · bloco "F12" |
| F12-2 | Valores do imposto sem texto oficial confirmado (presunção do restaurante, CSLL, PIS e COFINS, Anexo I do restaurante, DAS-MEI 2025) | Matheus (P16) | [andamento §6](andamento.md#6-painel) · bloco "F12" |
| F12-3 | Fora do cálculo do imposto (ICMS, ISS, IRPJ e CSLL do Real, adicional do IRPJ, acréscimo acima de R$ 5 mi) e vigências a incluir (2029, MEI 2027, PIS e COFINS 2027) | Matheus (P16, P17) | [andamento §6](andamento.md#6-painel) · bloco "F12" |
| F12-4 | Gerente de unidade parcial consegue deduzir o RBT12 da empresa pela alíquota efetiva | Decisão (Luís e Matheus) | [andamento §6](andamento.md#6-painel) · bloco "F12" |
| F12-5 | Confirmar as decisões de execução da F12b (DD-52, itens 9 a 13) | Luís | [andamento §6](andamento.md#6-painel) · bloco "F12" |
| F12-6 | Real sem créditos calcula com 0; coluna Regime vazia no XLSX em mês com issue; tipos e funções repetidos do core | sem etapa | [andamento §6](andamento.md#6-painel) · bloco "F12" |
| F12-7 | Desempenho do imposto do Simples (uma consulta de histórico por mês) e leituras da DRE sem repeatable read | F8 | [andamento §6](andamento.md#6-painel) · bloco "F12" |
| F12-8 | DRE: dedução sensível nas recorrentes, query estrita e canSeePayroll no buildDre | sem etapa | [andamento §6](andamento.md#6-painel) · bloco "F12" |
| F12-9 | Minors do banco do imposto (RLS sem teste cruzado, loadSettingsHistory duplicado, auditoria repetida, valid_from antigo) | sem etapa | [andamento §6](andamento.md#6-painel) · bloco "F12" |
| F12-10 | Tela do imposto: sem React Hook Form, mês mínimo da configuração mais recente, MoneyInput sem zero | sem etapa | [andamento §6](andamento.md#6-painel) · bloco "F12" |
| F12-11 | Minors da revisão final do imposto (entrega do XLSX gerado, linha futura, histórico enganável, campo do RBT12, rótulos) | sem etapa | [andamento §6](andamento.md#6-painel) · bloco "F12" |
| F12-12 | Teste dos dois workers do process-inbound oscila sob carga | sem etapa | [andamento §6](andamento.md#6-painel) · bloco "F12" |

### F10

| ID | Pendência | Resolver em | Detalhe |
|---|---|---|---|
| F10a-1 | `INTERNAL_STAFF_EMAILS` no `.env`, convite e roteiro à mão (banco já preparado) | antes de usar o `/interno` | [andamento §6](andamento.md#6-painel) · bloco "F10a" |
| F10a-2 | `internal_last_entry_at()` depende de BYPASSRLS no provedor | F8 | [andamento §6](andamento.md#6-painel) · bloco "F10a" |
| F10a-3 | E-mail real: convite, prazo do alerta e reenvio | F8 | [andamento §6](andamento.md#6-painel) · bloco "F10a" |
| F10a-5 | Confirmar as decisões tomadas na execução da F10a | Luís | [andamento §6](andamento.md#6-painel) · bloco "F10a" |
| F10a-6 | Busca com CNPJ na URL e trilha gravada em GET | sem etapa | [andamento §6](andamento.md#6-painel) · bloco "F10a" |
| F10a-7 | Minors da API e do banco do painel interno | sem etapa | [andamento §6](andamento.md#6-painel) · bloco "F10a" |
| F10a-8 | Minors do web do painel interno | sem etapa | [andamento §6](andamento.md#6-painel) · bloco "F10a" |
| F10b-1 | Aplicar a migration 0034 e conferir `DATABASE_INTERNAL_URL` (convite e reset do 2FA gravam a trilha) | antes de usar a F10b | [andamento §6](andamento.md#6-painel) · bloco "F10b" |
| F10b-2 | Confirmar as decisões tomadas na execução da F10b (POST na leitura, limites com 0 e teto, anotação obrigatória, estender sem mudar situação e outras) | Luís | [andamento §6](andamento.md#6-painel) · bloco "F10b" |
| F10b-3 | Deploy e e-mail real: texto do código da troca, orientação de senha, query do suporte fora do proxy e do Sentry, varredura de mensagem parada | F8 | [andamento §6](andamento.md#6-painel) · bloco "F10b" |
| F10b-4 | Dono que autorizou e foi desativado, rebaixado ou ficou em sessão restrita: revoga? | Decisão (Luís) | [andamento §6](andamento.md#6-painel) · bloco "F10b" |
| F10b-6 | Minors do banco, da API e do web da F10b (2FA em `auth_audit`, idempotência, corridas raras, trilha das recusas) | sem etapa | [andamento §6](andamento.md#6-painel) · bloco "F10b" |
| F10c-1 | Aplicar a migration 0035 (`pnpm db:migrate`) e fazer o roteiro à mão, parte C | antes de usar a F10c | [andamento §6](andamento.md#6-painel) · bloco "F10c" |
| F10c-2 | Código de indicação sem limite de tentativas com um comprovante válido (junto da sondagem de celular e CNPJ) | antes de ir ao ar | [andamento §6](andamento.md#6-painel) · bloco "F10c" |
| F10c-3 | Confirmar as decisões tomadas na execução da F10c (cota 0, 422 só com código, faixa por `usage:view`, mês da cota numa definição só) | Luís | [andamento §6](andamento.md#6-painel) · bloco "F10c" |
| F10c-4 | Minors do banco e da API da F10c (GRANT do `app_ingest`, corrida de desativação, paginação, `gt` do mês) | sem etapa | [andamento §6](andamento.md#6-painel) · bloco "F10c" |

### Pós-F2

| ID | Pendência | Resolver em | Detalhe |
|---|---|---|---|
| PF2-5 | `SUPPORT_EMAIL` provisório em `apps/web/lib/support.ts` | antes do piloto | [andamento §6](andamento.md#6-painel) · bloco "pós-F2" |

## Negócio (requisitos §5)

Pendências de negócio dos sócios. As já fechadas (P02, P05, P09, P10) não entram. P12 está em F1-1 e P15 em B1 e B2.

| ID | Pendência | Dono | Detalhe |
|---|---|---|---|
| P01 | Plano de categorias | Matheus | [requisitos §5](../requisitos.md#5-pendências-e-decisões-em-aberto) |
| P03 | Planos e preços | Matheus | [requisitos §5](../requisitos.md#5-pendências-e-decisões-em-aberto) |
| P04 | Informações essenciais (o que gera pergunta) | Matheus | [requisitos §5](../requisitos.md#5-pendências-e-decisões-em-aberto) |
| P06 | Taxa de canal × forma de pagamento | Matheus | [requisitos §5](../requisitos.md#5-pendências-e-decisões-em-aberto) |
| P07 | Padrões de formas de pagamento e canais | Matheus | [requisitos §5](../requisitos.md#5-pendências-e-decisões-em-aberto) |
| P08 | Textos do WhatsApp | Matheus | [requisitos §5](../requisitos.md#5-pendências-e-decisões-em-aberto) |
| P11 | NF-e por certificado A1 | Matheus | [requisitos §5](../requisitos.md#5-pendências-e-decisões-em-aberto) |
| P13 | Unidades de acesso por vínculo | Luís | [requisitos §5](../requisitos.md#5-pendências-e-decisões-em-aberto) |
| P14 | Revogação do opt-in e envio idempotente | Luís | [requisitos §5](../requisitos.md#5-pendências-e-decisões-em-aberto) |
| P16 | Imposto estimado: parâmetros e fórmulas | Matheus | [requisitos §5](../requisitos.md#5-pendências-e-decisões-em-aberto) |
| P17 | Reforma tributária: vigências | Matheus | [requisitos §5](../requisitos.md#5-pendências-e-decisões-em-aberto) |
| P18 | NF-e por envio manual | Matheus | [requisitos §5](../requisitos.md#5-pendências-e-decisões-em-aberto) |
| P19 | Conciliação e limite de importação (janela de 3 dias, diferença de até R$ 5,00, 5.000 linhas) | Matheus | [requisitos §5](../requisitos.md#5-pendências-e-decisões-em-aberto) |
| P20 | Limites de custo de IA (US$ 5/mês e US$ 0,015/mensagem): estudo de custo antes de fixar | Luís | [requisitos §5](../requisitos.md#5-pendências-e-decisões-em-aberto) |

## Documentação e organização

| ID | Pendência | Resolver em | Detalhe |
|---|---|---|---|
| D1 | Atualizar `arquitetura.md` (`fiscal_documents`, colunas novas, índices) | F2 | [andamento §7](andamento.md#7-documentação) |
| D2 | Levar P04 e P06 aceitos para `requisitos.md` e `escopo-por-fase.md` | Decisão | [andamento §7](andamento.md#7-documentação) |
| D3 | Limpar o que sobrou do OpenSpec | Decisão | [andamento §7](andamento.md#7-documentação) |
| D4 | Reescrever ou apagar o guia que ainda cita `/opsx:*` | Decisão | [andamento §7](andamento.md#7-documentação) |
| D5 | "Antes de iniciar a E11, reler `arquitetura.md`": provavelmente obsoleta (E11 feita) | rever | [andamento §6](andamento.md#6-painel) |
| D6 | DD-23 citada em README.md:33 e andamento.md:53, mas ausente de decisoes.md: recuperar pelo git log (Luís) | Decisão | [decisoes](../decisoes.md) |

## Fora das etapas (sócios, arquivos locais)

| ID | Pendência | Detalhe |
|---|---|---|
| S1 | Tudo que depende do Matheus: decisões de negócio, validação com restaurantes, jurídico | `matheus.md` (local, fora do git) |
| S2 | Contas, Meta, infraestrutura e custos do Luís | `luis.md` (local, fora do git) |
