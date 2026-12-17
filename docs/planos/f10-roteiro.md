# F10: roteiro de teste à mão

Roteiro para o Luís. A **parte A** é a F10a (acesso da equipe, contas, custo de IA, saúde e alertas). A **parte B** é a F10b (ações de suporte e acesso autorizado pelo dono). A **parte C** é a F10c (código de indicação no cadastro e aviso de 80% da cota de consultas). Critérios: RF38.Obs1, RF38.R1 e R2, RF38.CA01 e CA03, RF21.R4, RNF08.CA01 (DD-54).

## Preparação (parte A)

No computador do Luís, os passos 2 e 4 já foram feitos em 16/12/2026; falta o `INTERNAL_STAFF_EMAILS` do passo 3. Repita tudo só em outro banco.

1. Suba o Docker Desktop.
2. No banco de desenvolvimento que já existe, o papel novo precisa de senha. Aplique as migrations (a nova é a 0033). O `db:migrate` não lê o `.env`:

   ```powershell
   $env:DATABASE_ADMIN_URL = "postgres://postgres:postgres@localhost:5434/app"
   ```

   ```powershell
   pnpm db:migrate
   ```

   ```powershell
   docker compose exec postgres psql -U postgres -d app -c "ALTER ROLE app_internal LOGIN PASSWORD 'app_internal';"
   ```

3. No `.env`, acrescente (os valores de desenvolvimento estão no `.env.example`):
   - `DATABASE_INTERNAL_URL`
   - `INTERNAL_STAFF_EMAILS` com o seu e-mail de equipe (vários separados por vírgula)

   Também precisam estar lá `DATABASE_AUTH_URL` e `AUTH_SECRET`, que o login já usa. Sem `DATABASE_INTERNAL_URL`, `/interno` mostra "Registro não encontrado.".
4. Dados de exemplo, se o banco estiver vazio: `pnpm db:seed:dev`.
5. Suba `pnpm dev` e, em outro terminal, `pnpm dev:worker`. Depois de mudar `INTERNAL_STAFF_EMAILS`, reinicie os dois.
6. Tenha um app autenticador no celular (Google Authenticator, Microsoft Authenticator, 1Password, Bitwarden).

## Roteiro

Use um e-mail de equipe que **não** seja de nenhum restaurante. Se o e-mail já estiver num colaborador de algum restaurante, o convite avisa: confirme que o vínculo é seu antes de usar, porque o dono daquele restaurante pode trocar o e-mail da conta.

1. **Convite.** Rode, com o e-mail que está na lista:

   ```powershell
   pnpm internal:invite voce@exemplo.com "Seu Nome"
   ```

   O link de definir senha aparece como arquivo em `apps/api/.dev-mail/`. Um e-mail fora da lista é recusado.
2. **Definir a senha.** Abra o link e defina a senha.
3. **Ativar o segundo fator.** Entre em `/login` com a senha. Você cai em `/interno`, que pede a verificação em duas etapas. Clique em **Ativar agora**, confirme a senha, leia o QR com o app, digite o código e **guarde os códigos de reserva** (eles aparecem uma vez só; não recarregue a página antes de guardar). Ative logo depois do convite: até ali, quem tiver acesso ao e-mail pode ativar no seu lugar.
4. **Login em dois passos.** Saia e entre com senha: pede o código do app. Teste um código errado e um código de reserva.
5. **Login por código barrado.** Saia e entre pelo **código no e-mail**: `/interno` mostra "Entre com senha e app autenticador", sem menu e sem dados.
6. **Fora da lista.** Entre como `dono@demo.dev` e abra `/interno`: "página não encontrada".
7. **Contas.** Busque por parte do nome, por CNPJ e pelo final do celular do dono. Abra uma conta: unidades e pessoas, sem lançamentos.
8. **Custos.** Gere mensagens com `pnpm dev:chat` (a IA real gasta crédito; sem `ANTHROPIC_API_KEY` o custo fica zerado). Em **Custos**, o mês mostra o custo por restaurante; uma empresa sem mensagem mostra "—" na média.
9. **Saúde.** Uma mensagem que falha aparece com horário, tipo, empresa e código, sem o texto.
10. **Alertas.** O alerta sai quando o custo do mês passa de US$ 5, ou quando a média passa de US$ 0,015 com 30 mensagens ou mais (P20). Para testar sem gastar, grave um registro de custo alto e mande uma mensagem pelo `dev:chat`:

    ```powershell
    docker compose exec postgres psql -U postgres -d app -c "insert into ai_usage (id, tenant_id, provider, model, cost_usd_micros) select gen_random_uuid(), id, 'anthropic', 'teste', 6000000 from tenants where name = 'Restaurante Demo' limit 1;"
    ```

    Confira o alerta em **Alertas**, a marca na lista de contas e o e-mail em `apps/api/.dev-mail/`. Uma segunda mensagem no mesmo mês não repete o alerta.
