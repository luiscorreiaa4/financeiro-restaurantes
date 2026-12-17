import type { SignupInput } from "./signup-rules";

/**
 * Por que a gravação da conta foi recusada (unicidade pelo nome da restrição, comprovante, código
 * de indicação inexistente ou inativo, que não se distinguem: RF01.R14).
 */
export type CreateAccountError =
  | "receipt_invalid"
  | "cnpj_taken"
  | "phone_taken"
  | "email_taken"
  | "referral_code_not_found";

/** Tudo que a gravação atômica do autocadastro precisa (porta entre o caso de uso e o banco). */
export interface NewAccount {
  /** Formulário já validado em modo `new_user` (nome e celular presentes). */
  readonly input: SignupInput;
  /** E-mail normalizado, o mesmo do comprovante. */
  readonly email: string;
  /** Hash do comprovante; consumido na mesma transação (uso único). */
  readonly receiptHash: string;
  /** Hash da senha (mecanismo do Better Auth) ou `null` sem senha. */
  readonly passwordHash: string | null;
  /**
   * Código de indicação já normalizado (RF01.R14) ou `null` sem código. A gravação o resolve na
   * mesma transação e só aceita código existente e ativo; senão não cria nada.
   */
  readonly referralCode: string | null;
  /** UUID v7 gerados fora (os das linhas de catálogo são gerados no banco da app, também v7). */
  readonly ids: {
    readonly tenantId: string;
    readonly userId: string;
    readonly unitId: string;
    readonly membershipId: string;
  };
  readonly now: Date;
  readonly trialEndsAt: Date;
  /** Data do cadastro em America/Sao_Paulo ("YYYY-MM-DD"): início de `tax_settings`. */
  readonly signupDate: string;
  readonly legal: { readonly terms: string; readonly privacy: string; readonly dpa: string };
  /** Auditoria guarda o e-mail só em hash (regra 9). */
  readonly emailHash: string;
  readonly ip: string | undefined;
  readonly userAgent: string | undefined;
}

/**
 * Por que a gravação de outra empresa foi recusada: unicidade pelo nome da restrição, ou o
 * contato da conta mudou depois da conferência (`contact_changed`).
 */
export type CreateCompanyError = "cnpj_taken" | "phone_taken" | "contact_changed";

/**
 * Outra empresa para quem já está logado ("Criar outra empresa", F1b): sem usuário, sem conta
 * e sem comprovante. O usuário atual vira o Dono, com `preferred_at = now`.
 */
export interface NewCompany {
  /** Formulário já validado em modo `existing_user`. */
  readonly input: SignupInput;
  /** Usuário da sessão. */
  readonly userId: string;
  /**
   * Celular a gravar em `users.phone_e164` (o usuário não tinha; o Dono precisa de um) ou
   * `null` para não mexer no usuário.
   */
  readonly phoneE164ToSet: string | null;
  /**
   * O contato que a conta precisa ter quando o vínculo de Dono for gravado: o e-mail da sessão e
   * o celular confirmado no formulário, nas variantes com e sem o 9º dígito. O Dono de outra
   * empresa pode trocá-los enquanto o usuário só tem vínculo nela (DD-51 j).
   */
  readonly expectedContact: { readonly email: string; readonly phones: readonly string[] };
  readonly ids: {
    readonly tenantId: string;
    readonly unitId: string;
    readonly membershipId: string;
  };
  readonly now: Date;
  readonly trialEndsAt: Date;
  /** Data em America/Sao_Paulo ("YYYY-MM-DD"): início de `tax_settings`. */
  readonly signupDate: string;
  readonly legal: { readonly terms: string; readonly privacy: string; readonly dpa: string };
  /** Auditoria guarda o e-mail só em hash (regra 9). */
  readonly emailHash: string;
  readonly ip: string | undefined;
  readonly userAgent: string | undefined;
}
