import {
  type AccountantProfile,
  type Clock,
  describeDevice,
  type EmailSender,
  normalizeEmail,
  normalizePersonName,
  type PasswordError,
  validateAccountantProfile,
  validatePassword,
} from "@app/core";
import type { AccountantProfileRepo, AuthStore } from "@app/db";
import type { BackgroundTasks } from "../../infra/auth/background-tasks";
import type { AuthGateway, AuthSession } from "../auth/check-session";
import { type AuditFailureReporter, recordAuditSafely } from "../auth/record-audit-safely";

export type ProfileErrorCode =
  | "NO_PASSWORD"
  | "INVALID_PASSWORD"
  | "SAME_PASSWORD"
  | "INVALID_NAME"
  | "not_accountant"
  | "invalid_accounting_office"
  | "invalid_crc"
  | "PASSWORD_TOO_SHORT"
  | "PASSWORD_TOO_LONG"
  | "PASSWORD_NEEDS_LETTER_AND_DIGIT"
  | "PASSWORD_SAME_AS_EMAIL";

/** Falha prevista do perfil; a rota responde com o código e o status dele (400 na maioria). */
export class ProfileError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "ProfileError";
  }
}

export interface ProfileView {
  readonly name: string;
  readonly email: string;
  readonly hasPassword: boolean;
  /** `null` para quem não tem vínculo de contador em vigor (RF36). */
  readonly accountantProfile: AccountantProfile | null;
  /** Nunca leva token nem id: só o que a tela mostra (RF02.R8). */
  readonly sessions: readonly { device: string; lastUsedAt: string; current: boolean }[];
}

/** IP e navegador da conexão, para a auditoria. */
export interface AuditContext {
  readonly ip?: string | undefined;
  readonly userAgent?: string | undefined;
}

export interface ProfileService {
  get(session: AuthSession): Promise<ProfileView>;
  updateName(session: AuthSession, name: string): Promise<void>;
  /** Escritório e CRC do contador (RF36); valem para a pessoa, em todas as empresas. */
  updateAccountant(session: AuthSession, input: AccountantProfile): Promise<void>;
  changePassword(
    session: AuthSession,
    input: AuditContext & { currentPassword: string; newPassword: string },
  ): Promise<void>;
  /** Pede o link de recuperação ao e-mail da sessão; quem conclui é a tela de nova senha (DD-27). */
  requestPasswordLink(session: AuthSession, audit: AuditContext): Promise<void>;
  revokeOtherSessions(session: AuthSession, audit: AuditContext): Promise<void>;
}

export interface ProfileServiceDeps {
  readonly store: Pick<
    AuthStore,
    | "getPasswordHash"
    | "setPasswordHash"
    | "listSessions"
    | "deleteSessionsExcept"
    | "updateUserName"
    | "recordAudit"
  >;
  readonly accountantProfiles: AccountantProfileRepo;
  readonly gateway: Pick<AuthGateway, "hashPassword" | "verifyPassword" | "requestPasswordLink">;
  readonly email: Pick<EmailSender, "sendSecurityNotice">;
  readonly background: Pick<BackgroundTasks, "run">;
  readonly clock: Clock;
  /** Falha do registro de auditoria depois da troca já feita: só vai para o log (DD-30). */
  readonly onAuditFailure?: AuditFailureReporter;
}

const NAME_MAX = 120;

const PASSWORD_CODES: Record<PasswordError, ProfileErrorCode> = {
  too_short: "PASSWORD_TOO_SHORT",
  too_long: "PASSWORD_TOO_LONG",
  needs_letter_and_digit: "PASSWORD_NEEDS_LETTER_AND_DIGIT",
  same_as_email: "PASSWORD_SAME_AS_EMAIL",
};

const auditFields = (audit: AuditContext) => ({
  ...(audit.ip !== undefined ? { ip: audit.ip } : {}),
  ...(audit.userAgent !== undefined ? { userAgent: audit.userAgent } : {}),
});

/**
 * Perfil do usuário logado (F1c, RF02): nome, senha, sessões e, para o contador, escritório e CRC.
 * O e-mail e o usuário vêm sempre da sessão, nunca do corpo da requisição.
 */