11. **Equipe com restaurante** (opcional). Coloque o e-mail de um dono na lista: ele segue no painel normal e o menu ganha **Painel interno**.

**Perdeu o app autenticador?** Rode o script (F10b); ele apaga o segredo e os códigos de reserva, desliga a marca, encerra todas as sessões da pessoa e grava a trilha interna. A senha não muda: a pessoa entra com ela e ativa de novo em `/interno/ativar`.

```powershell
pnpm internal:reset-2fa voce@exemplo.com
```

**"Pronto quando" do `painel.md`:** o custo de IA por restaurante no mês e o motivo de cada mensagem que falhou aparecem sem o conteúdo (passos 8 e 9).

## Preparação (parte B)

1. Aplique a migration 0034. O `db:migrate` não lê o `.env`:

   ```powershell
   $env:DATABASE_ADMIN_URL = "postgres://postgres:postgres@localhost:5434/app"
   ```

   ```powershell
   pnpm db:migrate
   ```

2. O convite e o script de zerar o segundo fator agora gravam a trilha interna e precisam de `DATABASE_INTERNAL_URL` no `.env` (já é a mesma da parte A).
3. Reinicie `pnpm dev` e `pnpm dev:worker`. Tenha duas janelas do navegador (ou uma normal e uma anônima): uma entra como **dono** de um restaurante de exemplo (`dono@demo.dev`) e a outra como **equipe** (senha e app autenticador, como na parte A).

## Roteiro (parte B)

12. **Limites.** Na equipe, abra uma conta em `/interno` e, em **Limites**, digite `0,01` no limite mensal e salve ("Limites salvos."). Mande uma mensagem pelo `pnpm dev:chat` para essa empresa: o alerta de custo do mês sai (e **não** bloqueia nada: a mensagem continua sendo registrada). Clique em **Voltar ao padrão** e confira que os campos voltam a mostrar "Padrão: US$ 5,00". Digite `-1` ou texto: aparece o motivo e nada é enviado. Em **Consultas por mês**, digite `2`: a 3ª consulta pelo WhatsApp do mês é recusada com o aviso de cota.
13. **Estender o teste.** Em **Estender o teste**, acrescente 30 dias: o "Fim do teste" da conta anda 30 dias (a situação da conta não muda). Fora de 1 a 90 é recusado.
14. **Reprocessar.** Provoque uma falha (por exemplo, pare o worker no meio de um áudio, ou rode uma mensagem com a IA indisponível) até a mensagem aparecer em **Saúde**. Clique em **Reprocessar**: a mensagem volta para a fila e some da lista de falhas quando processa. Se ela já tiver gerado lançamentos, o botão responde "Esta mensagem já gerou lançamentos e não pode ser reprocessada." e nada muda.
15. **Acesso do suporte, pelo dono.** Na janela do dono, abra **Configurações > Acesso do suporte**. Sem autorização, o texto explica o que a equipe vê (lançamentos e totais, nunca folha, nunca o texto, o áudio ou a foto das mensagens), por quanto tempo (24 horas) e que dá para revogar. Clique em **Autorizar por 24 horas**: aparece "Autorizado até …". Um gerente do mesmo restaurante **não** vê o cartão no índice.
16. **Leitura pela equipe, com motivo.** Na janela da equipe, abra a conta do restaurante e clique em **Ver lançamentos**. Sem motivo a tela pede o motivo. Escreva um motivo e veja os lançamentos do mês com os **totais do servidor** (receitas e despesas do mês inteiro). Lançamentos de **folha de pagamento** (categoria sensível) e da **lixeira** não aparecem, nem nos totais. Se houver mais de uma página, **Carregar mais** registra mais um acesso.
17. **O dono vê o acesso.** De volta à janela do dono, atualize **Acesso do suporte**: a lista mostra o nome da pessoa da equipe, o mês e o motivo de cada leitura. Clique em **Revogar**: a lista de autorização some. Na equipe, **Ver lançamentos** agora responde "O dono não autorizou o acesso ou a autorização venceu." e nada é lido.
18. **Troca do e-mail do dono.** Na conta, em **Trocar o e-mail do dono**, escolha o dono, digite o e-mail novo, escolha como a identidade foi confirmada e anote. **Enviar código ao e-mail novo**: o código (6 números) aparece como arquivo em `apps/api/.dev-mail/`. Digite um código errado: "Código incorreto." (3 erros e o pedido morre). Digite o certo: o dono é desconectado em todos os aparelhos (a senha continua valendo), e os **dois** endereços recebem um aviso (arquivos em `.dev-mail`). Um e-mail que já é de outro usuário é recusado sem dizer de quem.
19. **Trilha interna.** Cada ação acima (limites, estender, reprocessar, troca de e-mail, leitura de lançamentos, convite, zerar o segundo fator) aparece na tabela `internal_audit`, sem o motivo, sem e-mail e sem código:

    ```powershell
    docker compose exec postgres psql -U postgres -d app -c "select action, tenant_id, target, metadata, created_at from internal_audit order by created_at desc limit 20;"
    ```

