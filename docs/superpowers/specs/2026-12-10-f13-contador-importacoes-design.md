# F13: Acesso do contador e importações no painel (RF36, RF35, RF31 manual) — desenho

> Aprovado pelo Luís em 10/12/2026. Planos: `docs/superpowers/plans/2026-12-10-f13a-contador.md` e `docs/superpowers/plans/2026-12-10-f13b-importacoes-painel.md`. Regras citadas de `docs/requisitos.md` (1.28 depois da Tarefa A1 da F13a) e `docs/decisoes.md` (DD-51).

## Contexto e por quê

A F13 é a última etapa do painel no MVP que depende do canal (DD-03, DD-10). Duas coisas existem só por baixo e precisam de tela:

1. **Contador (RF36).** O contador do restaurante tem login próprio, vê todas as empresas que o convidaram, lê e exporta, nunca grava, vê folha depois que o dono aceita o aviso (DD-04). O núcleo do convite existe desde a E11 (`planAccountantInvite` em `packages/core/src/access/accountant-invite.ts`, `createAccessRepo().inviteAccountant` em `packages/db/src/access-repo.ts:17`), o seed já tem a "Contadora Demo" em duas empresas, e `can()` já trata o papel. Falta: rota, e-mail, tela do dono, ativação do convite, lista de empresas, revogação e os campos do cadastro do contador (escritório e CRC).
2. **Importações (RF35, RF31 manual).** A E14 entregou a API inteira (`/api/imports*`, contrato `packages/core/src/contracts/imports.ts`, filas, conciliação). O WhatsApp já manda o link `${APP_URL}/importacoes/<id>`, que hoje dá 404. Falta a tela: envio do arquivo, acompanhamento da análise, mapeamento, prévia, duplicidade, conciliação, confirmação, desfazer e o XML pelo painel.

**Lacuna achada no levantamento:** `loadPanelMemberships` (`packages/db/src/panel-access-store.ts:45`) só aceita vínculo `active`, e o vínculo de convite nasce `invited`. Um contador convidado não entra no painel; nada o ativa (o canal só ativa pela primeira mensagem, RF05.CA07). O RF05.R8 diz que CONVIDADO vira ATIVO ao "enviar a primeira mensagem **ou entrar no painel**"; a chamada 14 do desenho da F6 (`docs/superpowers/specs/2026-11-23-f6-configuracoes-design.md:129`) dizia o contrário e partia de uma premissa errada ("o painel já aceita vínculo convidado", linha 94).

## Metas, não metas e antimetas

**Metas**
- Dono convida o contador pelo e-mail, vê o aviso "este acesso inclui folha de pagamento" e só envia depois de confirmar; aceite e data na auditoria (RF36.CA03, DD-04, DE-24).
- Contador entra pelo RF02 (senha ou código no e-mail), vê as empresas vinculadas e só elas (RF36.CA01), busca por nome ou CNPJ (RF36 "Pesquisa"), entra numa e lê, vê dashboard, exporta; a API recusa qualquer escrita (RF36.CA04, Obs2).
- Dono revoga e reativa; revogado, a empresa some ao recarregar e os dados ficam inacessíveis (RF36.CA02, Obs1).
- Contador altera nome, escritório e CRC (RF36 "Alteração", R2).
- Vínculo CONVIDADO com acesso ao painel entra no painel e vira ATIVO na primeira entrada naquela empresa, para qualquer papel (RF05.R8).
- Dono e gerente importam planilha, relatório de vendas e extrato com prévia, mapeamento, duplicidade, conciliação, confirmação e desfazer (RF35.R1 a R3, Obs1 a Obs3, Obs5, Obs8, Obs9).
- Dono, gerente e lançador enviam XML de NF-e pelo painel (RF31, nota da E14; matriz "Enviar XML", P18).

**Não metas**
- Resumo por empresa na lista do contador (RF36.R4, v1.1, DD-03). Código de indicação (RF36.R3, F10).
- Telas novas para regras do backend da E14 que seguem abertas: E14b-10, E14c-4, E14c-5 (decisões do Luís, sem tela).
- Aviso global de "análise pronta" na casca (a F5 tem; aqui o acompanhamento é na página do lote).
- Envio de e-mail real (F8, DD-21): convite do contador usa o `EmailSender` falso.
- Servir o XML guardado para download (E14a-4): continua sem rota.

