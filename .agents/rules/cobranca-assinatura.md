---
trigger: glob
globs: "**/apps/api/src/modules/subscription/**, **/packages/core/src/subscription/**"
description: "Cobrança da assinatura: termos aceitos, eventos e fila"
---

<!-- Espelho de .claude/rules/cobranca-assinatura.md (Claude Code). Ao mudar um, mude o outro: skill espelhar-agentes. -->

# Cobrança da assinatura

Regra de negócio por trás: RF37 (R3, R6, Obs5 e "Alteração") e DD-55. Nasceu na revisão conjunta da F9, que achou contrato travado por catálogo novo, dívida que o pagamento não quitava e redução ativada no meio do ciclo.

1. **O que foi aceito vale até o fim do contrato.** Emissão, confirmação e virada usam a cotação gravada (`acceptedQuote`), nunca o preço do catálogo de hoje. O catálogo atual só decide no registro do pedido (`offerIn`) e nos tetos.
2. **Mudou preço, teto ou ordem dos planos, mude a `version`** em `packages/core/src/subscription/catalog.ts`.
3. **Evento recusado segura todos os seguintes.** Devolver `conflict` só para fato incoerente. Fato legítimo que já não muda nada é `superseded`.
4. **A dívida atravessa cancelamento e reversão, e a quitação dela também.** Redução nunca vale no ciclo já cobrado: se a renovação chegou antes, ela passa para a virada seguinte.
5. **Comando gravado acorda a fila depois do commit** (`createWakeBilling`), com a chave do comando. A varredura diária é a rede de segurança, não o caminho.
6. **Teste obrigatório** ao mexer em evento, cotação ou contrato, em `subscription-billing.int.test.ts`: com um segundo catálogo publicado no meio (`repriced()`), com uma renovação emitida entre o pedido e a confirmação, e com cancelamento e reversão antes do evento.
