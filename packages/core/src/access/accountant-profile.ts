import type { DomainError } from "../errors/domain-errors";
import { fail } from "../errors/domain-errors";
import type { Result } from "../errors/result";
import { ok } from "../errors/result";

// Dados profissionais do contador (RF36). Os dois são opcionais.

export const ACCOUNTING_OFFICE_MAX = 120;
export const CRC_MAX = 20;

export interface AccountantProfile {
  readonly office: string | null;
  readonly crc: string | null;
}

function blankToNull(value: string | null): string | null {
  const trimmed = value?.trim() ?? "";
  return trimmed === "" ? null : trimmed;
}

/** Apara as pontas, transforma vazio em nulo e confere o limite de cada campo. */
export function validateAccountantProfile(
  input: AccountantProfile,
): Result<AccountantProfile, DomainError> {
  const office = blankToNull(input.office);
  if (office !== null && office.length > ACCOUNTING_OFFICE_MAX) {
    return fail("InvalidAccountingOffice");
  }
  const crc = blankToNull(input.crc);
  if (crc !== null && crc.length > CRC_MAX) return fail("InvalidCrc");
  return ok({ office, crc });
}