**"Pronto quando" da F10b:** a equipe só lê lançamentos de um restaurante com a autorização vigente do dono (passos 15 a 17) e nunca vê folha; limites, teste, reprocessar e troca de e-mail funcionam e deixam trilha (passos 12 a 14, 18 e 19).

## Preparação (parte C)

1. Aplique a migration 0035 (`referral_codes` e `tenants.referral_code_id`). O `db:migrate` não lê o `.env`:

   ```powershell
   $env:DATABASE_ADMIN_URL = "postgres://postgres:postgres@localhost:5434/app"
   ```

   ```powershell
   pnpm db:migrate
   ```

2. Reinicie `pnpm dev` e `pnpm dev:worker`. Tenha a janela da **equipe** (senha e app autenticador, como na parte A) e uma janela anônima para o cadastro de um restaurante novo. Para a faixa de cota, use o dono de exemplo (`dono@demo.dev`) e um gerente do mesmo restaurante.

## Roteiro (parte C)

20. **Cadastrar um código.** Na equipe, abra **Indicações** (`/interno/indicacoes`). Em **Novo código**, digite ` contabilx ` (minúsculas e espaços), nome `Contabilidade X`, tipo **Contador**, e clique em **Cadastrar código**: aparece "Código cadastrado." e a lista mostra `CONTABILX`, **Ativo**, com **Contas que vieram: 0**. Cadastre o mesmo código de novo: "Este código de indicação já está cadastrado." Digite `ab`: o motivo aparece e nada é enviado.
21. **Cadastro com código.** Na janela anônima, abra `/cadastro`, confirme o e-mail e preencha o formulário. No campo **Código de indicação (opcional)** digite `contabilx` e conclua. O restaurante nasce normalmente. Na equipe, atualize **Indicações**: `CONTABILX` mostra **1** conta. Para ver qual conta veio:

    ```powershell
    docker compose exec postgres psql -U postgres -d app -c "select t.name, r.code from tenants t join referral_codes r on r.id = t.referral_code_id;"
    ```

22. **Código que não existe, ou inativo.** Faça outro cadastro com o código `NAOEXISTE`: o campo fica marcado com "Código não encontrado. Confira ou apague o campo para continuar." e **nada é criado**. Apague o campo e envie de novo: o cadastro conclui (o e-mail não precisa ser confirmado outra vez). Na equipe, clique em **Desativar** em `CONTABILX` e repita o cadastro com ele: a **mesma** mensagem, sem dizer que o código existe mas está desligado. **Ativar** de novo o reabilita. As contas que já vieram continuam contadas.
23. **Criar outra empresa não pergunta o código.** Com um usuário que já tem login, abra `/nova-empresa`: o campo de indicação não existe.
24. **Aviso de 80% da cota.** Na equipe, abra a conta do restaurante de exemplo e, em **Limites > Consultas por mês**, digite `5` e salve. Como dono, faça 4 perguntas de relatório pelo `pnpm dev:chat` (por exemplo, "quanto vendi hoje?"). Abra o **Dashboard**: aparece a faixa "Você usou 4 de 5 consultas pelo WhatsApp neste mês. No painel não há limite." Com 3 consultas a faixa não aparece. Entre como **gerente** do mesmo restaurante: a faixa não aparece e a rota `/api/usage/queries` responde 403. Em **Limites**, clique em **Voltar ao padrão** para devolver a cota de 300.

**"Pronto quando" da F10c:** a equipe cadastra códigos e vê quantas contas vieram por cada um (passos 20 e 21); o cadastro recusa código inexistente ou inativo sem criar nada e segue sem o campo (passo 22); só o dono vê o aviso de 80% da cota (passo 24).
