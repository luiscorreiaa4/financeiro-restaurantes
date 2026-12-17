// Autorização do dono para a equipe ler lançamentos (RF38.R3, C14, C15).

/** A autorização dura 24 horas. */
export const SUPPORT_ACCESS_DURATION_MS = 86_400_000;

/** Vigente: não revogada e ainda não vencida. No instante do vencimento já não vale. */
export function isGrantActive(
  grant: { readonly expiresAt: Date; readonly revokedAt: Date | null },
  now: Date,
): boolean {
  return grant.revokedAt === null && grant.expiresAt.getTime() > now.getTime();
}

/** Autorizar (ou renovar) agora vale por 24 h a partir de agora. */
export function nextGrantExpiry(now: Date): Date {
  return new Date(now.getTime() + SUPPORT_ACCESS_DURATION_MS);
}