**Antimetas** (falha mesmo que "funcione")
- O contador receber folha sem o aviso aceito: nenhum vínculo `accountant` pode existir sem a linha de auditoria do aceite.
- Um convite revelar ao dono se o e-mail já tem conta em outra empresa (resposta e erro iguais nos dois casos).
- Um vínculo DESATIVADO voltar a entrar pelo painel; um lançador CONVIDADO **sem** painel entrar no painel.
- Arquivo de 10 MiB + 1 byte chegar truncado à API e ser aceito como arquivo menor (corte silencioso do proxy do Next, ver ✅ abaixo).
- A tela somar, recalcular ou reordenar dinheiro da prévia (regra do `apps/web/CLAUDE.md`); `cells` renderizado como HTML.
- Prévia, candidato de conciliação ou mapeamento mostrar a quem não vê as linhas (`canSeeRows` falso) qualquer dado de linha (`sensivel-falha-fechado.md`).

## Abordagens consideradas

1. **Rotas próprias do contador `/api/settings/accountants` + seção "Contador" na tela de colaboradores (escolhida pelo Luís).** Usa o núcleo que já existe; o cadastro de colaborador da F6b não muda.
2. Estender o cadastro de colaborador para aceitar o papel contador. Descartada: o contrato exige celular, unidades e permissões adicionais, que o contador não tem; reabre a F6b.

Ativação pelo painel: um caminho sensato, por empresa, na resolução do contexto (ativar todas no login daria ATIVO a vínculo nunca aberto). Telas de importação: um caminho sensato, três rotas do App Router com polling na página do lote (padrão da F5); assistente em diálogo quebraria o link do WhatsApp.

## Decisões do Luís nesta sessão (10/12/2026)

1. **Duas sub-etapas, um desenho:** F13a (contador) e F13b (telas de importação e XML).
2. **Ativação pelo painel para todos os papéis** (RF05.R8 ao pé da letra): vínculo CONVIDADO com acesso ao painel serve ao painel e vira ATIVO na primeira entrada naquela empresa. Revoga a chamada 14 da F6 e muda a entrada do DD-33 (convidado com painel não vai mais para `/acesso-restrito`).
3. **XML do lançador:** botão "Enviar nota (XML)" no topo de `/lancamentos` para quem tem `fiscal:send_xml`; dono e gerente também têm o tipo XML em `/importacoes/nova`. O menu continua com uma ação por item.
4. **E14b-9 fechada como aceita:** o nome do arquivo aparece na lista para quem não vê as linhas.
5. **Abordagem 1** para o contador.

## Mudanças de regra (Tarefa A1, antes de qualquer código)

- `docs/decisoes.md`, **DD-51** (F13): itens 2, 3 e 4 acima; cita a chamada 14 da F6 como revogada e o A4 do DD-33 como alterado (convidado com painel = entrada completa e vira ativo naquela empresa); reativar contador exige novo aceite do aviso de folha (chamada 3 abaixo).
- `docs/requisitos.md` 1.27 → **1.28**: RF05.R8 ganha nota "(DD-51: a ativação pelo painel acontece na primeira requisição em que o vínculo serve ao contexto, empresa por empresa)"; RF36 ganha nota de implementação (escritório e CRC são do usuário, valem em todas as empresas; reativação pede o aviso de novo; busca por nome ou CNPJ na lista).
- `docs/planos/painel.md:499`: tirar "RF29 ganha a data de pagamento e os pedidos" (feito na F3/F5, DD-36(e), `packages/core/src/exports/columns.ts:58,66`); deixar claro que upload de planilha/OFX é de dono e gerente (RF35.Obs3) e XML de dono, gerente e lançador (P18). `painel.md:503`: "a API devolve folha ao contador somente depois do aceite" vira "não existe vínculo de contador sem aceite do aviso (CA03)".
- `docs/planos/andamento.md`: E14b-9 fechada (DD-51).

## Desenho F13a — contador

### Banco (migration 0031, `tabela-nova.md` não se aplica: nenhuma tabela nova)
- `users`: colunas `accounting_office text null` (até 120) e `crc text null` (até 20), CHECK de tamanho. Tabela global, sem RLS (como hoje).
- GRANT de leitura do `app_auth` em `tenants.cnpj` (coluna) para a lista de empresas trazer o CNPJ (hoje: id, name, status; migration 0017). Nome exato da coluna confirmado na Tarefa A2.

