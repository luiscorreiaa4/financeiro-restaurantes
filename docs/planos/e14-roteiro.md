# Roteiro à mão da E14 (Luís)

## E14a: XML de NF-e pelo WhatsApp (`pnpm dev:chat`)

Antes: `pnpm db:migrate` (migration 0028), depois `pnpm dev`, `pnpm dev:worker` e `pnpm dev:chat` em terminais separados, com `pnpm db:seed:dev` já rodado. As fixtures ficam em `apps/api/test/fixtures/nfe/`.

1. Empresa de exemplo sem CNPJ cadastrado: `/documento apps/api/test/fixtures/nfe/nfe-simples.xml`. Esperado: confirmação "🧾 NF-e de FORNECEDOR EXEMPLO & FILHOS LTDA", total R$ 100,00 e o aviso para cadastrar o CNPJ.
2. Mande o mesmo arquivo de novo. Esperado: resposta de nota já lançada, nada novo lançado.
3. `/documento apps/api/test/fixtures/nfe/nfe-frete-desconto.xml`. Esperado: lançamentos agrupados por categoria somando R$ 345,50 (itens com desconto e frete já incluídos).
4. Responda a confirmação corrigindo um valor (ex.: "o 1 foi 400"). Esperado: correção aplicada como em qualquer lançamento.
5. Mande `desfazer`. Esperado: todos os lançamentos da nota vão para a lixeira (a chave continua registrada, E14-1).
6. `/documento apps/api/test/fixtures/nfe/nfe-saida.xml`. Esperado: recusa de nota de saída.
7. `/documento apps/api/test/fixtures/nfe/evil-doctype.xml`. Esperado: recusa de XML inválido; nada lançado.
8. Cadastre outro CNPJ na empresa (painel) e repita o passo 1 com outra chave. Esperado: recusa por destinatário diferente.
9. Com um lançador: o envio funciona; com arquivo `.exe` (crie um qualquer): "tipo não suportado", sem abrir.

## E14b: planilha, confirmação e desfazer

Antes: `pnpm db:migrate` (migrations 0028 e 0029), `pnpm db:seed:dev`, depois `pnpm dev`, `pnpm dev:worker` e `pnpm dev:chat` em terminais separados. A análise chama a IA (precisa da chave da Anthropic no `.env`).

1. No chat, como o dono do Restaurante Demo: `/documento apps/api/test/fixtures/imports/planilha-exemplo.csv`. Esperado: resposta com a unidade e o link `.../importacoes/<id>` (a tela é da F13, o link ainda dá "não encontrado").
2. Como atendente (`/como 11987650003`), mande o mesmo arquivo. Esperado: recusa (importação é do dono e do gerente).
3. Abra `http://localhost:3000`, entre como o dono de exemplo (e-mail e senha em `packages/db/src/dev-seed.ts`) na empresa Restaurante Demo, abra o console do navegador (F12) e cole:

```js
const me = await (await fetch("/api/me")).json();
const h = { "x-context": `${me.context.tenantId}.${me.context.unitId}`, "content-type": "application/json" };
const { items } = await (await fetch("/api/imports", { headers: h })).json();
const id = items[0].id;
const detail = await (await fetch(`/api/imports/${id}`, { headers: h })).json();
console.log(detail.item.status, detail.totals, detail.rows, detail.problems);
```

   Esperado: `awaiting_confirmation`, 3 linhas boas, 1 problema `invalid_date` (31/11) e os totais de novembro.
4. Confirme:

```js
await (await fetch(`/api/imports/${id}/confirm`, { method: "POST", headers: h, body: JSON.stringify({ expectedVersion: detail.item.version }) })).json();
```

   Esperado: em segundos o lote fica `completed` e os 3 lançamentos aparecem em `/lancamentos` (período de novembro de 2026).
5. Mande o mesmo arquivo de novo e repita o passo 3. Esperado: as 3 linhas como `duplicate` com `decision: "skip"` e `previousSameFile` preenchido.
6. Desfaça o primeiro lote (troque `id` pelo dele, é o segundo de `items`):

