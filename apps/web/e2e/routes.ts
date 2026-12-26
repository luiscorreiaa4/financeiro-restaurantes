// Páginas do grupo `(app)` que o E2E percorre na matriz de rotas por estado de sessão (A6).
// `lib/routes-list.test.ts` (Vitest) compara esta lista com as `page.tsx` de `app/(app)/` no disco:
// página nova sem entrada aqui faz aquele teste falhar. Segmento dinâmico entra com o mesmo
// colchete do disco (ex.: `/lancamentos/[id]`); o E2E troca `[id]` por um valor de exemplo
// (`concreteRoute`). Hoje a única rota dinâmica em `(app)` é `/importacoes/[id]`.
export const APP_ROUTES = [
  "/",
  "/bem-vindo",
  "/configuracoes",
  "/configuracoes/acesso-do-suporte",
  "/configuracoes/assinatura",
  "/configuracoes/canais-de-venda",
  "/configuracoes/categorias",
  "/configuracoes/colaboradores",
  "/configuracoes/formas-de-pagamento",
  "/configuracoes/fornecedores",
  "/configuracoes/imposto",
  "/configuracoes/primeiros-passos",
  "/configuracoes/unidades",
  "/dashboard",
  "/dre",
  "/empresas",
  "/exportacoes",
  "/importacoes",
  "/importacoes/[id]",
  "/importacoes/nova",
  "/lancamentos",
  "/lancamentos/lixeira",
  "/lancamentos/novo",
  "/nova-empresa",
  "/perfil",
] as const;

/** URL visitável de uma entrada da lista: segmentos `[x]` viram um valor de exemplo. */
export function concreteRoute(route: string): string {
  return route.replace(/\[[^\]]+\]/g, "exemplo");
}
