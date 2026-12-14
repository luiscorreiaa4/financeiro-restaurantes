import { accountAllows } from "@app/core";

/**
 * Quem vê o botão "Enviar nota (XML)" (RF31, P18): a ação `fiscal:send_xml` **e** conta gravável
 * (`allowedActions` não considera a situação da conta). Esconder é conforto: a API confere.
 */
export function canSendXml(
  allowedActions: readonly string[],
  accountStatus: Parameters<typeof accountAllows>[0],
  role: Parameters<typeof accountAllows>[1],
): boolean {
  return allowedActions.includes("fiscal:send_xml") && accountAllows(accountStatus, role).write;
}
