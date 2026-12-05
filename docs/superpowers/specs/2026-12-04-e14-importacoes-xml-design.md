# E14: Importações e XML de NF-e (RF35, RF31 manual) — desenho

> Aprovado pelo Luís em 04/12/2026. Planos: `docs/superpowers/plans/2026-12-04-e14a-xml-nfe.md`, `2026-12-04-e14b-importacao.md`, `2026-12-04-e14c-extrato-conciliacao.md`. Regras citadas de `docs/requisitos.md` (1.25 depois da Tarefa 1 da E14a) e `docs/decisoes.md` (DD-48).

## Contexto e por quê

A DD-10 (05/11/2026) antecipou para o MVP duas entradas além da mensagem livre: a **importação** de planilha, extrato e relatório de vendas (RF35) e o **XML da NF-e enviado à mão** (RF31 reformulado), pelo WhatsApp e pelo painel. O dono quer trazer o histórico que já tem e lançar notas de fornecedor sem digitar, com leitura exata (sem IA nos valores). A E14 entrega o processamento (API, worker, canal e `pnpm dev:chat`); as telas são da F13.

Hoje: a E9 já lê o QR da NFC-e, guarda a chave em `fiscal_documents` (única por empresa) e agrupa itens por categoria (`groupReceiptEntries`). Não existe tipo `document` no canal (vira `unsupported` em quatro enums e num CHECK), nem tabela de importação, nem leitor de XML, XLSX ou OFX, nem vínculo de lançamento com lote.

## Metas, não metas e antimetas

**Metas**
- XML de NF-e (modelo 55, e 65 se vier) vira lançamentos agrupados por categoria, com valores idênticos ao XML (RF31.CA01), pelo WhatsApp (na hora) e pelo painel (como importação).
- Planilha XLSX/CSV de lançamentos, relatório de vendas e extrato (OFX ou CSV do banco) viram lote com pré-visualização, confirmação, duplicidade sinalizada, desfazer em 30 dias (RF35.R1 a R3, Obs1 a Obs3, CA01 a CA03).
- Extrato concilia com lançamentos já feitos (RF35.Obs2) com tolerância zero (DD-14).
- Documento pelo WhatsApp: XML lança; planilha/CSV/OFX cria a importação e devolve o link do painel.

**Não metas**
- Telas (F13). Formatos específicos de PDV/iFood (RF35.Obs4, pendência do sócio contador): relatório de vendas entra como planilha genérica com coluna de pedidos.
- PDF/DANFE (RF31.R7 sem XML), SEFAZ (RF32), captura por e-mail, quarentena (DD-10).
- Repasse de cartão que soma várias vendas (vários para um).
- S3 real (E10): arquivos vão para o `MediaStore` atual (disco em dev).

**Antimetas** (falha mesmo que "funcione")
- Valor convertido por `Number`/`parseFloat` em qualquer ponto (RNF13). A IA devolver valor, data ou soma.
- Reimportar o mesmo arquivo e duplicar (RF35.CA02). Repetir o job e duplicar.
- Prévia, lista ou desfazer que mostre a quem não vê folha um lançamento sensível de outra pessoa (`sensivel-falha-fechado.md`).
- Abrir anexo que não é XML/planilha/OFX (RF31.CA04: ignorado sem abrir).
- XML com DOCTYPE/entidades expandido (XXE, bomba de entidades); XLSX bomba de zip.

## Abordagens consideradas

1. **Lote + linhas guardadas + fila (escolhida).** `imports` e `import_rows`; job de análise e job de gravação no pg-boss; prévia lê as linhas; escolha por linha guardada; gravação idempotente por `import_id + position`. Segue as situações do RF35 e o padrão da F5/F6a.
2. Sem linhas guardadas: prévia relê o arquivo e chama a IA a cada pedido; confirmação síncrona. Descartada: sem lugar para a escolha de conciliação por linha e sem margem para arquivo grande.
3. Leitor de XML/XLSX próprio, sem dependência: descartado em favor do `fast-xml-parser` (decisão do Luís).

## Decisões do Luís nesta sessão (04/12/2026)

