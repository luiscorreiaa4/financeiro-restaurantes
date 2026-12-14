# F13: roteiro de teste à mão

Roteiro para o Luís. A **parte A** é a F13a (contador) e a **parte B** é a F13b (importações e XML no painel). Critérios: RF36.CA01 a CA04, RF05.R8, DD-51 (parte A); RF35.CA01 a CA03, RF35.Obs5 e Obs8, RF31 (parte B).

## Preparação (parte A)

1. Suba o Docker Desktop.
2. Aplique as migrations (a nova é a 0031: `accounting_office` e `crc` em `users`, e leitura do CNPJ para a lista de empresas): exporte `DATABASE_ADMIN_URL` e rode `pnpm db:migrate`. O comando não lê o `.env`.
3. Dados de exemplo: `pnpm db:seed:dev` (grava também o aceite do aviso de folha da Contadora Demo).
4. Suba `pnpm dev` e, em outro terminal, `pnpm dev:worker` (a exportação roda no worker).
5. Painel em `http://localhost:3000`. Os e-mails (código de acesso e convite) viram arquivos em `apps/api/.dev-mail/` (ou na pasta de `DEV_MAIL_DIR`).

Use duas janelas: uma normal para o **dono** (`dono@demo.dev`) e uma anônima para o **contador**.

## Roteiro

1. **Convite com aviso (CA03).** Como dono do "Restaurante Demo", abra **Configurações > Colaboradores**. Abaixo da lista há a seção **Contador**. Clique em **Convidar contador**, preencha nome e `contador.teste@exemplo.dev`. **Enviar convite** fica desabilitado até marcar "Entendi e quero convidar". Marque e envie: o contador aparece como **Convidado**, com a data do aviso, escritório e CRC "—". Em `.dev-mail/` há o e-mail do convite, citando a folha de pagamento.
2. **Primeira entrada (RF05.R8).** Na janela anônima, entre em `/login` com `contador.teste@exemplo.dev` por código. Com uma empresa só, cai no **dashboard**. Na janela do dono, recarregue: o contador agora está **Ativo**.
3. **Duas empresas (CA01).** Como `dona.dos.dois@demo.dev` (dona das duas empresas), troque para o "Restaurante Demo 2" e convide o mesmo e-mail. Se ela não puder convidar lá, use o dono daquela empresa. Na janela do contador, saia e entre de novo em um navegador sem cookies (ou limpe o cookie `fr_ctx`): ele cai em **/empresas** e vê as duas, e nenhuma outra. O link **Todas as empresas** fica abaixo do seletor.
4. **Busca por CNPJ.** Se alguma empresa tiver CNPJ cadastrado, busque por ele com e sem pontuação; senão, busque por parte do nome sem acento.
5. **Ler e exportar (CA04).** Entre numa empresa: lançamentos aparecem, inclusive os de folha; não há "Novo lançamento", "Lixeira", editar nem excluir. Exporte um CSV e baixe.
6. **Revogar (CA02).** Como dono do "Restaurante Demo", clique em **Revogar acesso** e confirme. Na janela do contador, recarregue: a empresa some, ele **continua logado** e vê a outra. Aparece o aviso de que perdeu o acesso à empresa anterior.
7. **Reativar.** Como dono, clique em **Reativar**: o aviso de folha aparece de novo e o botão só libera com a caixa marcada. O contador volta como **Convidado** e fica **Ativo** quando entrar naquela empresa.
8. **Escritório e CRC.** Na janela do contador, em **Meu perfil**, preencha "Escritório de contabilidade" e "CRC" e salve. Na lista do dono (contador **Ativo**) os dois aparecem. Com o contador convidado ou revogado, mostram "—".
9. **Gerente.** Entre como `gerente@demo.dev`: em Colaboradores, a seção Contador aparece sem e-mail e sem botões.
10. **Troca de e-mail encerra o acesso (DD-51 i).** Como dono, num colaborador com acesso ao painel que esteja logado em outra janela, troque o e-mail e salve. Na janela dele, recarregue: caiu no login. A senha antiga não entra; o código no e-mail novo entra.
11. **Criar outra empresa confere o celular (DD-51 j).** Como `dono@demo.dev`, abra **Criar outra empresa** e preencha com um celular que não seja o da conta: a empresa não é criada e o campo diz "Este celular é diferente do cadastrado na sua conta. Fale com o suporte." Com o celular da conta (o do dono em `DEV_PHONES`, em `packages/db/src/dev-seed.ts`), ela é criada.

**"Pronto quando" do `painel.md`:** o Matheus faz os passos 2 a 6 com as duas empresas.

## Preparação (parte B)

A mesma da parte A (Docker, migrations até a 0031, `pnpm db:seed:dev`, `pnpm dev` e `pnpm dev:worker`: a análise e a gravação rodam no worker). Painel em `http://localhost:3000`. Usuários de exemplo: `dono@demo.dev`, `gerente@demo.dev` e `atendente@demo.dev` (lançador).

Arquivos de teste que você precisa ter à mão:

- Uma **planilha XLSX de 120 linhas** com cabeçalho `Data;Descrição;Valor` (valores negativos são despesa). Se preferir gerar um CSV e salvar como XLSX no Excel:

```powershell
$linhas = @("Data;Descrição;Valor") + (1..120 | ForEach-Object { "{0:dd/MM/yyyy};Compra de teste {1};-{2},{3:00}" -f (Get-Date "2026-12-01").AddDays($_ % 28), $_, (10 + $_), ($_ % 100) })
$linhas | Set-Content -Encoding utf8 vendas-120.csv
```