### Núcleo (`packages/core`)
- `planAccountantInvite` ganha `displayName` (nome do contador no vínculo, como o `display_name` da F6b) e continua exigindo `acceptedPayrollNotice` (falha `PayrollNoticeNotAccepted`).
- `planAccountantReactivate({ actor, acceptedPayrollNotice, now })` → `PayrollNoticeNotAccepted` ou auditoria nova com a mesma ação `ACCOUNTANT_PAYROLL_NOTICE_ACTION`.
- `servesPanel`/regra de entrada: vínculo `invited` com painel (papel de `PANEL_ROLES` ou `panelAccess`) conta como utilizável; `deactivated` nunca.
- Perfil: `validateAccountantProfile({ office, crc })` (trim, vazio → null, tamanhos).

### Ativação (RF05.R8, DD-51) — CRÍTICA
- `loadPanelMemberships` passa a aceitar `status in ('active','invited')` com `deactivated_at` nulo e painel (filtro de painel atual mantido); o `PanelMembership` ganha `status: "active" | "invited"`.
- A entrada do DD-33 sai daí sozinha: `panelEntry` (`packages/db/src/auth-store.ts:128`) dá `full` quando `resolvePanelContext(list)` resolve, e agora a lista inclui o convidado com painel. `hasAnyActiveMembership` **não muda** (convidado sem painel segue em `restricted/no_membership` ou `refused`, como hoje). O login por código (`receivesLoginCode`) passa a aceitar o convidado com painel pelo mesmo caminho.
- Na resolução do contexto (`loadPanelContext` em `apps/api/src/http/panel/panel-context.ts`), se o vínculo escolhido está `invited`: `UPDATE memberships SET status='active' WHERE id=$1 AND tenant_id=$2 AND status='invited'` pelo papel `app` dentro de `withTenant`, com linha de `audit_log` `member.activated_by_panel` só quando a atualização mudou uma linha (idempotente; duas requisições paralelas gravam uma auditoria). Falha da ativação não derruba a requisição de leitura? **Não:** propaga (falha fechado, a requisição responde 500 e a próxima tenta de novo).
- O canal continua ativando pela primeira mensagem (CA07); `setStatus` de reativar (F6b) continua devolvendo `invited` para quem nunca mandou mensagem — agora esse vínculo entra no painel.

### API (`apps/api/src/http/settings/accountants-routes.ts`, novo)
Guardas como as de colaboradores: `requirePanelContext` + `requireTenantRoute`; leitura `user:view`, escrita `user:manage` + `requireWritable`.
- `GET /api/settings/accountants` → `{ items: AccountantItem[] }` com `membershipId, name, email, office, crc, status (invited|active|deactivated), invitedAt, payrollNoticeAcceptedAt` (o último aceite, da `audit_log`).
- `POST /api/settings/accountants` body `{ name, email, acceptedPayrollNotice: true }` → 201 `{ item }`. E-mail normalizado; usuário existente pelo e-mail é reaproveitado (o e-mail é o login), senão `createUser({ name, email, phoneE164: null })`. Resposta e e-mail enviado iguais nos dois casos. Já tem vínculo nesta empresa (qualquer papel) → 409 `already_member`. Sem aceite → 422 `payroll_notice_required`. Envia `EmailSender.sendAccountantInvite`.
- `POST /api/settings/accountants/:membershipId/revoke` → `deactivated` + auditoria `member.deactivate`, pelo `MembersRepo.setStatus(tenantId, id, "deactivated", actorId)` que já existe (o repo não filtra papel; a rota confere antes que o vínculo é `accountant`). Idempotente.
- `POST /api/settings/accountants/:membershipId/reactivate` body `{ acceptedPayrollNotice: true }` → `invited` + auditoria do aceite, numa transação só: método novo `AccessRepo.reactivateAccountant(tenantId, membershipId, audit)` (só sai de `deactivated`; outro estado → resultado `unchanged` e nenhuma auditoria).
- Leitura: método novo `AccessRepo.listAccountants(tenantId)` (papel `app`, `withTenant`): vínculos `role='accountant'` com nome do vínculo, e-mail, escritório e CRC do usuário, situação, `invited_at` e o último `audit_log.created_at` da ação `ACCOUNTANT_PAYROLL_NOTICE_ACTION` com `target = user_id`.
- Vínculo de outro papel pelo id → 404 (as rotas só enxergam `role='accountant'`).
- `GET /api/me` ganha `cnpj` (14 caracteres ou nulo) em cada empresa de `companies` (contrato `apps/web/lib/api/me-contract.ts` e a rota do `/api/me`; `PanelMembership` ganha `tenantCnpj`).
- Perfil (F1c, `apps/api/src/http/profile/profile-routes.ts`, sem contexto de empresa): `GET /api/profile` ganha `accountantProfile: { office, crc } | null` (não nulo só para quem tem vínculo de contador não desativado); rota nova `PATCH /api/profile/accountant` `{ office: string|null, crc: string|null }` → 200 com o perfil; sem vínculo de contador → 403 `not_accountant`.
- Usuário só com e-mail: `MemberDirectory.createUser` exige celular; entra `createEmailUser({ name, email }): Promise<string>` no `packages/db/src/member-directory.ts` (não mexe no `createUser` da F6b).
- `EmailSender.sendAccountantInvite({ to, tenantName, inviterName, loginUrl })` em `packages/core/src/ports/ports.ts`; implementações em arquivo e em memória; texto em `email-texts.ts`: "${inviterName} convidou você como contador(a) de ${tenantName}. O acesso é de leitura e inclui a folha de pagamento. Entre em ${loginUrl} com este e-mail: o código de acesso chega por aqui. Se não esperava este convite, ignore a mensagem." Falha do envio só vai para o log (o convite fica), como na F6b.

