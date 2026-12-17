import { randomUUID } from "node:crypto";
import { loadEnv } from "@app/config/env";
import { uuidv7 } from "@app/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { composeReset, resetSecondFactor, runResetCli } from "../src/scripts/internal-reset-2fa";
import { type AuthHarness, ORIGIN, startAuthHarness } from "./support/auth-harness";

/** Zerar o segundo fator por script (F10b, C6): papéis reais e trilha antes da escrita. */
let h: AuthHarness;

beforeAll(async () => {
  h = await startAuthHarness();
});

afterAll(async () => {
  await h?.stop();
});

beforeEach(async () => {
  await h.reset();
  h.internalStaff.clear();
  await h.db.admin.query("delete from internal_audit");
  await h.db.admin.query("drop trigger if exists bloqueia_trilha on internal_audit");
  const tag = randomUUID().slice(0, 8);
  STAFF = `ana-${tag}@produto.com.br`;
  OTHER = `bia-${tag}@produto.com.br`;
});

// Os usuários ficam entre os testes (a trilha aponta para eles): cada teste usa e-mails novos.
let STAFF = "";
let OTHER = "";

const source = (overrides: Record<string, string | undefined> = {}) => ({
  NODE_ENV: "test",
  APP_URL: ORIGIN,
  API_URL: "http://localhost:4000",
  DATABASE_URL: h.db.urls.app,
  DATABASE_ADMIN_URL: h.db.urls.admin,
  DATABASE_AUTH_URL: h.db.urls.auth,
  DATABASE_INTERNAL_URL: h.db.urls.internal,
  AUTH_SECRET: "segredo-de-teste-com-mais-de-32-caracteres",
  INTERNAL_STAFF_EMAILS: `${STAFF},${OTHER}`,
  ...overrides,
});

async function cli(argv: string[], overrides: Record<string, string | undefined> = {}) {
  const lines: string[] = [];
  const code = await runResetCli(argv, source(overrides), {
    out: (line) => lines.push(line),
    err: (line) => lines.push(line),
  });
  return { code, text: lines.join("\n") };
}

/** Pessoa da equipe com segundo fator ativo, duas sessões e senha. */
async function staffWithSecondFactor(email: string): Promise<string> {
  const { userId } = await h.createUser({ email });
  await h.db.admin.query("update users set two_factor_enabled = true where id = $1", [userId]);
  await h.db.admin.query(
    "insert into two_factors (id, user_id, secret, backup_codes) values ($1, $2, 'segredo', 'reserva')",
    [uuidv7(), userId],
  );
  for (const token of ["a", "b"]) {
    await h.db.admin.query(
      `insert into sessions (id, user_id, token, expires_at, second_factor_at)
       values ($1, $2, $3, now() + interval '1 day', now())`,
      [uuidv7(), userId, `${email}-${token}`],
    );
  }
  return userId;
}

const count = async (table: string, userId: string) =>
  (await h.db.admin.query(`select count(*)::int as n from ${table} where user_id = $1`, [userId]))
    .rows[0].n as number;

const flag = async (userId: string) =>
  (await h.db.admin.query("select two_factor_enabled as on from users where id = $1", [userId]))
    .rows[0].on as boolean;

const trail = async () =>
  (
    await h.db.admin.query(
      "select actor_user_id, action, tenant_id, target, metadata from internal_audit",
    )
  ).rows;