1. **Três sub-etapas**, um desenho: **E14a** XML da NF-e (WhatsApp e núcleo); **E14b** base da importação (planilha XLSX/CSV, relatório de vendas, prévia, mapeamento por IA, duplicidade, desfazer, XML pelo painel); **E14c** extrato (OFX e CSV do banco) e conciliação.
2. **Dependência aprovada:** `fast-xml-parser`, só em `apps/api` (infra). XLSX = `fflate` (já existe) + `fast-xml-parser`. CSV e OFX com leitor próprio em `packages/core`.
3. **Documento pelo WhatsApp:** XML lança na hora; planilha/CSV/OFX de dono ou gerente cria a importação em AGUARDANDO_CONFIRMACAO e responde com o link do painel; PDF responde "mande o XML"; outros anexos, tipo não suportado sem abrir.
4. **Conciliação exata + próxima com sinal:** um para um, mesma direção, janela de 3 dias, diferença até R$ 5,00 (ambos provisórios, P19); confirmada com diferença, o lançamento existente ganha o sinal novo **VALOR_A_REVISAR** (DD-14); ambígua não escolhe sozinha.
5. **Empresa sem CNPJ cadastrado:** o XML é lançado na unidade de quem enviou, com aviso para cadastrar o CNPJ. Com CNPJ cadastrado, destinatário diferente é recusado (P18).
6. **Abordagem 1** acima.

## Mudanças de regra (primeira tarefa da E14a: DD-48 e requisitos 1.25)

Entram em `docs/decisoes.md` (DD-48) e `docs/requisitos.md` (1.24 → 1.25) antes de qualquer código:
- **RF12.R13 / RF22.R4:** sinal novo VALOR_A_REVISAR (`amount_to_review`): conciliação com diferença de valor (DD-14) e NF-e cuja soma dos itens difere do total.
- **RF35:** cita DD-14; conciliação (critérios da decisão 4) com `[PROVISÓRIO – P19]`; limite de 5.000 linhas por importação `[PROVISÓRIO – P19]`; documento pelo WhatsApp cria importação aguardando confirmação no painel; tipo novo **NOTA_FISCAL_XML** (XML pelo painel, grava sem prévia, desfazer de 30 dias vale); importação não marca DATA_ANTIGA (histórico é o propósito).
- **RF31 (nota da E14, P18):** origem = WHATSAPP (documento) ou IMPORTACAO (painel); unidade = a do CNPJ destinatário, senão a unidade atual de quem enviou (não há "unidade principal"); sem CNPJ cadastrado lança com aviso; destinatário diferente e nota emitida pela própria empresa (saída) são recusados; nota não autorizada (protocolo com cStat fora de 100/150) é recusada; PDF não é aceito no envio manual; itens e duplicatas ficam no documento fiscal (fecha F3-2 para o XML).
- **Matriz de permissões:** linha "Enviar XML de NF-e": Dono, Gerente, Lançador sim; Contador não `[PROVISÓRIO – P18]`.
- **P19 nova** (Matheus): janela de 3 dias, diferença até R$ 5,00, 5.000 linhas.
- Correções de texto: `requisitos.md:173` (captura por e-mail é v1.1), `painel.md:85` (importação "fora").

## Desenho

### Peças compartilhadas (nascem na E14a, servem à b e à c)

