// Quem é da equipe do produto e por quanto tempo vale o segundo fator (RF38.Obs1).
import { normalizeEmail } from "../auth/auth-policy";

/** A sessão interna vale 12 h a partir do segundo fator. */
export const INTERNAL_SESSION_MAX_AGE_MS = 43_200_000;

/** `INTERNAL_STAFF_EMAILS`: e-mails separados por vírgula. */
export function parseStaffEmails(raw: string | undefined): ReadonlySet<string> {
  return new Set((raw ?? "").split(",").map(normalizeEmail).filter(Boolean));
}

export function isInternalStaff(email: string, staff: ReadonlySet<string>): boolean {
  return staff.has(normalizeEmail(email));
}

/** Sem data, com data inválida ou no futuro, não vale. */
export function hasFreshSecondFactor(at: Date | null, now: Date): boolean {
  if (at === null) return false;
  const age = now.getTime() - at.getTime();
  return age >= 0 && age < INTERNAL_SESSION_MAX_AGE_MS;
}
