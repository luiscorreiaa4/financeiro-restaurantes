import { type Actor, type DomainError, planAccountantInvite } from "@app/core";
import type { AccountantInviteBody } from "@app/core/contracts";
import type { AccessRepo, AccountantRecord, MemberDirectory } from "@app/db";
import { isUniqueViolation, uuidv7 } from "@app/db";

export interface InviteAccountantDeps {
  readonly accountants: Pick<AccessRepo, "inviteAccountant" | "listAccountants">;
  readonly directory: Pick<MemberDirectory, "findUserIdByEmail">;
  readonly now: () => Date;
}

/** Quem convida: sempre do contexto revalidado, nunca do corpo. */
export interface InviteAccountantCaller {
  readonly tenantId: string;
  readonly inviterUserId: string;
  readonly inviter: Actor;
}

export type InviteAccountantOutcome =
  | { readonly kind: "ok"; readonly value: AccountantRecord }
  | { readonly kind: "domain"; readonly error: DomainError }
  | { readonly kind: "already_member" };

/**
 * Convite do contador (RF36). O e-mail é o login: quem já tem conta com ele ganha só o vínculo
 * desta empresa, sem mudar nome nem outro dado, e o resultado é igual ao de um e-mail novo
 * (o dono não descobre que o e-mail já tinha conta).
 */
export function createInviteAccountant(deps: InviteAccountantDeps) {
  return async function inviteAccountant(
    caller: InviteAccountantCaller,
    input: AccountantInviteBody,
  ): Promise<InviteAccountantOutcome> {
    const email = input.email.trim().toLowerCase();
    const now = deps.now();
    const planFor = (accountantUserId: string) =>
      planAccountantInvite({
        inviter: caller.inviter,
        inviterUserId: caller.inviterUserId,
        accountantUserId,
        displayName: input.name,
        email,
        acceptedPayrollNotice: input.acceptedPayrollNotice,
        // O contador vê todas as unidades e não tem unidade padrão: nada a conferir.
        tenantUnitIds: [],
        now,
      });

    // Ensaio ainda sem usuário: aviso e nome são conferidos antes de gravar qualquer coisa (CA03).
    const checked = planFor("");
    if (!checked.ok) return { kind: "domain", error: checked.error };
    // O e-mail do usuário achado pode ser trocado antes do vínculo: aí a busca recomeça, uma vez.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const existing = await deps.directory.findUserIdByEmail(email);
      const userId = existing ?? uuidv7();
      const plan = planFor(userId);
      if (!plan.ok) return { kind: "domain", error: plan.error };

      const result = await deps.accountants
        .inviteAccountant(caller.tenantId, plan.value, email, existing === null)
        .catch((error: unknown) => {
          // Outro convite criou o contato após a busca. O SAVEPOINT desfez o INSERT.
          if (existing === null && isUniqueViolation(error, "users_email_unique"))
            return "contact_changed" as const;
          throw error;
        });
      if (result === "contact_changed") continue;
      if (!result.created) return { kind: "already_member" };
      const record = (await deps.accountants.listAccountants(caller.tenantId)).find(
        (item) => item.userId === userId,
      );
      if (record === undefined) throw new Error("convite recém-criado não encontrado");
      return { kind: "ok", value: record };
    }
    throw new Error("o e-mail do convidado mudou duas vezes durante o convite");
  };
}
