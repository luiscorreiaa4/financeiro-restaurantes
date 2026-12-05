import { err, ok, type Result } from "../errors/result";
import { comparableCnpj } from "./cnpj";
import type { NfeDocument } from "./nfe";

export type NfeRecipientError =
  | "unsupported_purpose"
  | "outgoing"
  | "not_authorized"
  | "recipient_mismatch"
  | "unit_not_accessible";

/** cStat de nota autorizada (100) e autorizada fora de prazo (150). */
const AUTHORIZED_STATUSES: readonly string[] = ["100", "150"];

/**
 * Decide a que unidade a nota pertence (E14a, DD-48, P18). Ordem de precedência, da primeira
 * regra que recusa à que aceita:
 * 1. `tpNF` ou `finNFe` diferente de 1 → `unsupported_purpose`;
 * 2. emitente é a própria empresa ou uma unidade → `outgoing` (nota de saída);
 * 3. protocolo presente com cStat fora de 100 e 150 → `not_authorized`;
 * 4. destinatário ausente ou CPF → unidade atual, sem checar CNPJ. Vale também para o modelo 55
 *    (decisão intencional: nota de consumidor final sem CNPJ de destino é lançada como a foto);
 * 5. destinatário é CNPJ de unidade → essa unidade (havendo várias com o mesmo CNPJ, a primeira
 *    a que quem enviou tem acesso), ou `unit_not_accessible` se não tem acesso a nenhuma (RF12.R10);
 * 6. destinatário é o CNPJ da empresa → unidade atual;
 * 7. nenhum CNPJ cadastrado (empresa e unidades) → unidade atual com `missingCnpj`;
 * 8. senão → `recipient_mismatch`.
 * Toda saída que usa a unidade atual (4, 6 e 7) exige que ela esteja entre as de acesso de quem
 * enviou; senão `unit_not_accessible`. CNPJ se compara só pelos caracteres (sem máscara). Puro: quem chama traz os cadastros.
 */
export function checkNfeRecipient(input: {
  nfe: NfeDocument;
  tenantCnpj: string | null;
  units: readonly { id: string; cnpj: string | null }[];
  senderUnitId: string;
  senderUnitIds: readonly string[];
}): Result<{ unitId: string; missingCnpj: boolean }, { code: NfeRecipientError }> {
  const { nfe } = input;
  const fail = (code: NfeRecipientError) => err({ code });
  const current = (missingCnpj: boolean) =>
    input.senderUnitIds.includes(input.senderUnitId)
      ? ok({ unitId: input.senderUnitId, missingCnpj })
      : fail("unit_not_accessible");

  if (nfe.operation !== "1" || nfe.purpose !== "1") return fail("unsupported_purpose");

  const tenantCnpj = comparableCnpj(input.tenantCnpj);
  const unitCnpjs = input.units.map((unit) => ({ id: unit.id, cnpj: comparableCnpj(unit.cnpj) }));
  const issuer = comparableCnpj(nfe.issuer.cnpj);
  if (
    issuer !== null &&
    (issuer === tenantCnpj || unitCnpjs.some((unit) => unit.cnpj === issuer))
  ) {
    return fail("outgoing");
  }

  if (nfe.protocolStatus !== null && !AUTHORIZED_STATUSES.includes(nfe.protocolStatus)) {
    return fail("not_authorized");
  }

  if (nfe.recipient === null || "cpf" in nfe.recipient) return current(false);

  const recipient = comparableCnpj(nfe.recipient.cnpj);
  const matching = recipient === null ? [] : unitCnpjs.filter((item) => item.cnpj === recipient);
  if (matching.length > 0) {
    const reachable = matching.find((item) => input.senderUnitIds.includes(item.id));
    return reachable !== undefined
      ? ok({ unitId: reachable.id, missingCnpj: false })
      : fail("unit_not_accessible");
  }
  if (recipient !== null && recipient === tenantCnpj) return current(false);

  const anyRegistered = tenantCnpj !== null || unitCnpjs.some((item) => item.cnpj !== null);
  return anyRegistered ? fail("recipient_mismatch") : current(true);
}
