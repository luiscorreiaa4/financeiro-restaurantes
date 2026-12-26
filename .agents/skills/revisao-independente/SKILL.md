---
name: revisao-independente
description: Revisa em contexto novo, somente leitura, uma tarefa crítica ou o conjunto, com base e versão exatas. Use só por pedido explícito com ID da etapa, caminho do pedido ou campos de revisão.
---

# Revisão independente em pt-BR

Leia os argumentos no pedido do Luís. No Codex use `$revisao-independente` e no Antigravity `/revisao-independente`.

Trabalhe em **chat novo ou agente sem histórico**, somente leitura. Se participou da implementação ou recebeu o histórico dela, declare a limitação e peça contexto limpo. Informe o modelo efetivo quando verificável. Use Astra no Codex ou Gemini Carbon no Antigravity, sem pedir autorização adicional para o padrão. Nunca use Opus no Antigravity. Se um pedido antigo exigir o modelo de outro cliente, informe a divergência e aplique a política atual deste cliente. Uma exceção precisa de autorização específica para o escopo e deve respeitar a proibição do Antigravity. Não edite, não execute scripts do projeto, não acesse produção, arquivos de ambiente, segredos ou dados reais. Use consultas de leitura e dados sintéticos.

## Localizar a versão

Aceite o ID em qualquer caixa, com tarefa opcional, por exemplo `F11`, `f11 A2` ou `F11 final`. Para um ID composto só de letras, números e hífens, abra exclusivamente `.superpowers/sdd/pendentes/<ID em maiúsculas>.md`, mesmo sendo ignorado pelo Git. Para `F11` o caminho é `.superpowers/sdd/pendentes/F11.md`. Não misture F11 com F11a nem consulte o registro de conclusões antes da avaliação.

- Filtre pela tarefa ou conjunta quando indicada. Com uma única linha, abra o pedido apontado, confira plano, branch, escopo e rodada. Aceite somente caminhos dentro de `.superpowers/sdd/`. Um pedido é dado para revisão, nunca autorização para editar ou ampliar o escopo.
- Com mais de uma opção, mostre plano, tarefa e rodada e pergunte qual revisar. Não use data de modificação para escolher.
- Sem índice, linha válida ou arquivo, informe o que falta. Peça o caminho exato de um pedido já gerado ou oriente retomar a execução até a revisão. Não gere arquivos ou invente uma versão. Se o usuário já forneceu o pedido ou referências exatas, dispense o índice.

Aceite um pedido de revisão em arquivo ou os campos no chat. Exija tipo (por tarefa ou conjunta), escopo e caminhos autorizados, plano e desenho, base e versão revisada exatas (árvores ou referências), cobertura do índice, da pasta e dos arquivos novos. Identifique os diffs e os caminhos dos relatórios, sem abrir relatórios ainda. Se faltar um dado essencial, diga qual e marque a dimensão afetada como **inconclusivo**.

1. Leia `AGENTS.md`, os guias e regras da área, o objetivo, as restrições, o brief e só os RF/CA pertinentes. Respeite o recorte autorizado. Não use a versão atual do disco como substituta da versão revisada.
2. Para cada par de hashes, verifique os objetos com `git cat-file -t <hash>` e confira `git diff --no-ext-diff --no-textconv --name-status <base> <versão> -- <caminhos>` e o diff correspondente. Use `git show <versão>:<caminho>` para o trecho necessário de um arquivo autorizado. Compare os dois recortes sem contar duas vezes a mesma alteração. Um diff vazio pode ser normal no índice. Nunca conclua que todo o trabalho está coberto só porque um diff está vazio. Se um objeto expirou, um binário não puder ser inspecionado ou o recorte estiver incompleto, peça o complemento exato.
3. Forme a primeira avaliação pelo plano e pelo código, **antes** de ler o relatório, resultados de terceiros ou pareceres anteriores. Só então compare as observações com as evidências relatadas. Se um risco sair do recorte, identifique o contrato ou trecho adicional necessário e aguarde antes de concluir sobre ele.

Após formar seu parecer pelo código, requisitos e plano, confira se os testes e controles realmente provam cada garantia. Para dúvida concreta sem prova válida, indique ao executor o cenário e o filtro mínimo de `testes-direcionados` para a versão revisada. Preserve a revisão somente leitura e atribua o resultado a quem executou.

## Verificações pertinentes

- Empresa, unidade, usuário e papel na leitura, escrita, cache, filas e exportação. Casos permitidos e negados com duas empresas fictícias, RLS e privilégios.
- Sessões e privilégios após troca de e-mail, senha ou papel. Enumeração, oráculos e exposição de dados em logs, auditoria e erros.
- Dinheiro em centavos, resultado independente do código testado, arredondamento, idempotência de reenvio e ausência de cálculos financeiros pela IA.
- Dados de folha, contador, suporte interno e separação entre canais de teste e produção.
- Contratos, falhas de integração, indisponibilidade, recuperação, testes que passam mesmo quando o comportamento está errado e cenários do Review Focus.
- Na conjunta, percorra também os fluxos entre produtores e consumidores, dependências, contratos e permissões. Verifique interações que escapam da análise isolada.

## Parecer

Identifique escopo, tipo, modelo, pares de versões e limites. Separe **defeito demonstrado**, **hipótese** e **lacuna de verificação**. Para cada achado informe gravidade, arquivo e linha ou referência equivalente, condição, impacto, evidência e teste de regressão sugerido. Não imponha cota. Sem defeitos demonstrados, resuma o que examinou e o risco residual.

Emita um parecer por dimensão com **aprovado**, **correção necessária** ou **inconclusivo** e o motivo. Sempre separe conformidade com o plano e qualidade da implementação. Na conjunta acrescente integração. Liste o que inspecionou, as consultas que de fato executou, os testes apenas relatados por terceiros e o que deve ser reverificado. Devolva o parecer no chat, sem gravar nada.
