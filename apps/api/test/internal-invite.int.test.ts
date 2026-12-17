import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadEnv } from "@app/config/env";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { composeInvite, inviteInternalStaff, runInviteCli } from "../src/scripts/internal-invite";
import { type AuthHarness, MINUTE, ORIGIN, startAuthHarness } from "./support/auth-harness";

/** Convite da equipe por script (F10a, C7, C8): composição, banco e papéis reais. */
let h: AuthHarness;
let mailDir: string;

beforeAll(async () => {
  h = await startAuthHarness();
});

afterAll(async () => {
  await h?.stop();
});

beforeEach(async () => {
  await h.reset();
  // A trilha do convite aponta para o usuário: sem limpar, os testes que apagam usuários falham.
  await h.db.admin.query("delete from internal_audit");
  h.internalStaff.clear();
  mailDir = await mkdtemp(join(tmpdir(), "convite-"));
  return () => rm(mailDir, { recursive: true, force: true });
});

const STAFF = ["ana@produto.com.br", "bia@produto.com.br", "caio@produto.com.br"];

const source = (overrides: Record<string, string | undefined> = {}) => ({
  NODE_ENV: "test",
  APP_URL: ORIGIN,
  API_URL: "http://localhost:4000",
  DATABASE_URL: h.db.urls.app,
  DATABASE_ADMIN_URL: h.db.urls.admin,
  DATABASE_AUTH_URL: h.db.urls.auth,
  DATABASE_INTERNAL_URL: h.db.urls.internal,
  AUTH_SECRET: "segredo-de-teste-com-mais-de-32-caracteres",
  INTERNAL_STAFF_EMAILS: STAFF.join(","),
  DEV_MAIL_DIR: mailDir,
  ...overrides,
});

async function cli(argv: string[], overrides: Record<string, string | undefined> = {}) {
  const lines: string[] = [];
  const code = await runInviteCli(argv, source(overrides), {
    out: (line) => lines.push(line),
    err: (line) => lines.push(line),
  });
  return { code, text: lines.join("\n") };
}

async function mails(): Promise<{ to: string; url: string }[]> {
  const files = await readdir(mailDir);
  return Promise.all(
    files.map(async (file) => JSON.parse(await readFile(join(mailDir, file), "utf8"))),
  );
}

const usersWith = async (email: string) =>
  (await h.db.admin.query("select id, name, phone_e164 from users where email = $1", [email])).rows;

const userCount = async () =>
  (await h.db.admin.query("select count(*)::int as n from users")).rows[0].n as number;

const tokenOf = (url: string) => new URL(url).hash.replace("#token=", "");

async function invite(email: string, name: string) {
  const warnings: string[] = [];
  const composed = composeInvite(loadEnv(source()), (message) => warnings.push(message));
  try {
    return { result: await inviteInternalStaff(composed.deps, { email, name }), warnings };
  } finally {
    await composed.close();
  }
}

