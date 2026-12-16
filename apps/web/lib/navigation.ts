import type { Action } from "@app/core";

/** `action` ausente = visível a todo usuário do painel (RF06; mapa do desenho da F2). */
export type NavItem = {
  readonly href: string;
  readonly label: string;
  readonly action?: Action;
  /** Só para a equipe do produto (`internalStaff` do `/api/me`), não é permissão do vínculo. */
  readonly staffOnly?: boolean;
};

export const NAV_ITEMS: readonly NavItem[] = [
  { href: "/lancamentos", label: "Lançamentos", action: "entry:view" },
  { href: "/dashboard", label: "Dashboard", action: "report:view" },
  { href: "/dre", label: "DRE", action: "report:view" },
  { href: "/exportacoes", label: "Exportações", action: "export:data" },
  { href: "/importacoes", label: "Importações", action: "import:data" },
  { href: "/configuracoes", label: "Configurações", action: "catalog:view" },
  // F1b: o usuário logado vira Dono de uma empresa nova (POST /api/companies).
  { href: "/nova-empresa", label: "Criar outra empresa" },
  // F10a (C21): quem é da equipe e também tem empresa sai do painel normal por aqui.
  { href: "/interno", label: "Painel interno", staffOnly: true },
];

/** Itens do menu que o usuário pode ver: `allowedActions` do contexto e `internalStaff`. */
export function visibleNavItems(
  allowedActions: readonly string[],
  internalStaff = false,
): readonly NavItem[] {
  return NAV_ITEMS.filter(
    (item) =>
      (item.action === undefined || allowedActions.includes(item.action)) &&
      (!item.staffOnly || internalStaff),
  );
}