### Web
- `/configuracoes/colaboradores`: seção "Contador" abaixo da lista (só para `user:view`): tabela com nome, e-mail, escritório, CRC, situação ("Convidado", "Ativo", "Revogado"), data do convite; botões "Convidar contador", "Revogar acesso" (confirmação) e "Reativar" (abre o aviso de novo). Diálogo de convite: nome, e-mail, caixa de texto do aviso "Este acesso inclui folha de pagamento: o contador verá salários e encargos de todas as unidades." e checkbox obrigatória "Entendi e quero convidar"; "Enviar convite" desabilitado até marcar (RF36.CA03).
- `/empresas` (nova, sem `PageGuard` de ação: qualquer usuário com 2+ empresas no painel): lista de empresas do `/api/me` (nome, CNPJ formatado, papel), campo de busca por nome ou CNPJ (filtro no navegador, só dígitos para CNPJ), botão "Entrar" que troca o contexto pela rota já usada pelo seletor e vai para `/`. Link "Todas as empresas" no seletor quando há 2+.
- `/` (redirecionamento por permissão, F4): quem tem vínculo de contador em 2+ empresas e entra sem contexto escolhido vai para `/empresas` (tela inicial do contador, RF36.R4); os demais como hoje.
- "Meu perfil": campos "Escritório de contabilidade" e "CRC" quando `accountantProfile` não é nulo.
- E2E: persona "contador" na API falsa (duas empresas, `entry:view`, `report:view`, `export:data`, `catalog:view`, `supplier:view`), sem botões de escrita em `/lancamentos`.

## Desenho F13b — importações e XML no painel

### Transporte do arquivo (✅ conferido em `node_modules/next` 16.4.6 em 10/12/2026)
- O Next aplica `experimental.proxyClientMaxBodySize` (padrão 10 MiB) **também nos rewrites** e, acima do limite, **trunca o corpo sem erro** (`next/dist/server/body-streams.js:96-110`; clone em `lib/router-utils/resolve-routes.js:124-126`). Logo: `next.config.ts` ganha `experimental: { proxyClientMaxBodySize: "12mb" }`, a API continua recusando acima de `DOCUMENT_MAX_BYTES` com 413 `file_too_large`, e a tela recusa acima de 10 MiB antes de enviar (E14b-5).
- Plano B (se a opção for rejeitada no build): Route Handler `app/api/imports/route.ts` que repassa o stream com `fetch(..., { duplex: "half" })`, validado em execução antes de adotar.
- `ApiClient` ganha `postBinary(path, body: Blob, { query, headers }, schema)`: `content-type: application/octet-stream`, cabeçalho `X-Client-Request-Id` (UUID v4 da tentativa, `escrita-idempotente.md`: só troca depois de sucesso; trava `useRef` contra duplo clique).

