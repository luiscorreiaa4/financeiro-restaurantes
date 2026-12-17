/**
 * `pnpm internal:invite <email> <nome>`: convida uma pessoa da equipe para o painel interno
 * (RF38.Obs1; C7, C8). Cria o usuário sem vínculo, se não existir, e manda o link de definir senha
 * pelo mesmo caso de uso da F1c (DD-27). Nunca imprime senha, token ou link.
 */
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { type Env, EnvError, loadEnv } from "@app/config/env";
import { type EmailSender, isInternalStaff, normalizeEmail, parseStaffEmails } from "@app/core";
import {
  createAuthStore,
  createDatabase,
  createInternalAuditStore,
  createMemberDirectory,
  createPool,
  type MemberDirectory,
} from "@app/db";
import { z } from "zod";
import { createAuthEmailSender } from "../composition";
import { appOriginOf } from "../http/origin-guard";
import { createBackgroundTasks } from "../infra/auth/background-tasks";
import { createAuth, createAuthGateway } from "../infra/auth/create-auth";
import { createSystemClock } from "../infra/clock";
import { createRequestRecoveryLink } from "../modules/recovery/recover-password";

const USAGE = "Uso: pnpm internal:invite <email> <nome> [--confirm]";

const INVITE_MESSAGES = {
  invalid_input: "E-mail ou nome inválido. Nada foi criado.",
  empty_list:
    "INTERNAL_STAFF_EMAILS está vazia: cadastre os e-mails da equipe antes de convidar. Nada foi criado.",
  not_staff: "Este e-mail não está em INTERNAL_STAFF_EMAILS. Nada foi criado.",
  link_not_sent:
    "O usuário está cadastrado, mas o link não saiu. Há limite de envio (1 por minuto, 5 por hora): espere um pouco e rode o comando de novo.",
} as const;

export class InviteError extends Error {
  constructor(readonly code: keyof typeof INVITE_MESSAGES) {
    super(INVITE_MESSAGES[code]);
    this.name = "InviteError";
  }
}

export interface InviteInternalStaffDeps {
  readonly internalStaff: ReadonlySet<string>;
  readonly directory: Pick<
    MemberDirectory,
    "findUserIdByEmail" | "createEmailUser" | "hasMembershipElsewhere"
  >;
  /** Trilha interna do convite (RF38.Obs2): gravada antes do envio do link. */
  readonly recordInvite: (userId: string, existing: boolean) => Promise<void>;
  /** Pede o link de definir senha; `false` se o e-mail não saiu. */
  readonly sendLink: (email: string) => Promise<boolean>;
  readonly warn: (message: string) => void;
}

const inviteInput = z.object({
  email: z.string().transform(normalizeEmail).pipe(z.email()),
  name: z.string().trim().min(1),
});

/** Nenhuma empresa tem o id nulo: "vínculo em outra empresa" vira "vínculo em qualquer uma". */
const NO_TENANT = "00000000-0000-0000-0000-000000000000";

export async function inviteInternalStaff(
  deps: InviteInternalStaffDeps,
  input: { email: string; name: string },
): Promise<"created" | "existing"> {
  const parsed = inviteInput.safeParse(input);
  if (!parsed.success) throw new InviteError("invalid_input");
  const { email, name } = parsed.data;
  if (deps.internalStaff.size === 0) throw new InviteError("empty_list");
  if (!isInternalStaff(email, deps.internalStaff)) throw new InviteError("not_staff");

  const existing = await deps.directory.findUserIdByEmail(email);
  let userId: string;
  if (existing === null) {
    userId = await deps.directory.createEmailUser({ name, email });
  } else {
    userId = existing;
    if (await deps.directory.hasMembershipElsewhere(existing, NO_TENANT)) {
      // Permitido (C21), mas quem convida precisa saber.
      deps.warn("Atenção: este e-mail já está ligado a uma empresa. É o mesmo usuário e senha.");
    }
  }
  await deps.recordInvite(userId, existing !== null);
  if (!(await deps.sendLink(email))) throw new InviteError("link_not_sent");
  return existing === null ? "created" : "existing";
}

