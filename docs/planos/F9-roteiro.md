# F9: roteiro de teste à mão

Roteiro para o Luís: assinatura, plano, período de teste e encerramento da conta. Critérios: RF37.CA01 a CA04, RF01.R15 e R16, RF29 (conteúdo COMPLETO) e DD-55. Fica para o fim do desenvolvimento e não bloqueia a etapa.

São dois ambientes, porque o de desenvolvimento não tem tudo:

- **Parte A · Sistema de verdade** (banco de desenvolvimento, worker e chat): fim do teste, WhatsApp bloqueado, volta da escrita e pacote integral.
- **Parte B · Painel com a API falsa**: contratar, pagar, reduzir o plano, D90 e dono sem unidade. O catálogo real não tem preços (`[PROVISÓRIO – P03]`), então no sistema de verdade a página de assinatura não oferece plano à venda, e não há provedor que confirme pagamento.

Use só dados fictícios. **Nunca** faça o encerramento (D91) no banco de desenvolvimento: ele apaga a empresa. Essa parte está coberta pelos testes automáticos (parte C).

## Preparação (parte A)

1. Suba o Docker Desktop.
2. Aplique as migrations da F9 (0036, 0037 e 0038). O `db:migrate` não lê o `.env`:

   ```powershell
   $env:DATABASE_ADMIN_URL = "postgres://postgres:postgres@localhost:5434/app"
   ```

   ```powershell
   pnpm db:migrate
   ```

3. Dados de exemplo: `pnpm db:seed:dev`. O Restaurante Demo começa em teste, com 14 dias.
4. Em três terminais: `pnpm dev`, `pnpm dev:worker` e `pnpm dev:chat`. O worker mostra "reconciliação de assinaturas em simulação".
5. Painel em `http://localhost:3000`. Contas: `dono@demo.dev`, `gerente@demo.dev`, `atendente@demo.dev`, `contadora@demo.dev` e `dona.dos.dois@demo.dev` (dona das duas empresas). O código de acesso vira arquivo em `apps/api/.dev-mail/`.

## Roteiro (parte A)

1. **Antes de vencer.** No chat, como dono, mande `paguei 43,90 de hortifruti no pix`. Há um lançamento e uma confirmação.
2. **Vencer o teste.** O relógio é o do computador, então adiante o fim do teste da empresa de exemplo:

   ```powershell
   docker compose exec postgres psql -U postgres -d app -c "update tenants set trial_ends_at = now() - interval '1 minute' where name = 'Restaurante Demo';"
   ```

3. **Mensagem bloqueada (CA01, E14b-7).** Mande `paguei 18,70 de gás no pix`. A resposta é "O período de teste terminou. Peça ao responsável para escolher um plano." Em **Lançamentos** não entrou nada.
4. **Arquivos bloqueados.** Mande um áudio, uma foto, um XML e uma planilha (`/audio`, `/foto`, `/documento`). Nenhum vira lançamento nem importação; no áudio, a resposta orienta a mandar a consulta por texto.
5. **Consultar continua.** Mande `quanto gastei com hortifruti este mês?`. A resposta vem, com o mesmo valor do painel.
6. **Painel em somente leitura.** Como dono, a faixa "Conta em modo somente leitura" aparece em todas as telas, com o link **Ver assinatura**. Não há "Novo lançamento" nem "Nova importação"; em **Importações**, um lote antigo abre sem mapear, confirmar ou desfazer. **Exportar** funciona.
7. **Assinatura (Obs1).** Em **Configurações > Assinatura**: "Período de teste encerrado", faturas vazias e nenhum plano à venda (P03). Entre como gerente, atendente e contadora: o cartão não aparece, e `/configuracoes/assinatura` não abre.
8. **Voltar a escrever sem recuperar o que foi bloqueado (Obs3).** Pelo painel interno (parte B do [`f10-roteiro.md`](f10-roteiro.md)), estenda o teste em 30 dias. Mande `paguei 25 de gelo no pix`: grava. As mensagens dos passos 3 e 4 **não** viram lançamento.
9. **Pacote integral (Obs4).** Como dono, na página de assinatura, em **Exportação completa dos dados**, peça o pacote. Em alguns segundos as partes aparecem para baixar. Confira que o ZIP tem todos os lançamentos, inclusive de meses antigos, da lixeira e da unidade inativa.

**Não cancele uma empresa de exemplo aqui.** O cancelamento vale na hora, mas a reversão só vale quando o provedor confirma, e em desenvolvimento ninguém confirma: a empresa ficaria cancelada. Cancelar e reverter estão na parte B.

## Preparação (parte B)

