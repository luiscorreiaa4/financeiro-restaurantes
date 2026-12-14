# F13: roteiro de teste à mão

Roteiro para o Luís. A **parte A** é a F13a (contador). A parte B (importações e XML no painel) entra quando a F13b for feita. Critérios: RF36.CA01 a CA04, RF05.R8, DD-51.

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

## Verificação automática

Parte A, em 10/12/2026:

- `pnpm typecheck`, `pnpm lint` (907 arquivos) e `pnpm test` (raiz): verdes. core 1562, api 637, web 635 (unitários).
- `pnpm test:int`: db 768, api 1393.
- E2E com `CI=true`: a suíte completa teve 494 aprovados e 1 falha (dois "Carregando…" em colaboradores), corrigida; as specs afetadas (`routes`, `settings-members`, `accountant`, `mobile-review`) passaram depois (316 aprovados, 6 pulados).
- Depois da correção do celular em "Criar outra empresa" (DD-51 j): `pnpm typecheck`, `pnpm lint`, `pnpm test` e `pnpm test:int` verdes; E2E das specs tocadas (`signup`, `routes`, `fake-api-restrito`, `context`) com 286 aprovados e 2 pulados.