### Rotas e telas (`features/imports`, menu "Importações" com `import:data`)
- **`/importacoes`** (`PageGuard import:data`): lista com tipo, unidade, arquivo, situação, contagens (importadas, duplicadas, erros), quem enviou e quando; "Carregar mais" por cursor; botão "Nova importação". Vazia: texto explicando o que dá para importar.
- **`/importacoes/nova`** (`import:data`): tipo (Planilha de lançamentos; Relatório de vendas; Extrato bancário (OFX ou CSV); Nota fiscal (XML)), unidade (as do ator, padrão a do contexto), arquivo (`accept` por tipo). Aviso fixo na planilha: "Sem coluna de categoria, salários entram como despesa comum e ficam visíveis a quem não vê a folha" (E14b-5). Envio: planilha/relatório/extrato → vai para `/importacoes/<id>`; XML → resultado na própria tela (componente compartilhado com o botão de lançamentos).
- **`/importacoes/[id]`** (`import:data`), por situação do lote:
  - `analyzing` / `importing`: "Analisando o arquivo…" / "Gravando os lançamentos…", polling de 3 s só nessas situações (padrão `use-exports.ts`).
  - `failed`: texto do `errorCode` e "Enviar outro arquivo".
  - `awaiting_confirmation`: (a) aviso de mesmo arquivo (`previousSameFile`); (b) **Mapeamento** quando `item.mapping` e `file` existem (planilha e CSV do banco; OFX não tem): tabela com o cabeçalho e as 5 linhas de amostra (texto puro), um seletor de coluna por campo (data, descrição, valor, débito, crédito, tipo, categoria, forma de pagamento, canal, fornecedor, pedidos, data de pagamento), regra de direção, ordem da data, separador decimal e o tipo do lote entre os três mapeáveis; "Aplicar mapeamento" (`PATCH mapping`, `expectedVersion`) volta a `analyzing`; com `errorCode: mapping_needed` a seção abre destacada; (c) **Prévia**: totais por mês e direção como vêm da API; problemas (até 20) com o texto do código; linhas paginadas (50) com filtro por situação (todas, ok, duplicadas, com erro), cada uma com data, descrição, valor (`formatCents`), direção, categoria, sinais (`flag-badges`), situação e a decisão; (d) **Decisão por linha**: "Importar"/"Não importar" para `ok` e `duplicate`; conciliação: `exact` → "Já lançado" (pula); `near` → "Conciliar com" o lançamento casado; com candidatos → escolha entre eles; os dados do candidato vêm de `GET /api/entries/:id` (recorte do ator; 404 vira "Lançamento indisponível"); `PATCH rows/:position`; (e) **Confirmar** (`expectedVersion`; 409 → aviso "A importação mudou enquanto você olhava; os dados foram recarregados" e nova leitura; o `StaleNotice` é só de lançamento).
  - `completed`: contagens finais, link "Ver lançamentos importados" para `/lancamentos?originChannel=import` (não há filtro por lote; aproximação aceita), "Desfazer importação" com diálogo ("os N lançamentos vão para a lixeira; dá para desfazer até DD/MM") até 30 dias; erros `import_has_restricted`, `undo_window_closed`, `conflict` com texto.
  - `undone`: marca e data.
  - `canSeeRows` falso: só situação, contagens e quem enviou; sem mapeamento, prévia, decisão nem confirmar (RF35.Obs8, DD-49); "Desfazer" aparece e a API decide (403 `import_has_restricted` com texto).
  - Lote de outra empresa/unidade fora do acesso (link do WhatsApp aberto em outro contexto): 404 → "Importação não encontrada nesta empresa. Troque de empresa no seletor e tente de novo."
- **Botão "Enviar nota (XML)"** em `/lancamentos` (`fiscal:send_xml`): diálogo com unidade e arquivo `.xml`; resultado: lançamentos criados, total e aviso `missingCnpj` ("cadastre o CNPJ da empresa"); recusas com texto (`importNfeRefusal`: `nfe_duplicate` mostra quando e por quem foi registrada, se vier).
- **Textos:** um mapa exaustivo `Record<ImportErrorCode | ImportRowErrorCode | NfeImportErrorCode, string>` em `features/imports/import-texts.ts` (o `typecheck` acusa código novo sem texto). Rótulos de tipo e situação no mesmo arquivo.
- **API falsa:** `e2e/fake-imports.mjs` com `answerImports`/`resetImports`, leitura do corpo bruto, lote que anda um passo por consulta (`analyzing → awaiting_confirmation`, `importing → completed`), um lote restrito e um com candidatos.

## Testes que provam a etapa

