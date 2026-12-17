// Troca do e-mail do dono pelo suporte (RF03.Obs2, Obs3; C12, C19).

/** Código ao e-mail novo: 6 dígitos, 15 minutos, 3 tentativas. */
export const EMAIL_CHANGE = { codeLength: 6, ttlMs: 900_000, maxAttempts: 3 } as const;

/** Como a equipe confirmou a identidade do dono (lista fechada; a nota livre fica à parte). */
export const IDENTITY_METHODS = ["video_call_document", "company_data_and_phone", "other"] as const;
export type IdentityMethod = (typeof IDENTITY_METHODS)[number];
