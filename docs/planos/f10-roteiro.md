# F10: roteiro de teste à mão

Roteiro para o Luís. A **parte A** é a F10a (acesso da equipe, contas, custo de IA, saúde e alertas). As partes B e C entram com a F10b e a F10c. Critérios: RF38.Obs1, RF38.R1 e R2, RF38.CA01 e CA03, RF21.R4, RNF08.CA01 (DD-54).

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

**Perdeu o app autenticador?** Ainda não há script. No banco de desenvolvimento, é preciso apagar a linha em `two_factors`, pôr `users.two_factor_enabled = false` e apagar as sessões do usuário; só apagar a linha deixa a ativação recusada.

**"Pronto quando" do `painel.md`:** o custo de IA por restaurante no mês e o motivo de cada mensagem que falhou aparecem sem o conteúdo (passos 8 e 9).
