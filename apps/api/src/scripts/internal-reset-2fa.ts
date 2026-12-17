/**
 * `pnpm internal:reset-2fa <email>`: zera o segundo fator de uma pessoa da equipe que perdeu o app
 * autenticador (F10b, C6). Apaga o segredo e os códigos de reserva, desliga a marca e encerra todas
 * as sessões da pessoa. A senha não muda: ela entra de novo e ativa o segundo fator em
 * `/interno/ativar`. A trilha interna é gravada ANTES (sem trilha, nada é zerado). Nunca imprime
 * e-mail, segredo ou código.
 */
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { type Env, EnvError, loadEnv } from "@app/config/env";
import { isInternalStaff, normalizeEmail, parseStaffEmails } from "@app/core";
import {
  createDatabase,
  createInternalAuditStore,
  createMemberDirectory,
  createPool,
  createStaffAdmin,
} from "@app/db";

const USAGE = "Uso: pnpm internal:reset-2fa <email> [--confirm]";

const RESET_MESSAGES = {
  invalid_input: "E-mail inválido. Nada foi alterado.",
  empty_list: "INTERNAL_STAFF_EMAILS está vazia: nada a zerar. Nada foi alterado.",
  not_staff: "Este e-mail não está em INTERNAL_STAFF_EMAILS. Nada foi alterado.",
  not_found: "Não há usuário com este e-mail. Nada foi alterado.",
} as const;

export class ResetError extends Error {
  constructor(readonly code: keyof typeof RESET_MESSAGES) {
    super(RESET_MESSAGES[code]);
    this.name = "ResetError";
  }
}

export interface ResetSecondFactorDeps {
  readonly internalStaff: ReadonlySet<string>;
  readonly directory: { findUserIdByEmail(email: string): Promise<string | null> };
  readonly audit: ReturnType<typeof createInternalAuditStore>;
  readonly admin: ReturnType<typeof createStaffAdmin>;
}

export async function resetSecondFactor(
  deps: ResetSecondFactorDeps,
  input: { email: string },
): Promise<void> {
  const email = normalizeEmail(input.email);
  if (!email.includes("@")) throw new ResetError("invalid_input");
  if (deps.internalStaff.size === 0) throw new ResetError("empty_list");
  if (!isInternalStaff(email, deps.internalStaff)) throw new ResetError("not_staff");
  const userId = await deps.directory.findUserIdByEmail(email);
  if (userId === null) throw new ResetError("not_found");
  // Quem roda o script é o operador do servidor, sem identidade no sistema: o ator da trilha é a
  // própria pessoa afetada. Só o id, nunca o e-mail.
  await deps.audit.record({
    actorUserId: userId,
    action: "staff.second_factor.reset",
    target: userId,
  });
  if ((await deps.admin.resetSecondFactor(userId)) === "not_found") {
    throw new ResetError("not_found");
  }
}

export function composeReset(env: Env): { deps: ResetSecondFactorDeps; close(): Promise<void> } {
  if (env.DATABASE_AUTH_URL === undefined) {
    throw new Error("DATABASE_AUTH_URL é obrigatória (papel app_auth)");
  }
  if (env.DATABASE_INTERNAL_URL === undefined) {
    throw new Error("DATABASE_INTERNAL_URL é obrigatória (papel app_internal, para a trilha)");
  }
  const authPool = createPool(env.DATABASE_AUTH_URL);
  const internalPool = createPool(env.DATABASE_INTERNAL_URL);
  const authDb = createDatabase(authPool);
  return {
    deps: {
      internalStaff: parseStaffEmails(env.INTERNAL_STAFF_EMAILS),
      directory: createMemberDirectory(authDb),
      audit: createInternalAuditStore(createDatabase(internalPool)),
      admin: createStaffAdmin(authDb),
    },
    async close() {
      await Promise.all([authPool.end(), internalPool.end()]);
    },
  };
}

function parseCommand(argv: readonly string[]): { email: string; confirm: boolean } | null {
  try {
    const { values, positionals } = parseArgs({
      args: [...argv],
      options: { confirm: { type: "boolean", default: false } },
      allowPositionals: true,
    });
    const [email, ...rest] = positionals;
    if (email === undefined || rest.length > 0) return null;
    return { email, confirm: values.confirm };
  } catch {
    return null;
  }
}

/** Erro inesperado: só tipo e código, porque a mensagem do Drizzle leva os parâmetros do SQL. */
function describeFailure(error: unknown): string {
  if (!(error instanceof Error)) return typeof error;
  const { code } = (error.cause ?? error) as { code?: unknown };
  return typeof code === "string" ? `${error.name} ${code}` : error.name;
}

export async function runResetCli(
  argv: readonly string[],
  source: Record<string, string | undefined>,
  io: { out(line: string): void; err(line: string): void },
): Promise<number> {
  const command = parseCommand(argv);
  if (command === null) {
    io.err(USAGE);
    return 1;
  }
  let composed: ReturnType<typeof composeReset>;
  try {
    const env = loadEnv(source);
    if (env.NODE_ENV === "production" && !command.confirm) {
      io.err("NODE_ENV=production: para zerar em produção, repita o comando com --confirm.");
      return 1;
    }
    composed = composeReset(env);
  } catch (error) {
    io.err(error instanceof EnvError || error instanceof Error ? error.message : "Falha.");
    return 1;
  }
  try {
    await resetSecondFactor(composed.deps, command);
    io.out("Segundo fator zerado e sessões encerradas. A senha não mudou.");
    io.out("A pessoa entra com a senha e ativa de novo o segundo fator em /interno/ativar.");
    return 0;
  } catch (error) {
    io.err(
      error instanceof ResetError ? error.message : `Falha ao zerar (${describeFailure(error)}).`,
    );
    return 1;
  } finally {
    await composed.close();
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runResetCli(process.argv.slice(2), process.env, {
    out: (line) => console.log(line),
    err: (line) => console.error(line),
  });
}
