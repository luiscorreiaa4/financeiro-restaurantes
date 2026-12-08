import { type Actor, can } from "../permissions/permissions";

/**
 * Quem abre as linhas, os totais, o mapeamento e a prévia de um lote (RF35, RF06.R3): o dono, o
 * gerente com VER_FOLHA e, em lote sem folha, quem o criou. Os demais veem só as contagens. Quem
 * criou e perdeu VER_FOLHA também. `hasSensitiveRows` é calculado no banco e falha fechado
 * (categoria que não se resolve conta como sensível).
 */
export function canSeeImportRows(
  viewer: { readonly userId: string; readonly actor: Actor },
  createdBy: string,
  hasSensitiveRows: boolean,
): boolean {
  // O contador vê folha nos lançamentos (DD-04), mas não importa nem abre a prévia.
  const seesPayroll =
    viewer.actor.role !== "accountant" &&
    can(viewer.actor, "entry:view", { categoryIsSensitive: true, isOwnEntry: true });
  return seesPayroll || (viewer.userId === createdBy && !hasSensitiveRows);
}
