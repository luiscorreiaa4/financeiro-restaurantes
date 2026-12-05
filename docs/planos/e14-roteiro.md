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