- Um **CSV com cabeçalho estranho** (por exemplo `Dt;Hist;Vlr`, ou com linhas de título antes do cabeçalho).
- Um **extrato OFX** do seu banco de teste, em que um lançamento já existente no painel tenha **1 centavo de diferença** do valor do extrato.
- Um **XML de NF-e de compra** emitida para o CNPJ da empresa de teste.
- Um arquivo qualquer **maior que 10 MB**.

## Roteiro (parte B)

1. **Planilha de 120 linhas (RF35.CA01).** Como dono, abra **Importações > Nova importação**, tipo **Planilha de lançamentos**, escolha a planilha e **Enviar**. A página do lote mostra "Analisando o arquivo…" e, em segundos, a prévia: totais por mês e direção, problemas e as linhas (50 por página, "Carregar mais"). Confira que o total da prévia é a soma da sua planilha. Clique em **Confirmar importação**: "Gravando os lançamentos…" e depois **Concluída**. Em **Lançamentos** (link "Ver lançamentos importados") a soma é a mesma da prévia.
2. **A mesma planilha de novo (CA02).** Envie o mesmo arquivo: a página avisa que ele já foi importado (com data) e as 120 linhas vêm como **Duplicada** e "Não importar". Marque uma delas como **Importar** e veja o botão mudar; não confirme.
3. **Desfazer (CA03).** Volte ao primeiro lote (**Importações**), clique em **Desfazer importação**: o diálogo mostra a quantidade e a data-limite (30 dias). Confirme: o lote vira **Desfeita** e os lançamentos somem de **Lançamentos** e do dashboard (estão na lixeira).
4. **Mapeamento à mão.** Envie o CSV de cabeçalho estranho. Se a IA não achar as colunas, a seção **Mapeamento das colunas** abre destacada ("Indique as colunas do arquivo para continuar"). Escolha as colunas de data, descrição e valor, **Aplicar mapeamento**: o lote volta a "Analisando" e depois à prévia. O cabeçalho e as linhas de amostra aparecem como texto, nunca interpretados.
5. **Extrato e conciliação (DD-14).** Envie o OFX (tipo **Extrato bancário**). A linha com 1 centavo de diferença mostra **Conciliar com** o lançamento existente (descrição, valor e data). Clique em **Conciliar** e confirme: o lançamento ganha o sinal **Valor a revisar**. Linha com mesmo valor já lançado mostra **Já lançado**; linha com mais de um candidato oferece **Conciliar com este** em cada um.
6. **XML como lançador.** Entre como `atendente@demo.dev`. Em **Lançamentos**, **Enviar nota (XML)**, escolha o XML e **Enviar**: aparece "Nota registrada: N lançamentos criados" (e, se a empresa não tem CNPJ, o aviso para cadastrá-lo). Envie o **mesmo XML** de novo: "Esta nota já foi registrada em DD/MM/AAAA HH:mm por <nome>." O menu do lançador não tem **Importações**.
7. **Link do WhatsApp.** Com `pnpm dev:chat`, mande `/documento planilha.xlsx` como dono e abra o link `/importacoes/<id>` que o chat devolve: a página do lote abre direto. Aberto em **outra empresa**, mostra "Importação não encontrada nesta empresa. Troque de empresa no seletor e tente de novo."
8. **Arquivo de 11 MB.** Em **Nova importação**, escolha o arquivo grande: "O arquivo passa de 10 MB." sem enviar nada.
9. **Visão restrita (RF35.Obs8).** Como dono, importe uma planilha com coluna de categoria "Salários" e confirme. Como `gerente@demo.dev` sem VER_FOLHA, abra o lote: só situação, contagens e quem enviou, sem mapeamento, linhas nem "Confirmar"; **Desfazer importação** mostra o texto de que só quem vê a folha desfaz.

## Verificação automática

Parte A, em 10/12/2026:

- `pnpm typecheck`, `pnpm lint` (907 arquivos) e `pnpm test` (raiz): verdes. core 1562, api 637, web 635 (unitários).
- `pnpm test:int`: db 768, api 1393.
- E2E com `CI=true`: a suíte completa teve 494 aprovados e 1 falha (dois "Carregando…" em colaboradores), corrigida; as specs afetadas (`routes`, `settings-members`, `accountant`, `mobile-review`) passaram depois (316 aprovados, 6 pulados).
- Depois da correção do celular em "Criar outra empresa" (DD-51 j): `pnpm typecheck`, `pnpm lint`, `pnpm test` e `pnpm test:int` verdes; E2E das specs tocadas (`signup`, `routes`, `fake-api-restrito`, `context`) com 286 aprovados e 2 pulados.

Parte B, em 14/12/2026:

- `pnpm typecheck`, `pnpm lint` (954 arquivos) e `pnpm test` (raiz): verdes. web 768 (unitários, 101 arquivos); core, api (638), ai, whatsapp e db sem mudança.
- `pnpm test:int`: db 772, api 1396 (nada de banco ou API foi tocado na F13b).
- E2E com `CI=true`: a suíte completa teve 538 aprovados, 23 pulados e 5 falhas (o item "Importações" no menu por papel de `context.spec.ts`, em dois projetos, e uma leitura de altura em `mobile-review.spec.ts` que falhava depois de `imports.spec.ts`); corrigidas, `context` e `mobile-review` passaram nos dois projetos (79 aprovados, 5 pulados). `imports.spec.ts`: 9 de 9 no Desktop Chrome e 9 de 9 no Mobile Chrome.
- O E2E prova que um arquivo de 10 MiB + 1 byte, enviado sem passar pela tela, chega inteiro à API (o limite do proxy do Next em 12 MB funciona; o plano B do Route Handler não foi preciso).
