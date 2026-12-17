import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import { type Clock, EMAIL_CHANGE, type EmailSender, isInternalStaff } from "@app/core";
import type { InternalOwnerEmailBody } from "@app/core/contracts";
import {
  type createOwnerEmailChangeStore,
  type OwnerEmailConfirmResult,
  type OwnerEmailRequestResult,
  uuidv7,
} from "@app/db";

/** O código não chegou ao e-mail novo: o pedido foi marcado como sem uso. */
export class OwnerEmailSendError extends Error {
  constructor() {
    super("falha ao enviar o código da troca de e-mail");
    this.name = "OwnerEmailSendError";
  }
}

/**
 * HMAC-SHA256 do código, com chave derivada do segredo de autenticação (`AUTH_SECRET`, sem
 * variável nova) e presa ao pedido: o mesmo código em outro pedido dá outro hash. Só o hash é
 * guardado (6 dígitos sem o segredo não se desfazem de um dump do banco).
 */
export function createOwnerEmailCodeHasher(secret: string) {
  if (secret === "") throw new Error("segredo vazio para o código da troca de e-mail");
  const key = createHmac("sha256", secret).update("owner-email-change:v1").digest();
  const hash = (changeId: string, code: string) =>
    createHmac("sha256", key).update(`${changeId}:${code}`).digest("hex");
  return {
    hash,
    /** Comparação em tempo constante; hash guardado malformado nunca confere. */
    matches(changeId: string, code: string, stored: string): boolean {
      const expected = Buffer.from(hash(changeId, code), "hex");
      const actual = Buffer.from(stored, "hex");
      return actual.length === expected.length && timingSafeEqual(actual, expected);
    },
  };
}

/** Código de 6 dígitos do gerador criptográfico (nunca `Math.random`). */
export function newOwnerEmailCode(): string {
  return String(randomInt(0, 10 ** EMAIL_CHANGE.codeLength)).padStart(EMAIL_CHANGE.codeLength, "0");
}

export type OwnerEmailRequestOutcome = OwnerEmailRequestResult;

export type OwnerEmailConfirmOutcome =
  | { kind: "confirmed"; confirmedAt: Date }
  | Exclude<OwnerEmailConfirmResult, { kind: "confirmed" }>;

/**
 * Troca do e-mail do dono pelo suporte (RF03.Obs2 e Obs3, C12, C19). O código vai só ao e-mail
 * novo e nunca à resposta, à trilha ou ao log. Depois da troca, os dois endereços recebem aviso;
 * se o envio falhar a troca já valeu e só o tipo do erro vai ao log.
 */
export function createOwnerEmailChange(deps: {
  store: Pick<ReturnType<typeof createOwnerEmailChangeStore>, "request" | "expire" | "confirm">;
  email: Pick<EmailSender, "sendAccessCode" | "sendSecurityNotice">;
  hasher: ReturnType<typeof createOwnerEmailCodeHasher>;
  clock: Pick<Clock, "now">;
  /** `INTERNAL_STAFF_EMAILS`: e-mail ou usuário da equipe não troca por aqui. */
  internalStaff: ReadonlySet<string>;
  /** Só o tipo do erro: a mensagem do envio pode trazer o endereço. */
  log: { error(fields: Record<string, unknown>, message: string): void };
}) {
  const isStaffEmail = (email: string) => isInternalStaff(email, deps.internalStaff);
  return {
    async request(
      tenantId: string,
      actorUserId: string,
      body: InternalOwnerEmailBody,
    ): Promise<OwnerEmailRequestOutcome> {
      const changeId = uuidv7();
      const code = newOwnerEmailCode();
      const result = await deps.store.request({
        changeId,
        tenantId,
        userId: body.userId,
        newEmail: body.newEmail,
        codeHash: deps.hasher.hash(changeId, code),
        identityMethod: body.identityMethod,
        identityNote: body.identityNote,
        actorUserId,
        isStaffEmail,
      });
      if (result.kind !== "requested") return result;
      try {
        await deps.email.sendAccessCode({
          to: body.newEmail,
          code,
          purpose: "email-verification",
        });
      } catch (error) {
        deps.log.error(
          { errorName: error instanceof Error ? error.name : typeof error },
          "falha no envio do código da troca de e-mail do dono",
        );
        await deps.store.expire(changeId).catch(() => undefined);
        throw new OwnerEmailSendError();
      }
      return result;
    },

    async confirm(
      tenantId: string,
      actorUserId: string,
      input: { changeId: string; code: string },
    ): Promise<OwnerEmailConfirmOutcome> {
      const result = await deps.store.confirm({
        tenantId,
        changeId: input.changeId,
        actorUserId,
        isStaffEmail,
        matches: (stored) => deps.hasher.matches(input.changeId, input.code, stored),
      });
      if (result.kind !== "confirmed") return result;
      const at = deps.clock.now();
      const notices = [
        ...(result.previousEmail === null
          ? []
          : [{ to: result.previousEmail, kind: "email-changed-old" as const }]),
        { to: result.newEmail, kind: "email-changed-new" as const },
      ];
      const sent = await Promise.allSettled(
        notices.map(async (notice) => deps.email.sendSecurityNotice({ ...notice, at })),
      );
      for (const outcome of sent) {
        if (outcome.status === "rejected") {
          deps.log.error(
            {
              errorName:
                outcome.reason instanceof Error ? outcome.reason.name : typeof outcome.reason,
            },
            "aviso de troca de e-mail do dono falhou",
          );
        }
      }
      return { kind: "confirmed", confirmedAt: result.confirmedAt };
    },
  };
}