Dois terminais, com as portas 3100 e 4010 livres e o `pnpm dev` parado (os dois usam a mesma pasta do Next):

```powershell
pnpm --filter @app/web exec node e2e/fake-api.mjs
```

```powershell
$env:API_URL = "http://localhost:4010"; pnpm --filter @app/web exec next dev -p 3100
```

Abra `http://localhost:3100/login` e, no console do navegador (F12), entre como a persona e recarregue. Troque o nome da persona (`vencida`) conforme o passo:

```js
document.cookie = "better-auth.session_token=sessao-falsa-assinatura-vencida-" + crypto.randomUUID() + "; path=/";
document.cookie = "fr_ctx=0190a000-0000-7000-8000-000000000001.all; path=/";
```

O que acontece fora da tela (a cobrança confirma, D90 passa) vem do servidor falso. No PowerShell, com o valor do cookie da sessão:

```powershell
curl.exe -X POST http://localhost:4010/__subscription/confirm -H "content-type: application/json" -H "cookie: better-auth.session_token=COLE_AQUI" -d "{}"
```

## Roteiro (parte B)

Faça no computador e no celular (ou a 360 px).

10. **Contratar com o teste vencido ("Pronto quando").** Persona `vencida`, em `/configuracoes/assinatura`. **Cotar plano Essencial** mostra o total calculado pelo servidor; **Contratar plano** deixa "Solicitação registrada e em processamento." e a conta **continua** em somente leitura. Rode `confirm` e recarregue: plano Essencial, "Em dia", a faixa some e **Nova importação** volta.
11. **Pagamento pendente e atrasado (R3).** Persona `pendente`: aviso ao dono e a conta segue escrevendo. Persona `atraso`: somente leitura; **Regularizar cobrança**, `confirm`, e volta a escrever.
12. **Redução com excedente (CA04).** Persona `contrato`: peça o plano menor. A tela recusa e diz quantas unidades precisam ser inativadas, sem citar nomes, e o plano não muda. Persona `reducao`: a redução agendada aparece com a data.
13. **Cancelar e reverter.** Persona `contrato`: cancele com motivo e confira a faixa dos 90 dias, que aparece na hora. Reverta: a conta **continua** cancelada até você rodar `confirm`.
14. **D90 e D91 (R6).** Persona `d91-pronta`: `/` leva à assinatura, sem plano, valor ou fatura; dá para baixar a entrega e reverter. `d91-preparo` mostra a entrega em preparo e `d91-reversao`, só a reversão.
15. **Dono sem unidade.** Persona `sem-unidade`, sem o cookie `fr_ctx`, em `/acesso-restrito`: Orion e Cedro, cada uma com a sua assinatura e o seu pacote (CA03: a Cedro está cancelada e ainda exporta). Persona `com-orion`, em `/empresas`: só a Orion aparece ali, e abrir a assinatura dela não troca a empresa da sessão.
16. **Duas abas.** Com um diálogo de cancelamento aberto e texto digitado, troque de empresa em outra aba (persona `dono-gerente`) e volte: o texto fica, e o comando não vai para a empresa errada.

## Só nos testes automáticos (parte C)

Encerrar de verdade precisa de banco descartável e de relógio controlado:

- **CA02**, eliminação com registro, empresa vizinha intacta, falha no meio e nova tentativa: `packages/db/test/account-closure.int.test.ts` e `apps/api/test/subscription-closure.int.test.ts`.
- **Entrega automática em D84** e sete dias de janela por dono: `apps/api/test/subscription-export.int.test.ts`.
- **Última vaga disputada, cobrança repetida, eventos fora de ordem**: `subscription-panel.int.test.ts` e `subscription-billing.int.test.ts`.

## Verificação automática

Em 26/12/2026, sobre a versão final da etapa:

- `pnpm typecheck` (7 pacotes) e `pnpm lint` (1.187 arquivos): verdes.
- `pnpm test`: 4.103 (core 1.864, web 1.222, API 754, IA 159, WhatsApp 59, banco 30, config 15).
- `pnpm test:int`: 3.903 (banco 1.250, API 2.653), um pacote de cada vez (`--concurrency=1`). Junto do E2E a máquina não dá conta e os testes estouram o tempo.
- E2E completo com `CI=true`, sem novas tentativas: 875 passaram, 23 pulados pelos `skip` que já existiam e nenhuma falha.
- "Pronto quando": `apps/api/test/subscription-inbound.int.test.ts` (conta vencida não lança; contratada, só a mensagem nova vira lançamento) e `apps/web/e2e/subscription.spec.ts` (contrata com o teste vencido e a escrita volta na confirmação).
