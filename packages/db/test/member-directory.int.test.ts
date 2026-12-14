import { normalizeBrazilianPhone } from "@app/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase } from "../src/client";
import { createMemberDirectory } from "../src/member-directory";
import { uuidv7 } from "../src/uuid";
import { startTestDatabase, type TestDatabase } from "./database";
import { createTenant, type TenantFixture } from "./fixtures";
import { runWhileHolding } from "./lock";

let db: TestDatabase;
let a: TenantFixture;
let b: TenantFixture;

beforeAll(async () => {
  db = await startTestDatabase();
  a = await createTenant(db.admin, "Restaurante A");
  b = await createTenant(db.admin, "Restaurante B");
});

afterAll(async () => {
  await db?.stop();
});

const directory = () => createMemberDirectory(createDatabase(db.auth));

let counter = 0;
const newPhone = () => `+55119${String(70000000 + ++counter)}`;

describe("MemberDirectory (papel app_auth)", () => {
  it("cria o usuário e o acha pelo celular e pelo e-mail normalizado", async () => {
    const phone = newPhone();
    const id = await directory().createUser({
      name: "Ana",
      phoneE164: phone,
      email: "ana.dir@exemplo.com",
    });
    expect(await directory().findUserByPhone([phone])).toEqual({
      id,
      email: "ana.dir@exemplo.com",
    });
    expect(await directory().findUserIdByEmail("  ANA.DIR@exemplo.com ")).toBe(id);
    expect(await directory().findUserIdByEmail("ninguem@exemplo.com")).toBeNull();
    expect(await directory().findUserByPhone([])).toBeNull();
    expect(await directory().findUserByPhone(["+5511900000001"])).toBeNull();
  });

  it("cria usuário sem e-mail", async () => {
    const phone = newPhone();
    const id = await directory().createUser({ name: "Beto", phoneE164: phone, email: null });
    expect(await directory().findUserByPhone([phone])).toEqual({ id, email: null });
  });

  it("createEmailUser normaliza o e-mail e cria sem celular", async () => {
    const id = await directory().createEmailUser({
      name: "Elisa",
      email: "  Elisa.Contadora@Exemplo.COM ",
    });
    const { rows } = await db.admin.query(
      "select name, email, phone_e164 from users where id = $1",
      [id],
    );
    expect(rows).toEqual([
      { name: "Elisa", email: "elisa.contadora@exemplo.com", phone_e164: null },
    ]);
  });

  it("Review Focus 3: e-mail com maiúsculas e espaços é o mesmo usuário, e criar de novo dá 23505", async () => {
    const id = await directory().createEmailUser({ name: "Conta", email: "conta@escritorio.com" });
    expect(await directory().findUserIdByEmail(" Conta@Escritorio.COM ")).toBe(id);
    const error = await directory()
      .createEmailUser({ name: "Outra", email: " Conta@Escritorio.COM " })
      .then(
        () => null,
        (e: { code?: string; cause?: { code?: string } }) => e,
      );
    expect(error?.cause?.code ?? error?.code).toBe("23505");
  });

  it("Review Focus 5: celular de 8 dígitos acha o usuário gravado com o 9º dígito", async () => {
    const withNine = "+5511987654321";
    const id = await directory().createUser({ name: "Carla", phoneE164: withNine, email: null });
    const typed = normalizeBrazilianPhone("(11) 8765-4321");
    if (!typed.ok) throw new Error("celular de teste inválido");
    expect(typed.value.lookupCandidates).toContain(withNine);
    expect((await directory().findUserByPhone(typed.value.lookupCandidates))?.id).toBe(id);
  });

  it("hasMembershipElsewhere: só conta vínculo em OUTRA empresa", async () => {
    expect(await directory().hasMembershipElsewhere(a.userId, a.tenantId)).toBe(false);
    expect(await directory().hasMembershipElsewhere(a.userId, b.tenantId)).toBe(true);
    expect(await directory().hasMembershipElsewhere(uuidv7(), a.tenantId)).toBe(false);
  });

  it("updateUserContact troca celular e e-mail, e limpa o e-mail com null", async () => {
    const phone = newPhone();
    const id = await directory().createUser({ name: "Dora", phoneE164: phone, email: null });
    const next = newPhone();
    await directory().updateUserContact(
      id,
      { phoneE164: next, email: "dora@exemplo.com" },
      a.tenantId,
    );
    expect((await directory().findUserByPhone([next]))?.id).toBe(id);
    expect(await directory().findUserByPhone([phone])).toBeNull();
    expect(await directory().findUserIdByEmail("dora@exemplo.com")).toBe(id);
    await directory().updateUserContact(id, { email: null }, a.tenantId);
    expect(await directory().findUserIdByEmail("dora@exemplo.com")).toBeNull();
    // Sem campos: não faz nada.
    await directory().updateUserContact(id, {}, a.tenantId);
    expect((await directory().findUserByPhone([next]))?.id).toBe(id);
  });

  /** Usuário com sessão, senha, um link de recuperação pendente e e-mail verificado. */
  async function userWithAccess(email: string) {
    const id = await directory().createUser({ name: "Com acesso", phoneE164: newPhone(), email });
    await db.admin.query("update users set email_verified = true where id = $1", [id]);
    await db.admin.query(
      `insert into sessions (id, user_id, token, expires_at)
       values ($1, $2, $3, now() + interval '1 day')`,
      [uuidv7(), id, uuidv7()],
    );
    await db.admin.query(
      `insert into accounts (id, account_id, provider_id, user_id, password)
       values ($1, $2::text, 'credential', $2::uuid, 'hash')`,
      [uuidv7(), id],
    );
    await db.admin.query(
      `insert into verifications (id, identifier, value, expires_at)
       values ($1, $2, $3, now() + interval '30 minutes')`,
      [uuidv7(), `reset-password:${uuidv7()}`, id],
    );
    return id;
  }

  async function accessOf(id: string) {
    const { rows } = await db.admin.query(
      `select
         (select count(*)::int from sessions where user_id = $1) as sessions,
         (select count(*)::int from accounts where user_id = $1) as credentials,
         (select count(*)::int from verifications
           where identifier like 'reset-password:%' and value = $1::text) as reset_links,
         (select email_verified from users where id = $1) as email_verified`,
      [id],
    );
    return rows[0];
  }

  const KEPT = { sessions: 1, credentials: 1, reset_links: 1, email_verified: true };
  const REVOKED = { sessions: 0, credentials: 0, reset_links: 0, email_verified: false };

  it.each([
    ["trocar", "novo.acesso@exemplo.com"],
    ["apagar", null],
  ])(
    "%s o e-mail apaga sessões, senha e links só daquele usuário (DD-51 i)",
    async (verb, next) => {
      const id = await userWithAccess(`${verb}.acesso@exemplo.com`);
      const other = await userWithAccess(`${verb}.vizinho@exemplo.com`);
      await directory().updateUserContact(id, { email: next }, a.tenantId);
      expect(await accessOf(id)).toEqual(REVOKED);
      expect(await accessOf(other)).toEqual(KEPT);
    },
  );

  it("celular novo ou o mesmo e-mail com outra caixa não apagam nada", async () => {
    const id = await userWithAccess("mantem.acesso@exemplo.com");
    await directory().updateUserContact(id, { phoneE164: newPhone() }, a.tenantId);
    await directory().updateUserContact(id, { email: "  Mantem.Acesso@Exemplo.COM " }, a.tenantId);
    await directory().updateUserContact(
      id,
      { phoneE164: newPhone(), email: "mantem.acesso@exemplo.com" },
      a.tenantId,
    );
    expect(await accessOf(id)).toEqual(KEPT);
  });

  it("troca recusada pelo banco não apaga nada (mesma transação)", async () => {
    const id = await userWithAccess("recusada.acesso@exemplo.com");
    await expect(
      directory().updateUserContact(
        id,
        { phoneE164: a.phone, email: "recusada.nova@exemplo.com" },
        a.tenantId,
      ),
    ).rejects.toThrow();
    expect(await accessOf(id)).toEqual(KEPT);
    expect(await directory().findUserIdByEmail("recusada.acesso@exemplo.com")).toBe(id);
  });

  const addMembershipSql =
    "insert into memberships (id, tenant_id, user_id, role, all_units) values ($1, $2, $3, 'accountant', true)";

  it.each([
    ["o e-mail", () => ({ email: "tomado.novo@exemplo.com" })],
    ["o celular", () => ({ phoneE164: newPhone() })],
  ])("com vínculo em outra empresa não troca %s e devolve shared", async (label, contact) => {
    const email = `${label.slice(2)}.compartilhado@exemplo.com`;
    const id = await userWithAccess(email);
    await db.admin.query(addMembershipSql, [uuidv7(), b.tenantId, id]);
    const before = await db.admin.query("select email, phone_e164 from users where id = $1", [id]);
    expect(await directory().updateUserContact(id, contact(), a.tenantId)).toBe("shared");
    const after = await db.admin.query("select email, phone_e164 from users where id = $1", [id]);
    expect(after.rows).toEqual(before.rows);
    expect(await accessOf(id)).toEqual(KEPT);
  });

  it("vínculo de outra empresa ainda sem commit: a troca espera e não grava", async () => {
    const id = await userWithAccess("corrida.vinculo@exemplo.com");
    const result = await runWhileHolding(
      db.admin,
      (client) => client.query(addMembershipSql, [uuidv7(), b.tenantId, id]),
      () => directory().updateUserContact(id, { email: "corrida.nova@exemplo.com" }, a.tenantId),
    );
    expect(result).toBe("shared");
    expect(await directory().findUserIdByEmail("corrida.vinculo@exemplo.com")).toBe(id);
  });

  it("celular repetido é recusado pelo banco (único)", async () => {
    await expect(
      directory().createUser({ name: "Clone", phoneE164: a.phone, email: null }),
    ).rejects.toThrow();
  });

  it("app_auth só faz o que o GRANT permite: não apaga usuário nem lê lançamento", async () => {
    await expect(db.auth.query("delete from users where id = $1", [a.userId])).rejects.toThrow();
    await expect(db.auth.query("select 1 from entries limit 1")).rejects.toThrow();
  });
});