/** Composição do script: o papel `app_auth` e o fluxo de recuperação de senha da API. */
export function composeInvite(
  env: Env,
  warn: (message: string) => void,
): { deps: InviteInternalStaffDeps; close(): Promise<void> } {
  if (env.DATABASE_AUTH_URL === undefined) {
    throw new Error("DATABASE_AUTH_URL é obrigatória para o convite (papel app_auth)");
  }
  if (env.AUTH_SECRET === undefined) {
    throw new Error("AUTH_SECRET é obrigatória para o convite");
  }
  if (env.DATABASE_INTERNAL_URL === undefined) {
    throw new Error("DATABASE_INTERNAL_URL é obrigatória para o convite (trilha interna)");
  }
  // Antes de qualquer escrita: em produção, sem serviço de e-mail, recusa aqui.
  const email = createAuthEmailSender(env);
  let sent = false;
  const trackedEmail: EmailSender = {
    ...email,
    async sendPasswordResetLink(message) {
      await email.sendPasswordResetLink(message);
      sent = true;
    },
  };
  const pool = createPool(env.DATABASE_AUTH_URL);
  const internalPool = createPool(env.DATABASE_INTERNAL_URL);
  const audit = createInternalAuditStore(createDatabase(internalPool));
  const db = createDatabase(pool);
  const clock = createSystemClock();
  const store = createAuthStore(db, clock);
  const background = createBackgroundTasks({
    // Só o tipo do erro: a mensagem pode trazer e-mail ou parâmetros do SQL (regra 9).
    onError: (error) =>
      warn(`Falha no envio do link (${error instanceof Error ? error.name : typeof error}).`),
    onDrop: () => warn("Envio do link descartado: fila cheia."),
  });
  const internalStaff = parseStaffEmails(env.INTERNAL_STAFF_EMAILS);
  const auth = createAuth({
    pool,
    store,
    email: trackedEmail,
    clock,
    secret: env.AUTH_SECRET,
    baseUrl: env.APP_URL,
    trustedOrigins: [appOriginOf(env.APP_URL)],
    secureCookies: env.NODE_ENV !== "development",
    background,
    internalStaff,
  });
  const gateway = createAuthGateway(auth, { store, clock, background, internalStaff });
  const requestLink = createRequestRecoveryLink({ gateway });
  return {
    deps: {
      internalStaff,
      directory: createMemberDirectory(db),
      // Quem roda o script é o operador do servidor, sem identidade no sistema: o ator da trilha é a
      // própria pessoa convidada. Só o id, nunca o e-mail.
      recordInvite: (userId, existing) =>
        audit.record({
          actorUserId: userId,
          action: "staff.invite",
          target: userId,
          metadata: { existing },
        }),
      async sendLink(address) {
        sent = false;
        await requestLink({ email: address });
        // O fluxo envia em segundo plano: espera terminar para saber se saiu.
        await background.drain();
        return sent;
      },
      warn,
    },
    async close() {
      await background.drain();
      await Promise.all([pool.end(), internalPool.end()]);
    },
  };
}

function parseCommand(
  argv: readonly string[],
): { email: string; name: string; confirm: boolean } | null {
  try {
    const { values, positionals } = parseArgs({
      args: [...argv],
      options: { confirm: { type: "boolean", default: false } },
      allowPositionals: true,
    });
    const [email, ...rest] = positionals;
    // O nome pode chegar partido em vários argumentos (aspas perdidas no caminho até o script).
    const name = rest.join(" ").trim();
    if (email === undefined || name === "") return null;
    return { email, name, confirm: values.confirm };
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

export async function runInviteCli(
  argv: readonly string[],
  source: Record<string, string | undefined>,
  io: { out(line: string): void; err(line: string): void },
): Promise<number> {
  const command = parseCommand(argv);
  if (command === null) {
    io.err(USAGE);
    return 1;
  }

  let env: Env;
  let composed: ReturnType<typeof composeInvite>;
  try {
    env = loadEnv(source);
    if (env.NODE_ENV === "production" && !command.confirm) {
      io.err("NODE_ENV=production: para convidar em produção, repita o comando com --confirm.");
      return 1;
    }
    composed = composeInvite(env, (message) => io.err(message));
  } catch (error) {
    // Mensagens fixas da configuração: só nomes de variáveis, nunca valores.
    io.err(error instanceof EnvError || error instanceof Error ? error.message : "Falha.");
    return 1;
  }

  try {
    const result = await inviteInternalStaff(composed.deps, command);
    io.out(result === "created" ? "Usuário criado." : "Usuário já existia.");
    io.out("Link para definir a senha enviado ao e-mail informado (vale 30 minutos).");
    if (env.NODE_ENV !== "production") {
      io.out(`Em desenvolvimento o e-mail é um arquivo em ${resolve(env.DEV_MAIL_DIR)}`);
    }
    io.out("Depois de definir a senha, ative o segundo fator em /interno/ativar.");
    return 0;
  } catch (error) {
    io.err(
      error instanceof InviteError
        ? error.message
        : `Falha no convite (${describeFailure(error)}).`,
    );
    return 1;
  } finally {
    await composed.close();
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runInviteCli(process.argv.slice(2), process.env, {
    out: (line) => console.log(line),
    err: (line) => console.error(line),
  });
}