- RF36.CA01 (contador com 3 empresas vê as 3 e nenhuma outra: integração de `loadPanelMemberships` + E2E da lista), CA02 (revogado: 409 `context_changed`/403 na próxima requisição e a empresa some de `/api/me`), CA03 (sem aceite: 422 e nenhum vínculo nem e-mail; com aceite: auditoria com data), CA04 (contador nas rotas de escrita de lançamento, importação e XML: 403; já coberto pela `ROUTE_MATRIX`, conferido).
- Ativação: convidado com painel entra e vira ativo uma vez só (auditoria única com duas requisições paralelas); desativado não entra; lançador convidado sem painel não entra.
- Convite neutro: e-mail de usuário existente em outra empresa e e-mail novo dão a mesma resposta e o mesmo e-mail enviado.
- Upload: 10 MiB exatos passam; 10 MiB + 1 recusado na tela; com a tela contornada, a API devolve 413 (E2E com a API falsa conferindo o tamanho recebido).
- Telas: componente por situação do lote; `canSeeRows` falso sem dado de linha; candidatos indisponíveis; 409 de versão; XML com recusa e com `missingCnpj`; 360 px sem rolagem e alvos de 44 px nas rotas novas; axe.

## O que fica para quem constrói

Nomes de componentes internos e hooks, divisão de arquivos dentro de `features/imports` e `features/settings/accountants`, textos finais dentro do tom do painel, ordem das colunas na tabela de linhas.

## Chamadas minhas (para o Luís conferir)

1. Escritório e CRC ficam no `users` (globais), editados em "Meu perfil" só por quem tem vínculo de contador; o dono os vê na seção "Contador".
2. Convite sem chave de tentativa: o único `(tenant_id, user_id)` já impede duplicar; a repetição responde 409 `already_member` e a tela trata como "já convidado".
3. Reativar contador pede o aviso de folha de novo e grava nova auditoria (o aceite é por convite, DD-04).
4. Revogado volta como CONVIDADO e vira ATIVO ao entrar de novo.
5. Busca da lista de empresas no navegador (a lista vem do `/api/me`); o CNPJ passa a sair no `/api/me` (GRANT de coluna ao `app_auth`).
6. `/empresas` serve a qualquer usuário com 2+ empresas; só o contador cai nela ao entrar sem contexto.
7. Ativação pelo painel grava `member.activated_by_panel` na auditoria; erro na ativação derruba a requisição (falha fechado).
8. Candidatos da conciliação lidos um a um por `GET /api/entries/:id` (são poucos), respeitando o recorte.
9. "Desfazer" aparece para quem não vê as linhas e a API decide.
10. Sem aviso global de análise pronta; polling só na página do lote.
11. Lote aberto pelo link do WhatsApp em outra empresa: 404 com orientação para trocar de empresa (não troca sozinho).
12. Limite do proxy do Next em 12 MB, com a recusa de 10 MiB na tela e na API.
13. O `dev-seed` passa a gravar a auditoria do aceite para a "Contadora Demo"; vínculo de contador sem aceite na auditoria (dado antigo) aparece com "Aviso de folha: —" na lista, sem bloqueio.
14. O 409 `already_member` diz só "Este e-mail já tem acesso a esta empresa" (sem o papel); o dono já vê os próprios colaboradores, então não há vazamento entre empresas.

## Respostas da conferência do construtor (10/12/2026)

Um construtor independente leu só este desenho. As seis perguntas dele, todas respondidas pelo projeto ou por chamada minha (nenhuma ficou para o Luís):
1. *Quem convida?* Só o dono: `user:manage` é só do papel `owner` (`packages/core/src/permissions/permissions.ts:105`); o gerente não convida nem revoga.
2. *O que o contador exporta?* Nada muda: `export:data` sem `export:full` (o COMPLETO é só do dono, DD-42), com folha porque ele vê sensível (DD-04, `sensitiveAllowed`). A F13a só confere a `EXPORT_ROUTE_MATRIX`.
3. *Contador antigo sem auditoria?* Chamada 13.
4. *O `app` pode atualizar `memberships`?* Pode: `MembersRepo.setStatus` já faz `UPDATE memberships` pelo `app` dentro de `withTenant` (`packages/db/src/members-repo.ts:392`). Sem migration de GRANT.
5. *`already_member` revela o papel?* Chamada 14.
6. *Colaborador da F6b com painel entra antes da primeira mensagem?* Sim, é a decisão 2 do Luís. O texto do convite do colaborador já diz "Entre em <link> com este e-mail" (`email-texts.ts:39`), sem falar em mensagem; os testes que esperavam bloqueio mudam (`packages/db/test/panel-access-store.int.test.ts:184, 314, 380`).
