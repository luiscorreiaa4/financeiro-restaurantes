# E12b: as seis consultas restantes pelo WhatsApp (desenho)

Data: 02/12/2026. Etapa do canal: E12b (`docs/planos/canal-whatsapp.md`). Requisito: RF20 (R1, R4 a R7, Obs1 a Obs8), RF21.R3. Decisão: **DD-46**. Base: o desenho da E12a (`2026-12-02-e12-consultas-whatsapp-design.md`), que este documento não repete. Este documento cita as regras de `docs/requisitos.md` e não as copia.

## Contexto e por quê

A E12a deixou pronta a base das consultas: a intenção `query` na extração, o interpretador por tool use, o período e a unidade simbólicos, as permissões, a cota, a pergunta de volta e os evals. Ela também entregou RESUMO e MEUS_LANCAMENTOS. A E12b entrega as outras seis consultas do RF20.R1: POR_CATEGORIA, POR_FORNECEDOR, POR_FORMA_PAGAMENTO, POR_CANAL, EVOLUCAO e PRECO_INSUMO. Entram também os menores adiados da E12a (E12a-5). O motivo é o mesmo da DD-45: o dono pergunta do jeito que fala e o banco faz a conta. Com isso fecham o RF20.CA01 e o marco M8.

## Metas, não metas e antimetas

**Metas**
- O RF20.CA01 ("bebidas em setembro comparado com agosto") passa com números idênticos a uma consulta independente ao banco (CA05).
- As seis consultas respeitam a matriz do RF20.R4 a R7, inclusive o gerente sem VER_FOLHA, e cabem em 12 linhas (Obs2).
- Os testes adiados da E12a (E12a-5) entram: o atalho reprocessado, a consulta por imagem e `strict` nas ferramentas.

**Não metas**
- Atalhos novos sem IA: as seis consultas são só pergunta livre.
- Cadastro de itens ou de preço unitário: o PRECO_INSUMO usa a descrição (DD-46).
- O dashboard e o `reportReader.breakdown` não mudam (DD-41).
- O aviso de 80% da cota (E12a-4) continua para a F9 ou F10.

**Antimetas**
- A IA devolver ou somar valores, ou calcular datas (RF20.R1).
- Um nome de categoria sensível, ou um total com folha, chegar a quem não vê folha, incluindo as opções da pergunta de volta (`.claude/rules/sensivel-falha-fechado.md`).
- A acurácia da extração ou da E12a cair nos evals.

## Abordagens

| | Como | Troca | Escolha |
|---|---|---|---|
| A | Uma ferramenta por consulta no interpretador, como na E12a | Prompt um pouco maior; cada ferramenta tem só os parâmetros que usa; eval por consulta fica claro | **Escolhida** |
| B | Uma ferramenta genérica "por dimensão" com o parâmetro `dimension` | Prompt menor, mas mistura parâmetros que só valem para algumas consultas (`type`, `item`) e piora o diagnóstico do eval | Descartada |

No casamento de nomes, a lista de categorias, fornecedores e formas **não** vai para o prompt: ela cresce com cada empresa, e o casamento feito pelo core pode ser testado sem IA.

## Decisões (DD-46)

As decisões do Luís e as chamadas técnicas aceitas estão na DD-46. As regras resultantes estão no RF20.Obs7 e no RF20.Obs8. Em resumo:

1. PRECO_INSUMO acha o item pela descrição. Só entram compras com quantidade, e o preço médio é ponderado.
2. As quatro consultas "por" mostram o ranking sem item citado. Com item citado, mostram o total e a comparação.
3. O nome é casado pelo core. Nome ambíguo ou não encontrado gera pergunta de volta, e a categoria sensível fica escondida de quem não vê folha.
4. Período sem citação: EVOLUCAO usa 6 meses e PRECO_INSUMO usa 90 dias.

## Desenho

### Parâmetros que a IA devolve

Cada ferramenta recebe `period` e `unit`, como na E12a, e mais:

- `por_categoria`: `item?` e `type?` (`revenue` ou `expense`; o padrão do ranking é despesa).
- `por_fornecedor`: `item?`.
- `por_forma_pagamento`: `item?` e `type?` (o padrão é receita).
- `por_canal`: `item?`.
- `evolucao`: nada além de `period` e `unit`.
- `preco_insumo`: `item`, obrigatório.

Em todos, `item` é o texto que a pessoa escreveu, sem correção. As ferramentas passam a ter `strict: true`.

### Casamento do item (core, sem infra)

`matchCatalogItem(items, text)` devolve um destes resultados:
- `ok`, com o item;
- `ambiguous`, com os candidatos;
- `not_found`.

A ordem do casamento é:
1. nome ou apelido exato, normalizado por `normalizeName`;
2. todas as palavras citadas, como palavras inteiras, contidas no nome ou num apelido.

Na segunda etapa, mais de um candidato dá `ambiguous`.

A lista de itens vem da porta e já sai filtrada pelo que o ator vê:
- quem não vê folha não recebe categoria sensível;
- fornecedor mesclado não aparece como opção (o total dele vai para o destino);
- formas e canais inativos entram.