- **Tipo `document`** de ponta a ponta: `parse.ts`, `INBOUND_TYPES` + CHECK (migration), `InboundMessageType`, `RouteInput`, leitura da mídia no repo (`message.document.{id,mime_type,filename,caption}`), `media.filename`.
- **`classifyDocument({fileName, mimeType})`** (core, puro) → `nfe_xml | spreadsheet | ofx | pdf | other`, pela extensão e pelo mime. `other` nunca é baixado.
- **Limite de 10 MB** por arquivo (`DOCUMENT_MAX_BYTES`, RF35 campo Arquivo e RF31.Obs3) em `packages/core/src/media/limits.ts`.
- **Leitor de XML** (`apps/api/src/infra/xml/parse-xml.ts`): `fast-xml-parser` com `processEntities: false`, `parseTagValue: false` (tudo string), `ignoreAttributes: false`, `removeNSPrefix: true`, `isArray` para `det`, `dup`, `detPag`; recusa texto com `<!DOCTYPE` antes de chamar a lib.
- **`readNfe(tree)`** (core, Zod): chave (de `infNFe@Id`, dígito conferido), modelo, data de emissão (`dhEmi`, parte da data como emitida), emitente (CNPJ, nome), destinatário (CNPJ/CPF ou nada), itens (descrição, NCM, quantidade como texto, unidade, valor do item em centavos = vProd − vDesc + vFrete + vSeg + vOutro + vIPI + vICMSST + vFCPST), total (vNF), duplicatas, tipos de pagamento, cStat do protocolo. Dinheiro do XML (ponto decimal) → centavos por texto, nunca float.
- **`ItemCategorizer`** (porta no core, `ClaudeItemCategorizer` no `packages/ai`, Haiku, saída estruturada): recebe descrições (+ NCM quando houver) e o catálogo de folhas de um tipo (despesa ou receita), devolve por índice a chave da categoria ou `null`. `null` → "Outras despesas"/"Outras receitas" + `category_to_review` (RF12.R6). Registra `ai_usage`. Categorias sensíveis ficam fora do catálogo enviado (chamada minha: nota e extrato nunca são folha; quem quer folha importa planilha com coluna de categoria).
- **Fornecedor por CNPJ:** `CatalogSupplier` ganha `document`; `resolveSupplierByDocument` (core) procura por documento, depois por nome normalizado (se achado sem documento, grava o CNPJ nele, RF10.CA01), senão cria com origem NOTA_FISCAL.
- **Sinal `amount_to_review`** em `@app/core/contracts` (`Exhaustive`), `FLAG_LABELS` ("Valor a revisar") e CHECK de flags, se houver.

### E14a: XML da NF-e pelo WhatsApp

Fluxo (`handleDocument` ao lado de `handleImage`): baixa → recusa acima de 10 MB → guarda no `MediaStore` e liga à mensagem → `parseXml` → `readNfe` → checagens de empresa → chave repetida responde `duplicateReceiptText` (reuso) → categoriza itens → `planNfeEntries` (core, puro) → `EntryStore.register` com `fiscalDocument` completo → confirmação.

`planNfeEntries` (core): agrupa por categoria com `groupReceiptEntries`; se a soma dos itens ≠ vNF, a diferença vai para o maior grupo e ele ganha `amount_to_review` (o total fica idêntico ao XML, CA01); competência = data de emissão; `paid_on` nulo; forma de pagamento: um único `detPag` com tPag 01/03/04/15/16/17 → forma ativa da empresa desse tipo (`cash, credit, debit, boleto, transfer, pix`) quando há exatamente uma, senão "Não informada".

Checagens (`checkNfeRecipient`, core, puro), com os CNPJs da empresa e das unidades:
- `tpNF` ≠ 1 ou `finNFe` ≠ 1 (entrada própria, devolução, complementar, ajuste) → recusa "esse tipo de nota ainda não é lançado";
- emitente é CNPJ da empresa ou de unidade → recusa "nota de saída" (P18);
- destinatário ausente ou CPF (caso comum da NFC-e, modelo 65) → unidade atual de quem enviou, como a foto (RF14), sem checagem de CNPJ;
- protocolo presente com cStat ∉ {100, 150} → recusa "nota não autorizada";
- destinatário = CNPJ de unidade → essa unidade (se quem enviou não acessa, recusa como RF12.R10);
- destinatário = CNPJ da empresa → unidade atual de quem enviou;
- nenhum CNPJ cadastrado → unidade atual + aviso "cadastre o CNPJ" (decisão 5);
- há CNPJ cadastrado e o destinatário não bate → recusa com aviso (P18).

`fiscal_documents` (migration 0028): `source` ganha `nfe_xml`; colunas novas `issuer_cnpj`, `issued_on`, `total_cents`, `items jsonb`, `installments jsonb`, `file_key`. Itens e duplicatas só do XML (a foto continua na F3-2).