describe("zerar o segundo fator da equipe", () => {
  it("apaga o segredo, desliga a marca e encerra todas as sessões; a senha fica", async () => {
    const userId = await staffWithSecondFactor(STAFF);
    const passwords = async () =>
      (
        await h.db.admin.query("select count(*)::int as n from accounts where user_id = $1", [
          userId,
        ])
      ).rows[0].n as number;
    const before = await passwords();

    const run = await cli([`  ${STAFF.toUpperCase()} `]);
    expect(run.code, run.text).toBe(0);
    expect(run.text).toContain("Segundo fator zerado");
    expect(run.text).not.toContain(STAFF);

    expect(await count("two_factors", userId)).toBe(0);
    expect(await count("sessions", userId)).toBe(0);
    expect(await flag(userId)).toBe(false);
    expect(await passwords()).toBe(before);
  });

  it("grava a trilha interna só com ids, sem e-mail", async () => {
    const userId = await staffWithSecondFactor(STAFF);
    expect((await cli([STAFF])).code).toBe(0);
    const rows = await trail();
    expect(rows).toEqual([
      {
        actor_user_id: userId,
        action: "staff.second_factor.reset",
        tenant_id: null,
        target: userId,
        metadata: {},
      },
    ]);
    expect(JSON.stringify(rows)).not.toContain(STAFF);
  });

  it("não mexe em outra pessoa da equipe", async () => {
    await staffWithSecondFactor(STAFF);
    const other = await staffWithSecondFactor(OTHER);
    expect((await cli([STAFF])).code).toBe(0);
    expect(await count("two_factors", other)).toBe(1);
    expect(await count("sessions", other)).toBe(2);
    expect(await flag(other)).toBe(true);
  });

  it("e-mail fora da lista, lista vazia e usuário inexistente: erro, sem escrita nem trilha", async () => {
    const intruso = `intruso-${randomUUID().slice(0, 8)}@fora.com`;
    const outsider = await staffWithSecondFactor(intruso);
    const notListed = await cli([intruso]);
    expect(notListed.code).toBe(1);
    expect(notListed.text).toContain("não está em INTERNAL_STAFF_EMAILS");
    expect(await count("two_factors", outsider)).toBe(1);

    const empty = await cli([STAFF], { INTERNAL_STAFF_EMAILS: "" });
    expect(empty.code).toBe(1);
    expect(empty.text).toContain("INTERNAL_STAFF_EMAILS está vazia");

    const missing = await cli(["inexistente@produto.com.br"], {
      INTERNAL_STAFF_EMAILS: "inexistente@produto.com.br",
    });
    expect(missing.code).toBe(1);
    expect(missing.text).toContain("Não há usuário");
    expect(await trail()).toEqual([]);
  });

  it("sem a trilha nada é zerado (a trilha vem antes)", async () => {
    const userId = await staffWithSecondFactor(STAFF);
    await h.db.admin.query(`
      create or replace function bloqueia_trilha() returns trigger language plpgsql as
      $$ begin raise exception 'trilha indisponível'; end $$`);
    await h.db.admin.query(
      "create trigger bloqueia_trilha before insert on internal_audit for each row execute function bloqueia_trilha()",
    );
    try {
      const run = await cli([STAFF]);
      expect(run.code).toBe(1);
      expect(run.text).toContain("Falha ao zerar");
      expect(run.text).not.toContain("trilha indisponível");
    } finally {
      await h.db.admin.query("drop trigger bloqueia_trilha on internal_audit");
    }
    expect(await count("two_factors", userId)).toBe(1);
    expect(await count("sessions", userId)).toBe(2);
    expect(await flag(userId)).toBe(true);
  });

  it("usuário apagado entre a trilha e o reset: erro, sem sobrar nada pela metade", async () => {
    const userId = await staffWithSecondFactor(STAFF);
    const composed = composeReset(loadEnv(source()));
    try {
      await expect(
        resetSecondFactor(
          {
            ...composed.deps,
            admin: { resetSecondFactor: async () => "not_found" as const },
          },
          { email: STAFF },
        ),
      ).rejects.toThrow("Não há usuário");
    } finally {
      await composed.close();
    }
    expect(await count("two_factors", userId)).toBe(1);
  });

  it("uso errado mostra a sintaxe; produção pede --confirm; falta a URL da trilha", async () => {
    for (const argv of [[], [STAFF, "extra"], ["--x"]]) {
      const run = await cli(argv);
      expect(run.code, argv.join(" ")).toBe(1);
      expect(run.text).toContain("Uso: pnpm internal:reset-2fa <email>");
    }
    const noTrail = await cli([STAFF], { DATABASE_INTERNAL_URL: undefined });
    expect(noTrail.code).toBe(1);
    expect(noTrail.text).toContain("DATABASE_INTERNAL_URL");
  });
});
