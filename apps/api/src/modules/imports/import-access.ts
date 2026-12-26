import {
  type Actor,
  accountAllows,
  type CatalogSnapshot,
  can,
  resolvePanelContext,
} from "@app/core";
import type { PanelAccessStore } from "@app/db";

export interface ImportAuthority {
  readonly actor: Actor;
  readonly membershipId: string;
}

/**
 * Vínculo e ator ATUAL de quem enviou ou confirmou, para o job: precisa continuar com
 * `import:data`, acesso à unidade do lote e conta que grava (RF37). `null` na dúvida.
 */
export async function loadImportAuthority(
  access: PanelAccessStore,
  input: { tenantId: string; userId: string; unitId: string },
): Promise<ImportAuthority | null> {
  const { tenantId, unitId } = input;
  const resolution = resolvePanelContext(await access.listPanelMemberships(input.userId), {
    tenantId,
    unitId,
  });
  if (!resolution.ok || resolution.source !== "cookie") return null;
  const { context } = resolution;
  if (context.tenantId !== tenantId) return null;
  if (!can(context.actor, "import:data")) return null;
  if (!accountAllows(context.accountStatus, context.actor.role).write) return null;
  return { actor: context.actor, membershipId: context.membershipId };
}

/**
 * Ator ATUAL de quem enviou ou confirmou, para o job: precisa continuar com `import:data`, acesso à
 * unidade do lote e conta que grava (RF37). `null` na dúvida; nunca se usa um recorte mais largo.
 */
export async function loadImportActor(
  access: PanelAccessStore,
  input: { tenantId: string; userId: string; unitId: string },
): Promise<Actor | null> {
  const loaded = await loadImportAuthority(access, input);
  return loaded ? loaded.actor : null;
}

/** Pode lançar nesta categoria? Categoria preenchida que o cadastro não traz conta como sensível. */
export function canCreateInCategory(
  actor: Actor,
  catalog: CatalogSnapshot,
  unitId: string,
  categoryId: string | null,
): boolean {
  const categoryIsSensitive =
    categoryId !== null &&
    catalog.categories.find((category) => category.id === categoryId)?.isSensitive !== false;
  return can(actor, "entry:create", { unitId, categoryIsSensitive });
}