Respostas novas em `messages.ts` com `[PROVISÓRIO – P08]`: confirmação da NF-e (emitente, total, número de itens, grupos), recusas (saída, não autorizada, destinatário, não é NF-e, grande demais), aviso de CNPJ, PDF ("mande o XML"), e, até a E14b/c ligarem, "importação de planilha e extrato pelo WhatsApp chega em breve". Correção por resposta e `desfazer` funcionam como na foto (mesma origem por mensagem).

`pnpm dev:chat`: comando `/documento <caminho>`; `simulate.ts` ganha `kind: "document"` com `filename`.

### E14b: base da importação

**Banco (migration 0029):**
- `imports`: `id, tenant_id, unit_id, kind (spreadsheet_entries | sales_report | bank_statement | nfe_xml), status (analyzing | awaiting_confirmation | importing | completed | failed | undone), source (web | whatsapp), inbound_message_id null, client_request_id null, file_key, file_name, file_sha256, file_size, mapping jsonb null, mapping_source (ai | user) null, row_count, imported_count, duplicate_count, error_count, error_code null, version int, created_by, created_at, confirmed_by/at, completed_at, undone_by/at`. Únicos parciais: `(tenant_id, created_by, client_request_id)` e `(tenant_id, inbound_message_id)`.
- `import_rows`: `id, tenant_id, import_id, position, cells jsonb (texto), occurred_on date null, description, amount_cents bigint null, direction (revenue | expense) null, category_id, payment_method_id, sales_channel_id, supplier_name, orders, paid_on, external_id null, status (ok | duplicate | error), error_code null, decision (import | skip), flags text[]`. Único `(import_id, position)`.
- `entries.import_id` (FK composta), único parcial `(import_id, position)`, CHECK de origem exclusiva estendido (import exclui mensagem e chave de tentativa).
- `fiscal_documents.inbound_message_id` passa a nulo + `import_id`, CHECK "exatamente um".
- RLS, FORCE, fixtures e contagem conforme `tabela-nova.md`.

**Permissão:** ação `import:data`, que já existe em `packages/core/src/permissions/permissions.ts` (dono e gerente, RF35.Obs3; gerente só nas suas unidades). Ver linhas e totais da prévia: quem criou, ou quem vê sensível (dono, gerente com VER_FOLHA); os demais veem só o resumo de contagens. Desfazer: dono; gerente só se a importação não tem lançamento sensível que ele não vê (senão 403 `import_has_restricted`). Chamadas minhas.

**Rotas** (`apps/api/src/http/imports/imports-routes.ts`, guards como a exportação):
- `POST /api/imports?kind=&unitId=&fileName=` com corpo bruto `application/octet-stream` até 10 MB e cabeçalho `X-Client-Request-Id` (`escrita-idempotente.md`); grava o arquivo, cria o lote em `analyzing`, enfileira `analyze-import`.
- `GET /api/imports` (lista, RF35 "Pesquisa"), `GET /api/imports/:id` (resumo, totais por mês e direção calculados no SQL, primeiros 20 problemas e 20 linhas), `GET /api/imports/:id/rows?status=&cursor=`.
- `PATCH /api/imports/:id/mapping` (`mapping`, `hints`, `expectedVersion`) → volta a `analyzing` sem IA.
- `PATCH /api/imports/:id/rows/:position` (`decision`) → só em `awaiting_confirmation`.
- `POST /api/imports/:id/confirm` (`expectedVersion`) → `importing`, enfileira `apply-import`.
- `POST /api/imports/:id/undo` → até 30 dias de `completed_at` (RF35.Obs1).