```js
await (await fetch(`/api/imports/${items[1].id}/undo`, { method: "POST", headers: h })).json();
```

   Esperado: `undone`, `removed: 3`; os lançamentos vão para a lixeira e saem do dashboard.
7. XML pelo painel (mesmo console, precisa de um arquivo escolhido à mão):

```js
const input = Object.assign(document.createElement("input"), { type: "file" });
input.onchange = async () => {
  const unit = me.context.unitId === "all" ? me.context.unitIds[0] : me.context.unitId;
  const r = await fetch(`/api/imports?kind=nfe_xml&unitId=${unit}&fileName=nota.xml`, {
    method: "POST",
    headers: { ...h, "content-type": "application/octet-stream", "x-client-request-id": crypto.randomUUID() },
    body: input.files[0],
  });
  console.log(r.status, await r.json());
};
input.click();
```

   Escolha `apps/api/test/fixtures/nfe/nfe-simples.xml`. Esperado: 201 e lote `completed` (ou 422 `nfe_duplicate` se a nota já foi lançada no roteiro da E14a).

## E14c: extrato bancário e conciliação

Antes: `pnpm db:migrate` (até a migration 0030), `pnpm db:seed:dev`, depois `pnpm dev`, `pnpm dev:worker` e `pnpm dev:chat` em terminais separados. A categoria das linhas novas é escolhida pela IA (chave da Anthropic no `.env`).

1. No painel, como o dono do Restaurante Demo, em `/lancamentos/novo`, lance duas **despesas** com data 03/12/2026: R$ 45,11 ("Gás") e R$ 120,00 ("Fornecedor").
2. No chat, como o dono: `/documento apps/api/test/fixtures/imports/extrato-exemplo.ofx`. Esperado: resposta de que recebeu o extrato, com o link `.../importacoes/<id>`.
3. No console do navegador (mesmo `me` e `h` do passo 3 da E14b):

```js
const { items } = await (await fetch("/api/imports", { headers: h })).json();
const id = items[0].id;
const detail = await (await fetch(`/api/imports/${id}`, { headers: h })).json();
console.table(detail.rows.map(({ position, amountCents, status, decision, matchKind }) => ({ position, amountCents, status, decision, matchKind })));
```

   Esperado: linha 1 (45,10) `near` e `reconcile`; linha 2 (120,00) `exact` e `skip`; linha 3 (300,00) `import`.
4. Confirme (mesmo comando de confirmação da E14b). Esperado: só **uma** receita nova de R$ 300,00 em `/lancamentos`, com líquido igual a R$ 300,00 (sem taxa); a despesa de R$ 45,11 com o sinal "Valor a revisar"; a de R$ 120,00 sem mudança.
5. Mande o mesmo OFX de novo e repita o passo 3. Esperado: as 3 linhas como `duplicate` e `skip`.
6. Desfaça o primeiro lote (`items[1].id`). Esperado: `removed: 1`; a receita de R$ 300,00 na lixeira; a despesa de R$ 45,11 continua em `/lancamentos`, sem o sinal.
7. Mande o OFX uma terceira vez. Esperado: as linhas voltam a casar como no passo 3 (nada como `duplicate`).
8. Candidatos: lance duas despesas de R$ 120,00 em 03/12 e reenvie um extrato novo. Esperado: a linha de R$ 120,00 com `candidateEntryIds` e `decision: "skip"`. Escolha um:

```js
await (await fetch(`/api/imports/${id}/rows/2`, { method: "PATCH", headers: h, body: JSON.stringify({ decision: "reconcile", entryId: detail.rows[1].candidateEntryIds[0] }) })).json();
```

9. Se você tiver um OFX real do banco do piloto, envie pelo painel (`kind=bank_statement`, como no passo 7 da E14b) e confira datas, valores e sinais contra o extrato em PDF. Não coloque o arquivo no repositório.
