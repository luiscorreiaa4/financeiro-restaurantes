import { eq } from "drizzle-orm";
import { users } from "../schema";
import type { Transaction } from "./client";

/** O contato pelo qual o usuário foi escolhido antes de ganhar o vínculo. */
export interface ExpectedContact {
  /** Já normalizado (minúsculas, sem espaços nas pontas). */
  readonly email: string | null;
  /** Variantes aceitas do celular; omitido quando o celular não importa (contador). */
  readonly phones?: readonly string[];
}

export class ContactChangedError extends Error {
  constructor() {
    super("o contato do usuário mudou antes do vínculo");
    this.name = "ContactChangedError";
  }
}

/**
 * Relê o contato DEPOIS do insert em `memberships`, na mesma transação, e desfaz tudo se mudou.
 * O insert trava a linha do usuário (FK, `for key share`) contra o `for update` da troca de
 * contato (`updateUserContact`): ou a troca já terminou e aparece aqui, ou ela espera esta
 * transação e enxerga o vínculo novo (DD-51 i).
 */
export async function assertContactUnchanged(
  tx: Transaction,
  userId: string,
  expected: ExpectedContact,
): Promise<void> {
  const [user] = await tx
    .select({ email: users.email, phone: users.phoneE164 })
    .from(users)
    .where(eq(users.id, userId));
  const phoneOk =
    expected.phones === undefined || (user?.phone != null && expected.phones.includes(user.phone));
  if (user === undefined || user.email !== expected.email || !phoneOk) {
    throw new ContactChangedError();
  }
}