export function createProfileService(deps: ProfileServiceDeps): ProfileService {
  const { store, gateway } = deps;

  function validateNewPassword(password: string, email: string): void {
    const policy = validatePassword({ password, email });
    if (!policy.ok) throw new ProfileError(PASSWORD_CODES[policy.error]);
  }

  /**
   * Encerra as outras sessões ANTES de gravar a senha: se isto falhar, nada mudou; se a gravação falhar depois, só se perderam sessões (seguro). Na ordem
   * inversa, uma falha deixava a senha trocada com as sessões antigas vivas (RF02.CA09).
   */
  async function revokeOthersBeforeWrite(session: AuthSession): Promise<void> {
    await store.deleteSessionsExcept(session.userId, session.sessionId);
  }

  /** Depois de gravar a senha: revoga de novo (janela de sessão aberta no meio), audita e avisa. */
  async function finishPasswordChange(
    session: AuthSession,
    event: "password_changed" | "password_set",
    audit: AuditContext,
  ): Promise<void> {
    await store.deleteSessionsExcept(session.userId, session.sessionId);
    await recordAuditSafely(
      event,
      () => store.recordAudit({ event, userId: session.userId, ...auditFields(audit) }),
      deps.onAuditFailure,
    );
    const to = normalizeEmail(session.email);
    const at = deps.clock.now();
    deps.background.run(() => deps.email.sendSecurityNotice({ to, kind: "password-changed", at }));
  }

  return {
    async get(session) {
      const [hash, sessions, accountantProfile] = await Promise.all([
        store.getPasswordHash(session.userId),
        store.listSessions(session.userId, deps.clock.now()),
        deps.accountantProfiles.readAccountantProfile(session.userId),
      ]);
      return {
        name: session.name,
        email: session.email,
        hasPassword: hash !== null,
        accountantProfile,
        sessions: sessions.map((item) => ({
          device: describeDevice(item.userAgent),
          lastUsedAt: item.updatedAt.toISOString(),
          current: item.id === session.sessionId,
        })),
      };
    },

    async updateName(session, name) {
      // Limpa invisíveis antes do limite: o tamanho vale para o nome gravado (DD-32 item 4).
      const normalized = normalizePersonName(name);
      if (normalized === null || normalized.length > NAME_MAX)
        throw new ProfileError("INVALID_NAME");
      await store.updateUserName(session.userId, normalized);
      await recordAuditSafely(
        "name_changed",
        () => store.recordAudit({ event: "name_changed", userId: session.userId }),
        deps.onAuditFailure,
      );
    },

    async updateAccountant(session, input) {
      // A gravação não confere o papel: a conferência é esta, antes de qualquer outra coisa.
      if ((await deps.accountantProfiles.readAccountantProfile(session.userId)) === null) {
        throw new ProfileError("not_accountant");
      }
      const profile = validateAccountantProfile(input);
      if (!profile.ok) {
        throw new ProfileError(
          profile.error.code === "InvalidCrc" ? "invalid_crc" : "invalid_accounting_office",
        );
      }
      await deps.accountantProfiles.updateAccountantProfile(session.userId, profile.value);
    },

    async changePassword(session, input) {
      const hash = await store.getPasswordHash(session.userId);
      if (hash === null) throw new ProfileError("NO_PASSWORD");
      if (!(await gateway.verifyPassword({ hash, password: input.currentPassword }))) {
        throw new ProfileError("INVALID_PASSWORD");
      }
      validateNewPassword(input.newPassword, normalizeEmail(session.email));
      if (await gateway.verifyPassword({ hash, password: input.newPassword })) {
        throw new ProfileError("SAME_PASSWORD");
      }
      const newHash = await gateway.hashPassword(input.newPassword);
      await revokeOthersBeforeWrite(session);
      await store.setPasswordHash(session.userId, newHash);
      await finishPasswordChange(session, "password_changed", input);
    },

    async requestPasswordLink(session, audit) {
      await gateway.requestPasswordLink({
        email: normalizeEmail(session.email),
        ...auditFields(audit),
      });
    },

    async revokeOtherSessions(session, audit) {
      await store.deleteSessionsExcept(session.userId, session.sessionId);
      await store.recordAudit({
        event: "other_sessions_revoked",
        userId: session.userId,
        ...auditFields(audit),
      });
    },
  };
}
