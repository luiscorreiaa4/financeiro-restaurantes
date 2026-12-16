import { z } from "zod";
import { ApiError, createApiClient } from "@/lib/api/client";

/** `second_factor`: a senha está certa, mas a sessão só abre depois do código (F10a, RF38.Obs1). */
export type PasswordSignIn = "signed_in" | "second_factor";

export type AuthClient = {
  sendCode(email: string): Promise<void>;
  signInWithCode(input: { email: string; otp: string; rememberMe: boolean }): Promise<void>;
  signInWithPassword(input: {
    email: string;
    password: string;
    rememberMe: boolean;
  }): Promise<PasswordSignIn>;
  /** Segundo passo com o código do app autenticador. */
  verifyTotp(code: string): Promise<void>;
  /** Segundo passo com um código de reserva (diferencia maiúsculas). */
  verifyBackupCode(code: string): Promise<void>;
  signOut(): Promise<void>;
  /** Pede o link de recuperação por e-mail (RF03.R1): a resposta é a mesma para qualquer e-mail. */
  requestPasswordReset(email: string): Promise<void>;
  /** Conclui a recuperação com o token do link e a senha nova (RF03, DD-27). */
  resetPassword(input: { token: string; password: string }): Promise<void>;
};

const anyJson = z.unknown();
const twoFactorChallenge = z.object({ twoFactorRedirect: z.literal(true) });

/** Cliente das rotas de acesso. O navegador fala com o próprio web, que repassa /api/* (cookie de primeira parte). */
export function createAuthClient(fetchImpl?: typeof fetch): AuthClient {
  const api = createApiClient({ baseUrl: "", fetch: fetchImpl });
  return {
    async sendCode(email) {
      await api.post(
        "/api/auth/email-otp/send-verification-otp",
        { email, type: "sign-in" },
        anyJson,
      );
    },
    async signInWithCode(input) {
      await api.post("/api/auth/sign-in/email-otp", input, anyJson);
    },
    async signInWithPassword(input) {
      const body = await api.post("/api/auth/sign-in/email", input, anyJson);
      return twoFactorChallenge.safeParse(body).success ? "second_factor" : "signed_in";
    },
    async verifyTotp(code) {
      await api.post("/api/auth/two-factor/verify-totp", { code }, anyJson);
    },
    async verifyBackupCode(code) {
      await api.post("/api/auth/two-factor/verify-backup-code", { code }, anyJson);
    },
    async signOut() {
      await api.post("/api/auth/sign-out", {}, anyJson);
    },
    async requestPasswordReset(email) {
      await api.post("/api/recovery/request", { email }, anyJson);
    },
    async resetPassword(input) {
      await api.post("/api/recovery/reset", input, anyJson);
    },
  };
}

const errorBodySchema = z.object({ code: z.string(), message: z.string() });

const FALLBACKS: Record<string, string> = {
  INVALID_OTP: "Código incorreto ou vencido. Confira os 6 dígitos ou peça um novo.",
  OTP_EXPIRED: "O código expirou. Peça um novo.",
  TOO_MANY_ATTEMPTS: "Muitas tentativas com este código. Peça um novo.",
  INVALID_EMAIL_OR_PASSWORD: "E-mail ou senha incorretos.",
  PASSWORD_LOCKED: "Muitas tentativas. Use o código ou tente de novo em 15 minutos.",
  TOO_MANY_REQUESTS: "Muitas tentativas. Aguarde um pouco e tente de novo.",
  INVALID_EMAIL: "Informe um e-mail válido.",
  INVALID_TOKEN: "Link inválido ou expirado. Peça um novo.",
  SAME_PASSWORD: "A nova senha não pode ser igual à atual.",
  NO_PASSWORD: "Você ainda não tem senha. Defina uma pelo link enviado ao e-mail.",
  PASSWORD_TOO_SHORT: "A senha precisa ter de 8 a 64 caracteres.",
  PASSWORD_TOO_LONG: "A senha precisa ter de 8 a 64 caracteres.",
  PASSWORD_NEEDS_LETTER_AND_DIGIT: "A senha precisa ter letras e números.",
  PASSWORD_SAME_AS_EMAIL: "A senha não pode ser igual ao e-mail.",
};

const GENERIC = "Algo deu errado. Tente de novo.";
const OFFLINE = "Não foi possível falar com o servidor. Verifique sua conexão e tente de novo.";

/** Orientação de `NO_ACTIVE_UNIT` (RF02.CA10): texto fixo do painel, não o da API. */
export const NO_ACTIVE_UNIT_MESSAGE =
  "Sua empresa está sem unidade ativa. Peça ao dono da empresa para reativar uma unidade.";

/** Segundo passo: texto fixo por código, nunca a `message` da API. */
const SECOND_FACTOR_MESSAGES: Record<string, string> = {
  INVALID_CODE: "Código incorreto. Confira o app autenticador e tente de novo.",
  INVALID_BACKUP_CODE: "Código de reserva incorreto ou já usado.",
  INVALID_TWO_FACTOR_COOKIE: "A verificação expirou. Digite a senha de novo.",
  TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE: "Muitas tentativas. Digite a senha de novo.",
  ACCOUNT_TEMPORARILY_LOCKED: "Conta bloqueada por muitas tentativas. Tente de novo em 15 minutos.",
  TWO_FACTOR_NOT_ALLOWED: "Não foi possível concluir a verificação. Digite a senha de novo.",
  TOO_MANY_REQUESTS: "Muitas tentativas. Aguarde um pouco e tente de novo.",
  NO_ACTIVE_UNIT: NO_ACTIVE_UNIT_MESSAGE,
};

/** Código de erro da API (`code`), se a resposta trouxe um. */
export function authErrorCode(error: unknown): string | null {
  if (!(error instanceof ApiError)) return null;
  const body = errorBodySchema.safeParse(error.body);
  return body.success ? body.data.code : null;
}

/** Texto para o usuário: a `message` em português da API; se faltar, um texto por `code`. */
export function authErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 0) return OFFLINE;
    const body = errorBodySchema.safeParse(error.body);
    if (body.success) return body.data.message || FALLBACKS[body.data.code] || GENERIC;
  }
  return GENERIC;
}

export function secondFactorErrorMessage(error: unknown): string {
  if (error instanceof ApiError && error.status === 0) return OFFLINE;
  return SECOND_FACTOR_MESSAGES[authErrorCode(error) ?? ""] ?? GENERIC;
}