**Análise (`analyze-import`, fila + DLQ, `novo-worker-pgboss`):** lê o arquivo; XLSX (`infra/xlsx/read-xlsx.ts`: primeira aba, `sharedStrings`, número como texto, data serial do Excel como número, tamanho descompactado conferido antes de inflar) ou CSV (`core/imports/csv.ts`: separador `;`/`,`/tab detectado, aspas RFC 4180, UTF-8 com BOM ou Windows-1252); acima de 5.000 linhas → `failed` com `too_many_rows`; primeira linha não vazia é o cabeçalho. Sem mapeamento do usuário, chama `ColumnMapper` (IA, Haiku: cabeçalho + 5 linhas → coluna de cada campo, regra de direção `by_sign | by_column | all_expense | all_revenue`, ordem da data `dmy | ymd | mdy`, separador decimal). O sistema converte cada linha (`interpretImportRow`, core: data com a ordem dada ou serial do Excel; valor por texto para centavos; erros `invalid_date`, `empty_amount`, `zero_amount`, `invalid_amount`); categoria por nome do catálogo, senão `ItemCategorizer` sobre descrições distintas; receita sem canal → canal padrão da unidade + `channel_to_review`; forma de pagamento por nome, senão "Não informada"; relatório de vendas = só receita, coluna de pedidos (> 0, RF12.R22). Duplicidade (`markDuplicates`, core, multiconjunto): (data, centavos, descrição normalizada) contra os lançamentos ativos da unidade no período do arquivo, no recorte do ator (consulta nova, sem o teto de 2000 do `recent`); duplicada → `decision: skip`. Mesmo `sha256` já importado e não desfeito → aviso no resumo.

**Gravação (`apply-import`):** uma transação; para cada linha `import` sem lançamento: `prepareImportEntry` (core: taxa e líquido como no painel, flags; sem `old_date`; duplicada forçada ganha `possible_duplicate`) → `createEntry` canal `import`, `import_id`, `position` → fornecedores novos na mesma transação; contagens; `completed`. Repetir o job não duplica (único `(import_id, position)`).

**Desfazer:** `softDeleteEntry` em todos os ativos da importação (canal `web`, motivo "Importação desfeita") por `applyChanges`; `undone`; chave de NF-e liberada como no RF14 (lixeira).

**WhatsApp:** planilha/CSV de dono ou gerente → importação `spreadsheet_entries` na unidade atual, `source: whatsapp` → resposta com `${APP_URL}/importacoes/<id>` (`APP_URL` já existe no env; a tela é da F13) [P08]. Lançador → "importação é do dono e do gerente".

**XML pelo painel:** `kind: nfe_xml` no mesmo `POST`, processado **na própria requisição** pelo caso de uso da E14a (`registerNfeXml`), sem fila e sem prévia; responde com o resultado (lançamentos criados ou o código da recusa). Guard próprio: ação nova `fiscal:send_xml` (dono, gerente, lançador, P18), porque o lançador envia XML e não tem `import:data`; lista, detalhe e desfazer continuam com `import:data`. O WhatsApp usa a mesma ação.

### E14c: extrato e conciliação

- **OFX** (`core/imports/ofx.ts`): SGML (1.x) e XML (2.x) por varredura de tags tolerante; blocos `STMTTRN` com `TRNTYPE`, `DTPOSTED`, `TRNAMT` (sinal = direção), `FITID`, `MEMO`/`NAME`; `CHARSET:1252` → Windows-1252. **CSV do banco** usa o mapeamento da E14b.
- **Duplicidade por FITID:** linha com `external_id` igual a uma linha de importação concluída e não desfeita da mesma unidade, cujo lançamento segue ativo → `duplicate`.
- **Conciliação** (`reconcile`, core, puro, migration 0030 com `import_rows.match_entry_id`, `match_kind (exact | near)`, `candidate_entry_ids uuid[]`): candidatos = lançamentos ativos da unidade, no recorte do ator, mesma direção, `coalesce(paid_on, date)` entre a data da linha − 3 dias e a data da linha, sem conciliação anterior; compara com o líquido (receita) ou o valor (despesa). Ordem gulosa: exatos primeiro, depois menor diferença, depois data mais próxima; um lançamento casa uma vez. Um exato → `match_kind: exact`, `decision: skip`. Nenhum exato e um próximo (0 < |dif| ≤ 500 centavos) → `near`, `decision: reconcile`. Dois ou mais → `candidate_entry_ids`, `decision: skip` até a pessoa escolher (`PATCH rows` aceita `{decision: "reconcile", entryId}`). Na gravação, `reconcile` com diferença → `amount_to_review` no lançamento existente (versão nova, canal `import`); nada é criado.
- Linhas de extrato novas: forma "Não informada", categoria pelo `ItemCategorizer`, receita com canal padrão + `channel_to_review`.
- **Desfazer um extrato** também tira o `amount_to_review` que a importação pôs em lançamento conciliado (versão nova, canal `web`, só se o sinal ainda está lá); a conciliação deixa de contar porque só importação `completed` conta como "conciliação anterior".
- **WhatsApp:** OFX → importação `bank_statement`, mesma resposta com link.

