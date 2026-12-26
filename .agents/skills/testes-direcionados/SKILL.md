---
name: testes-direcionados
description: Use ao planejar, delegar, executar ou revisar testes, typecheck e lint, ao corrigir falhas e ao concluir tarefas, etapas ou PRs.
---

<!-- Espelho de .claude/skills/testes-direcionados/SKILL.md (Claude Code). Ao mudar um, mude o outro: skill espelhar-agentes. -->

# Testes direcionados

Escolha diretamente o menor conjunto que prova a mudança, sem cota de casos. Se mudou apenas documentação ou instruções operacionais, confira conteúdo, links, formatos, espelhos e diff, sem suítes do produto. No fechamento, avalie o escopo acumulado.

## Escolha pelo momento

- **1A · Reprodução.** Rode o caso novo com preparação mínima e controles indispensáveis. Só aceite vermelho pelo defeito esperado. Erro de compilação, configuração, fixture ou ambiente não reproduz o defeito.
- **1B · Correção.** Após editar, demonstre o verde e cubra regressões diretas. Agrupe filtros compatíveis, sem typecheck ou lint globais no ciclo. Um teste concluído prova apenas seu cenário. Ao encerrar correção, rodada ou bloco intermediário, renove só o que perdeu validade. CRÍTICA e revisão independente não elevam o nível.
- **2 · Tarefa ou grupo de correções consolidado.** Complete a cobertura dos fluxos, consumidores e riscos afetados, com controles positivos e negativos. Use `pnpm --filter @app/<pacote> typecheck` nos pacotes necessários. Para tipo exportado do core cubra o pacote e seus consumidores de uma vez com `pnpm --filter "...@app/core" typecheck`. Rode `pnpm exec biome check <arquivos>` só nos tocados e suportados. Aproveite o hook apenas com resultado e cobertura comprovados na versão final. Silêncio do formatador não basta.
- **Painel.** Siga `apps/web/CLAUDE.md` e a regra `e2e-painel.md`. No ciclo use `pnpm --filter @app/web exec playwright test <spec> --project="Desktop Chrome"` ou o projeto afetado. Na conclusão cubra a feature e a spec da tela em desktop e celular (sem filtro de projeto).
- **3 · Mudança consolidada, fechamento de etapa ou preparação de PR.** Nos gatilhos abaixo cubra `pnpm typecheck && pnpm lint && pnpm test`, mais `pnpm test:int` se tocou banco e `CI=true pnpm --filter @app/web test:e2e` para painel estrutural. Preserve as provas específicas aplicáveis. Planeje uma execução comum quando os gatilhos coincidirem na mesma versão.

## Gatilhos do nível 3 (lista fechada)

- Schema ou migration do banco.
- Configuração: `packages/config/**`, `tsconfig*`, `biome.json`, `turbo.json`, `vitest.config.*`, `playwright.config.ts`, `next.config.ts`, `proxy.ts`, layouts de `app/`.
- Dependência nova ou atualizada (`package.json`, `pnpm-lock.yaml`).
- Contrato ou regra compartilhada: `packages/core/src/contracts/**`, `packages/core/src/permissions/**`.
- Renomear ou mover módulo usado em vários pacotes.
- Fechamento de etapa, antes de abrir PR, ou quando o Luís pedir.

## Selecione pelo impacto

Consulte `.claude/dicionario-testes.md` como mapa. Filtros de caminho do Vitest casam por trecho, então prefira o caminho completo dentro do pacote. Selecione caso por arquivo e nome → grupo relacionado → arquivo → arquivos do assunto → consumidores atingidos → pacote se o impacto exigir → suíte nos gatilhos. Pule os passos desnecessários. Antes de uma execução ampla informe nível, mudança, gatilho se houver e lacuna das evidências atuais. É justificativa técnica, sem aprovação adicional.

Sem entrada, procure por nome, símbolo, importação, módulo e comportamento, inclusive em outros pacotes. Siga as dependências. Se ainda houver incerteza, amplie justificando. Quem implementa comportamento novo cria a prova pertinente e mantém o mapa conforme a regra `dicionario-testes.md`.

Da raiz, use caminhos relativos ao pacote. Em arquivos grandes prefira `-t` (expressão regular sobre o nome completo). Exemplos de sintaxe:

```sh
pnpm --filter @app/api exec vitest run test/arquivo.int.test.ts -t "cenário específico"
pnpm --filter @app/api exec vitest run test/arquivo.int.test.ts
pnpm --filter @app/db exec vitest run test/isolation.int.test.ts
```

- Confira contagem e, se houver ambiguidade, nomes e arquivos efetivos. Zero casos executados nunca comprova sucesso, mesmo com `--passWithNoTests`. Evite `vitest --changed` sem comprovar a seleção.
- `pnpm --filter <pacote> test:int <arquivo>` já inclui o filtro `int.test.ts` e pode rodar todas as integrações. `pnpm --filter <pacote> exec vitest run` sem filtro abrange o pacote, inclusive integrações onde houver. Na raiz, `pnpm test` (unitários), `pnpm test:int` (integrações) e `pnpm typecheck` usam Turbo no monorepo. `pnpm lint` verifica o repositório.

## Preserve cada garantia afetada

Prefira unitários para combinações puras. Para garantias de PostgreSQL use Testcontainers, sem mocks ou banco de desenvolvimento. Confira `docker info` antes. Selecione conforme o risco:

- RLS entre empresas, menor privilégio, unidade, papel, usuário, permissões adicionais, folha e dados sensíveis, autenticação, sessão e revogação durante a operação.
- Centavos, atomicidade financeira, soft delete, auditoria, origem, integridade de schema e migrations, contratos compartilhados.
- Idempotência, concorrência e última vaga com conexões independentes, trava e revalidação na gravação, retentativas, reprocessamento e falha após commit.

## Evidência entre agentes

Use o chat para mudanças simples e os relatórios e registros de progresso existentes no fluxo delegado. Registre tarefa/rodada, árvore ou versão, comando, escopo efetivo, resultado, contagem relevante e motivo de invalidação quando houver. Informe nível e motivo ao concluir. Preserve saída conferível sem segredos.

Para mudanças de comportamento o implementador entrega vermelho, verde e conclusão. Orquestrador e verificador conferem saída e diff até a árvore avaliada. Reutilize com origem explícita apenas se teste, código exercitado, dependências transitivas, fixtures, configuração, schema e ambiente relevantes continuarem compatíveis. Mudança compartilhada exige reavaliar consumidores. Após uma correção, complete apenas a parte afetada do nível 2. Execute só as verificações faltantes ou invalidadas. Para `verification-before-completion`, confira evidência atual de cada afirmação e diferencie execução própria da relatada.

Nunca repita o mesmo comando sem edição entre execuções, nem disfarce repetição mudando argumentos. Diferencie código, teste, fixture e `AMBIENTE`. Em bloqueio ambiental, registre a causa, não repita a suíte e prossiga com verificações independentes. Investigue instabilidade, corrija dentro do escopo e reteste os afetados, preservando os demais resultados válidos. Sem retries para obter verde, `skip`, `only`, comentários ou exclusões para reduzir a suíte. Evals pagos só com autorização do Luís.