describe("convite da equipe interna", () => {
  it("ciclo completo: convite, link, senha definida e login sem empresa", async () => {
    const email = "ana@produto.com.br";
    const run = await cli(["  Ana@Produto.com.br ", "Ana", "Souza"]);
    expect(run.code, run.text).toBe(0);
    expect(run.text).toContain("Usuário criado");

    expect(await usersWith(email)).toEqual([
      { id: expect.any(String), name: "Ana Souza", phone_e164: null },
    ]);
    const [mail, ...others] = await mails();
    expect(others).toEqual([]);
    expect(mail?.to).toBe(email);
    const token = tokenOf(mail?.url ?? "");
    expect(token).not.toBe("");
    // Nem o link nem o token saem no terminal.
    expect(run.text).not.toContain(token);
    expect(run.text).not.toContain("redefinir-senha");

    h.internalStaff.add(email);
    const password = "senha-da-equipe-2026";
    const reset = await h.post("/api/recovery/reset", { token, password });
    expect(reset.statusCode, reset.body).toBeLessThan(300);
    const login = await h.signInPassword(email, password);
    expect(login.statusCode, login.body).toBe(200);
    const me = await h.me(h.sessionCookie(login));
    expect(me.json()).toMatchObject({ access: "internal", internalStaff: true });
  });

  it("o convite entra na trilha interna só com ids, antes do envio do link", async () => {
    const email = "trilha@produto.com.br";
    h.internalStaff.add(email);
    const first = await cli([email, "Trilha"], { INTERNAL_STAFF_EMAILS: email });
    expect(first.code, first.text).toBe(0);
    const [user] = await usersWith(email);
    h.clock.advance(2 * MINUTE);
    await cli([email, "Trilha"], { INTERNAL_STAFF_EMAILS: email });

    const rows = (
      await h.db.admin.query(
        "select actor_user_id, action, tenant_id, target, metadata from internal_audit order by created_at",
      )
    ).rows;
    expect(rows).toEqual([
      {
        actor_user_id: user.id,
        action: "staff.invite",
        tenant_id: null,
        target: user.id,
        metadata: { existing: false },
      },
      {
        actor_user_id: user.id,
        action: "staff.invite",
        tenant_id: null,
        target: user.id,
        metadata: { existing: true },
      },
    ]);
    expect(JSON.stringify(rows)).not.toContain(email);
  });

  it("sem a trilha o convite não cria o link: a trilha vem antes do envio", async () => {
    const email = "semtrilha@produto.com.br";
    await h.db.admin.query(
      "create or replace function bloqueia_trilha() returns trigger language plpgsql as $$ begin raise exception 'sem trilha'; end $$",
    );
    await h.db.admin.query(
      "create trigger bloqueia_trilha before insert on internal_audit for each row execute function bloqueia_trilha()",
    );
    try {
      const run = await cli([email, "Sem Trilha"], { INTERNAL_STAFF_EMAILS: email });
      expect(run.code).toBe(1);
      expect(run.text).toContain("Falha no convite");
    } finally {
      await h.db.admin.query("drop trigger bloqueia_trilha on internal_audit");
    }
    expect(await mails()).toEqual([]);
  });

  it("e-mail que já tem usuário: `existing`, sem duplicar, com link novo", async () => {
    const email = "bia@produto.com.br";
    expect(await invite(email, "Bia")).toEqual({ result: "created", warnings: [] });
    // Limite de envio do fluxo da F1c: um link por minuto.
    h.clock.advance(2 * MINUTE);
    expect(await invite(email, "Outro Nome")).toEqual({ result: "existing", warnings: [] });
    expect(await usersWith(email)).toEqual([
      { id: expect.any(String), name: "Bia", phone_e164: null },
    ]);
    expect(await mails()).toHaveLength(2);
  });

  it("usuário com vínculo em empresa: avisa sem citar a empresa e segue", async () => {
    const { email } = await h.createUser({ email: "caio@produto.com.br" });
    const { result, warnings } = await invite(email, "Caio");
    expect(result).toBe("existing");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/já está ligado a uma empresa/);
    expect(warnings[0]).not.toContain("Restaurante");
    expect(await mails()).toHaveLength(1);
  });

  it("e-mail fora da lista: erro, sem criar usuário nem enviar", async () => {
    const before = await userCount();
    const run = await cli(["intruso@fora.com", "Intruso"]);
    expect(run.code).toBe(1);
    expect(run.text).toContain("não está em INTERNAL_STAFF_EMAILS");
    expect(await userCount()).toBe(before);
    expect(await mails()).toEqual([]);
  });

  it("lista vazia: erro, sem criar nada", async () => {
    const before = await userCount();
    const run = await cli(["ana@produto.com.br", "Ana"], { INTERNAL_STAFF_EMAILS: "" });
    expect(run.code).toBe(1);
    expect(run.text).toContain("INTERNAL_STAFF_EMAILS está vazia");
    expect(await userCount()).toBe(before);
    expect(await mails()).toEqual([]);
  });

  it("sem e-mail, sem nome ou com opção desconhecida: mostra o uso", async () => {
    for (const argv of [[], ["ana@produto.com.br"], ["ana@produto.com.br", "  "], ["--x", "a"]]) {
      const run = await cli(argv);
      expect(run.code, argv.join(" ")).toBe(1);
      expect(run.text).toContain("Uso: pnpm internal:invite <email> <nome>");
    }
    expect(await mails()).toEqual([]);
  });

  it("segundo pedido em menos de um minuto: diz que o link não saiu", async () => {
    await h.db.admin.query("delete from users where email = 'ana@produto.com.br'");
    expect((await cli(["ana@produto.com.br", "Ana"])).code).toBe(0);
    const again = await cli(["ana@produto.com.br", "Ana"]);
    expect(again.code).toBe(1);
    expect(again.text).toContain("o link não saiu");
    expect(await usersWith("ana@produto.com.br")).toHaveLength(1);
    expect(await mails()).toHaveLength(1);
  });

  it("falha no envio do e-mail: erro, sem mostrar o link", async () => {
    await h.db.admin.query("delete from users where email = 'ana@produto.com.br'");
    // Um arquivo no lugar da pasta: gravar o e-mail falha.
    const file = join(mailDir, "arquivo");
    await writeFile(file, "x");
    const run = await cli(["ana@produto.com.br", "Ana"], { DEV_MAIL_DIR: file });
    expect(run.code).toBe(1);
    expect(run.text).toContain("o link não saiu");
    expect(run.text).not.toContain("token");
    expect(run.text).not.toContain("redefinir-senha");
  });

  it("produção sem `--confirm` é recusada antes de qualquer escrita", async () => {
    const before = await userCount();
    const production = {
      NODE_ENV: "production",
      DATABASE_INGEST_URL: h.db.urls.ingest,
      DATABASE_INTERNAL_URL: h.db.urls.internal,
      WHATSAPP_PHONE_NUMBER_ID: "x",
      WHATSAPP_ACCESS_TOKEN: "x",
      WHATSAPP_APP_SECRET: "x",
      WHATSAPP_VERIFY_TOKEN: "x",
      ANTHROPIC_API_KEY: "x",
      OPENAI_API_KEY: "x",
      S3_ENDPOINT: "x",
      S3_BUCKET: "x",
      S3_ACCESS_KEY_ID: "x",
      S3_SECRET_ACCESS_KEY: "x",
    };
    const refused = await cli(["ana@produto.com.br", "Ana"], production);
    expect(refused.code).toBe(1);
    expect(refused.text).toContain("--confirm");
    // Confirmada, ainda para no envio de e-mail, que só existe a partir da F8.
    const confirmed = await cli(["ana@produto.com.br", "Ana", "--confirm"], production);
    expect(confirmed.code).toBe(1);
    expect(confirmed.text).toContain("sem serviço de e-mail configurado (F8)");
    expect(await userCount()).toBe(before);
    expect(await mails()).toEqual([]);
  });

  it("variável faltando: diz o nome, nunca o valor", async () => {
    const run = await cli(["ana@produto.com.br", "Ana"], { DATABASE_AUTH_URL: undefined });
    expect(run.code).toBe(1);
    expect(run.text).toContain("DATABASE_AUTH_URL");
    expect(run.text).not.toContain("postgres://");
  });
});
