import {
  type Clock,
  type CreateCompanyError,
  err,
  LEGAL_VERSIONS,
  type NewCompany,
  normalizeBrazilianPhone,
  ok,
  type Result,
  type SignupFieldErrors,
  TRIAL_DAYS,
  validateSignupInput,
} from "@app/core";
import { citiesForForm } from "./cities-for-form";
import { hashSignupEmail } from "./signup-hashing";

const DAY_MS = 24 * 60 * 60 * 1000;
/** `valid_from` do imposto é a data de criação neste fuso (F1b, spec). */
const SIGNUP_TIME_ZONE = "America/Sao_Paulo";

export interface CreateCompanyDeps {
  readonly repo: {
    createCompany(company: NewCompany): Promise<Result<{ tenantId: string }, CreateCompanyError>>;
  };
  /** Leitura do celular do usuário da sessão (`users`, já lida pelo `app_auth` desde a 0011). */
  readonly users: { findUserPhone(userId: string): Promise<string | null> };
  readonly clock: Clock;
  readonly newId: () => string;
}

export interface CreateCompanyInput {
  /** Usuário e e-mail da sessão já validada. */
  readonly userId: string;
  readonly email: string;
  /** Corpo: `owner` (só `phone`, obrigatório), `company`, `unit`, `terms`. */
  readonly form: Record<string, unknown>;
  readonly ip: string | undefined;
  readonly userAgent: string | undefined;
}

export type CreateCompanyFailure =
  | { readonly kind: "invalid_fields"; readonly fields: SignupFieldErrors }
  | { readonly kind: Exclude<CreateCompanyError, "contact_changed"> };

export type CreateCompany = (
  input: CreateCompanyInput,
) => Promise<Result<{ tenantId: string }, CreateCompanyFailure>>;

/** A recusa não leva o número gravado (DD-51 j). */
const phoneMismatch = (): CreateCompanyFailure => ({
  kind: "invalid_fields",
  fields: { "owner.phone": "phone_mismatch" },
});

/**
 * `POST /api/companies` ("Criar outra empresa", F1b, RF01.Obs4): o usuário logado vira Dono de
 * uma empresa nova. O celular é sempre pedido. Quem não tem (contador, DD-20) fica com o
 * digitado; quem já tem precisa digitar o mesmo, porque ele pode ter sido cadastrado por outro
 * Dono e é a identidade no WhatsApp (DD-51 j).
 */
export function createCreateCompany(deps: CreateCompanyDeps): CreateCompany {
  return async (input) => {
    const validated = validateSignupInput(input.form, "existing_user", {
      cities: await citiesForForm(input.form),
    });
    if (!validated.ok) return err({ kind: "invalid_fields", fields: validated.error });
    const form = validated.value;

    // O core já exige o celular neste modo; aqui é só para o tipo, e falha fechado.
    const phone = normalizeBrazilianPhone(form.owner.phoneE164 ?? "");
    if (!phone.ok) {
      return err({ kind: "invalid_fields", fields: { "owner.phone": "phone_required" } });
    }
    const { lookupCandidates } = phone.value;

    const currentPhone = await deps.users.findUserPhone(input.userId);
    if (currentPhone !== null && !lookupCandidates.includes(currentPhone)) {
      return err(phoneMismatch());
    }

    const now = deps.clock.now();
    const created = await deps.repo.createCompany({
      input: form,
      userId: input.userId,
      phoneE164ToSet: currentPhone === null ? phone.value.e164 : null,
      expectedContact: { email: input.email, phones: lookupCandidates },
      ids: { tenantId: deps.newId(), unitId: deps.newId(), membershipId: deps.newId() },
      now,
      trialEndsAt: new Date(now.getTime() + TRIAL_DAYS * DAY_MS),
      signupDate: deps.clock.today(SIGNUP_TIME_ZONE),
      legal: LEGAL_VERSIONS,
      emailHash: hashSignupEmail(input.email),
      ip: input.ip,
      userAgent: input.userAgent,
    });
    if (!created.ok) {
      return err(created.error === "contact_changed" ? phoneMismatch() : { kind: created.error });
    }
    return ok({ tenantId: created.value.tenantId });
  };
}
