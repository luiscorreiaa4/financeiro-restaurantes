# F12: roteiro de teste à mão

Roteiro para o Luís (depois de terminar o desenvolvimento; não bloqueia a etapa). Cobre a DRE na tela (RF28, F12a) e o imposto estimado (RF39, F12b). Critérios: RF28.CA01 a CA03, RF39.CA01 a CA04, RF27.CA08, DD-52.

## Preparação

1. Suba o Docker Desktop.
2. Aplique as migrations (a nova é a 0032: só INSERT das regras provisórias em `tax_rules`): exporte `DATABASE_ADMIN_URL` e rode `pnpm db:migrate`. O comando não lê o `.env`.
3. Dados de exemplo: `pnpm db:seed:dev` (restaurantes e usuários `dono@demo.dev`, `gerente@demo.dev`, `atendente@demo.dev` e a Contadora Demo).
4. Suba `pnpm dev` e, em outro terminal, `pnpm dev:worker` (a exportação roda no worker).
5. Painel em `http://localhost:3000`. Lance algumas receitas e despesas no mês corrente (pelo painel ou por `pnpm dev:chat`) em pelo menos dois canais de venda e duas categorias, uma delas de **Pessoal**.

Use duas janelas: uma normal para o **dono** e uma anônima para o **gerente**.

## Parte A: DRE na tela

1. **Abrir.** Como dono, abra **DRE** no menu. A tela mostra o mês corrente, o aviso "Relatório gerencial, sem valor fiscal." e as linhas na ordem: Receita bruta (por canal), Deduções (com "Taxas sobre as vendas"), Receita líquida, CMV, Lucro bruto, Pessoal, Ocupação, Utilidades, Operacionais, Marketing, Financeiras, Resultado operacional, Investimentos do mês e as recorrentes sem lançamento.
2. **Resultado igual ao do dashboard (RF28.CA01).** Abra o **Dashboard** no mesmo mês inteiro: o **Resultado** tem o mesmo valor do "Resultado operacional" da DRE. Repita com o gerente.
3. **Grupos e Categorias.** Alterne para **Categorias**: as sublinhas por categoria aparecem e a URL ganha `detail=categories`. Volte para Grupos.
4. **Mês anterior.** Troque o mês: a coluna "Mês anterior" e a variação mudam. Escolha um mês sem lançamentos: aparece o aviso de vazio e nenhum percentual.
5. **Recorrentes sem lançamento.** Se alguma categoria tinha lançamento nos três meses anteriores e nenhum neste mês, ela aparece em "Sem lançamento este mês".
6. **Gerente sem VER_FOLHA.** Na janela anônima, entre como `gerente@demo.dev` e abra a DRE (e **Categorias**): **Pessoal (restrito)** mostra o valor, sem nenhum nome de categoria de folha. O Resultado continua igual ao do dashboard dele.
7. **Lançador.** Entre como `atendente@demo.dev`: o menu não tem **DRE** e o endereço `/dre` mostra "Você não tem acesso a esta página".
8. **Celular.** Em 360 px de largura a DRE vira cartões, sem rolagem horizontal.

## Parte B: imposto estimado

9. **Desligado por padrão (RF39.CA01, RF27.CA08).** Como dono, antes de ligar nada: o dashboard e a DRE não têm cartão nem linha de imposto estimado.
10. **Só o dono configura.** Em **Configurações** há o cartão **Imposto estimado**. Como gerente ou atendente, o cartão não aparece e `/configuracoes/imposto` mostra acesso negado.
11. **Simples sem os dados (RF39.CA04).** Em **Configurações > Imposto estimado**, escolha **Simples Nacional** e ligue **Calcular o imposto estimado** sem informar a receita dos 12 meses (com a empresa nova, o histórico é incompleto): ao salvar, a mensagem lista "Receita dos últimos 12 meses (RBT12)" e nada é gravado. O aviso "Estimativa gerencial. Não substitui a apuração do contador." fica sempre visível.
12. **Ligar o Simples (RF39.CA02).** Informe um RBT12 (por exemplo R$ 240.000,00) e salve. No **Dashboard** aparece o cartão **Imposto estimado** com o valor, o percentual da receita, "RBT12 informado pelo dono" e o aviso. Na **DRE** aparece "Impostos sobre faturamento (estimado)" logo abaixo das Deduções, com "informativo", e o **Resultado não muda**.
13. **Conferir o cálculo à mão.** Em uma planilha, com RBT12 de R$ 240.000 (faixa de 7,30% e parcela de R$ 5.940), a alíquota efetiva é (240.000 × 7,30% − 5.940) ÷ 240.000 = 4,825%. Multiplique pela receita bruta do mês: tem de bater com o cartão, em centavos. (Os valores das regras são provisórios, P16: ver os comentários da migration 0032.)
14. **Trocar o regime.** Escolha **Lucro Presumido** a partir do mês seguinte e salve. O mês corrente continua com o Simples e o mês seguinte usa o Presumido (PIS, COFINS, IRPJ e CSLL como sublinhas na DRE).
15. **Mês sem regra.** Escolha **MEI** e abra a DRE de um mês de 2027: aparece "Sem regra de cálculo para 01/2027", sem valor (traço), nunca zero. O MEI de 2026 mostra o DAS fixo.
16. **Gerente.** Como gerente, a DRE e o cartão mostram a estimativa sobre a receita das unidades dele. Nenhum valor de RBT12 aparece, só a origem ("calculado pelo histórico" ou "informado").
17. **Exportação (RF39.R6).** Em **Exportações**, gere um **XLSX** do período: a planilha tem a aba **Imposto estimado**, com o aviso na primeira linha, uma linha por mês e as colunas Mês, Regime, componentes, Total estimado, Imposto lançado e Situação. O **CSV** não muda.
18. **Desligar.** Em Configurações, desmarque **Calcular o imposto estimado** e salve: o cartão e a linha da DRE somem, e um XLSX novo não tem a aba.
19. **Auditoria.** Cada mudança de regime, parâmetro ou liga e desliga fica registrada (quem, quando, antes e depois): confira em `audit_log` (`tax_settings_changed`) pelo banco.
20. **Celular.** Em 360 px, a configuração, o cartão e a DRE não rolam na horizontal.

**"Pronto quando" do `painel.md`:** o dono ativa o imposto, informa regime e parâmetros e vê a estimativa com o aviso na DRE e no dashboard (passos 11 a 12).

## O que cada papel vê

| Papel | DRE | Cartão e linha do imposto | Configurar imposto | Aba no XLSX |
|---|---|---|---|---|
| Dono | tudo | sim, com a opção ligada | sim | sim |
| Contador | tudo | sim, com a opção ligada | não | sim |
| Gerente sem VER_FOLHA | Pessoal (restrito), sem nomes | sim, só das unidades dele | não | sim, com exportação |
| Lançador | não vê | não vê | não | não |