Na pergunta de volta, os candidatos vêm listados com traço. A pessoa responde com o nome, e o interpretador recebe o texto original mais a resposta, como na unidade da E12a. Com `not_found`, a pergunta lista os 5 itens mais usados no período e no recorte.

### Banco

Métodos novos na porta `WhatsappQueryStore`, dentro de `withTenant`, com filtro de unidades, sem lixeira e com `excludeSensitive` quando o ator não vê folha:

- `catalogNames(dimension, …)`: as opções do casamento.
- `breakdown(dimension, …)`: soma por categoria-raiz (a subcategoria entra na mãe), por fornecedor (o mesclado entra no destino), por forma ou por canal, no tipo pedido.
- `itemTotal(dimension, id, …)`: o total de um item no período e no período de comparação. Categoria-mãe inclui as filhas.
- `monthly(…)`: série mês a mês de até 24 meses. Usa o `reportReader.monthlySums` com a opção nova `excludeSensitive`, e o contrato do dashboard não muda.
- `itemPrices(words, …)`: compras de despesa cuja descrição contém todas as palavras. Devolve:
  - até 8 compras na unidade de medida mais usada;
  - menor, maior e média ponderada dessa unidade, sobre todas as compras da janela;
  - quantas compras ficaram em outra unidade de medida;
  - quantas não tinham quantidade.

  O preço unitário é arredondado meio para longe do zero, em centavos.

A tabela `whatsapp_queries` ganha os seis tipos em `WHATSAPP_QUERY_KINDS`. O CHECK está no banco, por isso entra a migration 0027.

### Respostas (core, texto `[PROVISÓRIO – P08]`)

Toda resposta tem até 12 linhas. A primeira linha diz o período e a unidade (Obs1). Quem não vê folha recebe a linha "Não inclui valores restritos.".

```
Despesas por categoria, 01/12 a 15/12, Restaurante Centro:
Bebidas: R$ 8.210,00 (26,5%)
Carnes: R$ 7.950,40 (25,6%)
...
Outras: R$ 1.020,00 (3,3%)
Total: R$ 31.004,15
Não inclui valores restritos.
Veja no painel: <link>
```

```
Bebidas, 01/09 a 30/09, Restaurante Centro:
R$ 8.210,00 (+12,4% sobre 01/08 a 31/08: R$ 7.304,50)
```

```
Evolução mês a mês, Restaurante Centro:
07/2026: receita R$ ... · despesa R$ ... · resultado R$ ...
...
12/2026 (até 15/12): ...
```

```
Preço de arroz, 17/09 a 15/12, Restaurante Centro:
05/12 Atacadão: R$ 6,20/kg (25 kg)
...
Menor R$ 5,90/kg · maior R$ 6,40/kg · médio R$ 6,12/kg
2 compras sem quantidade ficaram de fora.
```

O link vai para `/lancamentos` com `from`, `to`, as unidades e o filtro do item (`categoryIds`, `supplierId`, `paymentMethodId` ou `salesChannelId`). Na EVOLUCAO, o link vai para `/dashboard`.

### E12a-5

- Teste de integração: reprocessar o job de um atalho não repete a resposta nem a cota.
- Teste de integração: foto com legenda em forma de pergunta. Hoje a foto segue o caminho de lançamento, e o teste trava esse comportamento.
- `strict: true` nas ferramentas do interpretador, com o JSON Schema conferido (`additionalProperties: false`).

## Testes que provam a etapa

- **Core:** `matchCatalogItem`, janelas da EVOLUCAO e do PRECO_INSUMO, cada texto (12 linhas, "Outras", restritos) e `whatsappQueryAccess` para os seis tipos em cada papel.
- **Banco:** cada método reconciliado com SQL independente (conexão admin, `tenant_id` explícito) contra `expected` feito à mão. Casos: subcategoria na mãe, fornecedor mesclado, `excludeSensitive` com a categoria ausente tratada como sensível, quantidade decimal, compras sem quantidade e duas empresas.
- **API** (integração, interpretador falso):
  - CA01;
  - gerente sem VER_FOLHA no ranking e citando "folha";
  - lançador sem a permissão nas seis consultas;
  - item ambíguo com a pergunta de volta e a resposta pelo nome;
  - cruzamento com uma pergunta de lançamento aberta (`.claude/rules/pergunta-pendente.md`);
  - EVOLUCAO sem período;
  - PRECO_INSUMO sem quantidade;
  - cota.
- **Evals:** casos novos no conjunto de consultas (as seis consultas, `item`, `type`, CA01) e na extração (perguntas novas com intenção `query`). O Luís roda.

## O que fica para quem constrói

- Os nomes exatos dos tipos e dos métodos da porta.
- O SQL da busca por palavra inteira na descrição. Pode ser `unaccent` com borda de palavra, se a extensão existir, ou um filtro no core sobre uma lista limitada pelo banco. A normalização precisa ser a mesma do `normalizeName`.
- A métrica `item` nos evals.