### Testes que provam a etapa

- RF31.CA01 (valores idênticos ao XML), CA02 (chave já registrada pela foto → nada lançado), CA04 (anexo `.exe` não é baixado).
- RF35.CA01 (120 linhas, soma igual), CA02 (segunda análise: 120 duplicadas), CA03 (desfeita não soma).
- DD-14: extrato com 1 centavo de diferença → `amount_to_review` no lançamento existente, nada criado.
- Isolamento das tabelas novas (meta-teste); gerente sem VER_FOLHA e lançador nas rotas novas.
- Job de análise e de gravação repetidos não duplicam; desfazer restaura o estado anterior (CA03).
- Evals do `ItemCategorizer` e do `ColumnMapper` com baseline.

## O que fica para quem constrói

Nomes internos de funções auxiliares, ordem exata dos campos nos schemas Zod, textos finais dentro do padrão P08, divisão de arquivos dentro de `core/imports/`.

## Chamadas minhas (para o Luís conferir)

1. Categorias sensíveis fora do catálogo do `ItemCategorizer` (nota e extrato nunca viram folha sozinhos).
2. Diferença entre soma dos itens e vNF vai para o maior grupo, com `amount_to_review`.
3. Forma de pagamento da NF-e só quando há um `detPag` e uma forma ativa do tipo; `paid_on` nulo.
4. Fornecedor achado por nome sem CNPJ recebe o CNPJ da nota (RF10.CA01).
5. Nota sem protocolo é aceita; com protocolo, só cStat 100 e 150.
6. Arquivos de importação no `MediaStore` atual (S3 e retenção na E10).
7. Chave de tentativa no cabeçalho `X-Client-Request-Id` (o corpo é o arquivo).
8. Importação não marca DATA_ANTIGA; duplicada forçada marca POSSIVEL_DUPLICIDADE.
9. Ver linhas da prévia: quem criou ou quem vê sensível; desfazer do gerente bloqueado se houver sensível que ele não vê.
10. Linha ambígua da conciliação fica como "não importar" até a pessoa escolher.
11. Pelo WhatsApp, uma resposta só (no recebimento); sem aviso quando a análise termina.
12. Planilha pelo WhatsApp entra como `spreadsheet_entries`; o tipo muda no painel junto do mapeamento.
13. Desfazer grava com canal `web`.
14. Linhas vazias no fim do arquivo são ignoradas sem contar como erro.
15. Chave de acesso com CNPJ alfanumérico (letras nas posições do CNPJ) aceita na E14a, se a conferência da regra do dígito (NT da SEFAZ) confirmar; senão, recusa com aviso e a F1b-17 continua aberta.
16. Liberar a chave quando todos os lançamentos da nota vão para a lixeira (RF14, "Exclusão") não existe hoje nem na foto: fica como pendência E14-1, fora desta etapa. Desfazer uma importação de XML deixa a chave registrada.
17. NF-e sem destinatário ou com CPF é tratada como a foto (unidade atual, sem checagem); só `tpNF = 1` e `finNFe = 1` são lançadas.
18. XML pelo painel processado na requisição (sem fila) e guardado pela ação nova `fiscal:send_xml` (dono, gerente, lançador), seguindo a proposta da P18.
19. Desfazer extrato tira o `amount_to_review` posto pela importação.
20. Duplicidade e conciliação usam o recorte do ator (regra `sensivel-falha-fechado.md`, item 4): um gerente sem VER_FOLHA que reimporta linhas de folha não as vê marcadas como duplicadas. Aceito: marcar revelaria a existência de salário com aquele valor (dava para sondar salários subindo planilhas). O RF35.CA02 vale para o dono e para quem vê a folha.
21. Valor de planilha com mais de 2 casas (resto de ponto flutuante do Excel, "12.339999999") é arredondado meio-para-cima por texto (RNF13). O `parseBRLInput` não serve (lê "1.234" como milhar e recusa 3 casas): função nova `decimalTextToCents`.
