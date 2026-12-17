---
trigger: glob
globs: "**/apps/api/src/modules/**, **/apps/api/test/**"
description: "Pergunta pendente do canal: o rascunho diz de quem é"
---

<!-- Espelho de .claude/rules/pergunta-pendente.md (Claude Code). Ao mudar um, mude o outro: skill espelhar-agentes. -->

# Pergunta pendente do canal: o rascunho diz de quem é

Regra de negócio por trás: RF15 (pergunta de volta do lançamento) e RF20.Obs3 (pergunta de volta da consulta). Nasceu na E12a: a revisão final achou uma consulta que fechava como respondida a pergunta de um lançamento e descartava o rascunho sem avisar.

1. **Todo rascunho de pergunta pendente leva `kind`.** Hoje existem o de consulta (`{ kind: "query", originalText }`, `QueryPendingDraft` em `apps/api/src/modules/queries/query-handlers.ts`) e o de lançamento (sem `kind`, por legado da E7). Um tipo novo de pergunta ganha `kind` próprio e um guard (`isQueryDraft` é o modelo).
2. **`pendingAnswer` escolhe o caminho pelo `kind`, nunca pelo texto da resposta.** Pergunta de consulta vai direto ao interpretador com o texto original mais a resposta, sem passar pela extração. Pergunta de lançamento segue para a extração.
3. **Só quem abriu fecha.** Um fluxo fecha (`answered` ou `cancelled`) só a pergunta do próprio `kind`. A pergunta de outro fluxo fica aberta, sem mudança. Se o rascunho for descartado, a pessoa precisa ser avisada (`discardedText`).
4. **Uma pergunta aberta por pessoa** (índice único). Se um fluxo precisa perguntar enquanto existe pergunta aberta de outro fluxo, ele responde com aviso, não abre outra.
5. **A IA recebe só o texto da pessoa.** O prompt combinado da extração ("Complete os lançamentos pendentes…") nunca vai para outro modelo.
6. **Teste obrigatório:** cada `kind` novo ganha teste de integração da volta completa (pergunta, resposta, resultado) e do cruzamento com uma pergunta de outro fluxo aberta.
