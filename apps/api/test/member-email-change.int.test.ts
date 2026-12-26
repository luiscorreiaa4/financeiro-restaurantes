import { accountantResponseSchema, memberCreatedSchema } from "@app/core/contracts";
import {
  createAccessRepo,
  createDatabase,
  createMemberDirectory,
  createMembersRepo,
  type MemberDirectory,
  uuidv7,
} from "@app/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createInviteAccountant } from "../src/modules/accountants/invite-accountant";
import { createCreateMember } from "../src/modules/members/create-member";
import { type AuthHarness, MINUTE, startAuthHarness } from "./support/auth-harness";

/**
 * Troca do e-mail de um colaborador pelo Dono (DD-51 item i): nada que a conta tinha no e-mail
 * antigo (sessão, senha, link de recuperação) pode valer no e-mail novo. Sem isso, um Dono
 * mal-intencionado prepara a conta com o e-mail de um contador e recebe o acesso quando outra
 * empresa o convida.
 */
const CTX = "__Secure-fr_ctx";
const PASSWORD = "senhaForte1";
const ATTACKER_PASSWORD = "senhaAtacante1";

let h: AuthHarness;
let counter = 0;
let ipCounter = 0;
const nextIp = () => `10.13.${Math.floor(ipCounter / 250)}.${++ipCounter % 250}`;
const nextEmail = (prefix: string) => `${prefix}${++counter}@ex.com`;
const nextPhone = () => `+55119${String(81000000 + ++counter)}`;

beforeAll(async () => {
  h = await startAuthHarness();
}, 120_000);

afterAll(async () => {
  await h?.stop();
});

beforeEach(async () => {
  await h.reset();
});

const rows = async (sql: string, params: unknown[] = []) =>
  (await h.db.admin.query(sql, params)).rows;

interface Company {
  tenantId: string;
  unitId: string;
  ownerSession: string;
}

async function company(): Promise<Company> {
  const owner = await h.createUser({ password: PASSWORD });
  const [membership] = await rows("select tenant_id from memberships where user_id = $1", [
    owner.userId,
  ]);
  const [unit] = await rows("select id from units where tenant_id = $1", [membership.tenant_id]);
  const login = await h.post(
    "/api/auth/sign-in/email",
    { email: owner.email, password: PASSWORD },
    undefined,
    nextIp(),
  );
  expect(login.statusCode, login.body).toBe(200);
  return { tenantId: membership.tenant_id, unitId: unit.id, ownerSession: h.sessionCookie(login) };
}

function call(
  session: string,
  tenantId: string,
  method: "GET" | "POST" | "PATCH",
  url: string,
  body?: unknown,
) {
  const ctx = `${tenantId}.all`;
  return h.app.inject({
    method,
    url,
    remoteAddress: nextIp(),
    headers: {
      origin: h.origin,
      "user-agent": "vitest",
      cookie: `${session}; ${CTX}=${ctx}`,
      "x-context": ctx,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
  });
}

const passwordLogin = (email: string, password: string) =>
  h.post("/api/auth/sign-in/email", { email, password }, undefined, nextIp());

const resetPassword = (token: string, password: string) =>
  h.post("/api/recovery/reset", { token, password }, undefined, nextIp());

/** Pede o link de recuperação e devolve o token do e-mail enviado. */
async function requestResetToken(email: string): Promise<string> {
  // Intervalo mínimo entre envios para o mesmo e-mail (RF02.R4).
  h.clock.advance(2 * MINUTE);
  const response = await h.post("/api/recovery/request", { email }, undefined, nextIp());
  expect(response.statusCode).toBe(200);
  await h.tasks.drain();
  const last = h.email.sentLinks.at(-1);
  expect(last?.to).toBe(email);
  const token = new URLSearchParams(new URL(last?.url ?? "").hash.slice(1)).get("token");
  if (token === null) throw new Error("link sem token");
  return token;
}

/** O Dono de `a` cadastra um colaborador com painel; devolve os ids. */
async function addMember(a: Company, email: string) {
  const response = await call(a.ownerSession, a.tenantId, "POST", "/api/settings/members", {
    displayName: "Colaborador Preparado",
    phone: nextPhone(),
    email,
    role: "manager",
    allUnits: false,
    unitIds: [a.unitId],
    defaultUnitId: a.unitId,
    panelAccess: true,
    permissions: [],
  });
  expect(response.statusCode, response.body).toBe(201);
  const membershipId = memberCreatedSchema.parse(response.json()).member.id;
  const [membership] = await rows("select user_id from memberships where id = $1", [membershipId]);
  return { membershipId, userId: membership.user_id as string };
}

/** Colaborador que já entrou por código, tem senha, sessão aberta e um link pendente. */
async function preparedMember() {
  const a = await company();
  const email = nextEmail("preparado");
  const member = await addMember(a, email);
  h.clock.advance(2 * MINUTE);
  await h.loginWithCode(email);
  const first = await requestResetToken(email);
  const defined = await resetPassword(first, ATTACKER_PASSWORD);
  expect(defined.statusCode, defined.body).toBe(200);
  const login = await passwordLogin(email, ATTACKER_PASSWORD);
  expect(login.statusCode, login.body).toBe(200);
  const session = h.sessionCookie(login);
  const pendingToken = await requestResetToken(email);
  expect((await h.me(session)).statusCode).toBe(200);
  return { a, ...member, email, session, pendingToken };
}

const patchMember = (a: Company, membershipId: string, body: unknown) =>
  call(a.ownerSession, a.tenantId, "PATCH", `/api/settings/members/${membershipId}`, body);

async function accessOf(userId: string) {
  const [row] = await rows(
    `select
       (select count(*)::int from sessions where user_id = $1) as sessions,
       (select count(*)::int from accounts where user_id = $1) as credentials,
       (select count(*)::int from verifications
         where identifier like 'reset-password:%' and value = $1::text) as reset_links,
       (select email_verified from users where id = $1) as email_verified`,
    [userId],
  );
  return row;
}

const NOTHING_LEFT = { sessions: 0, credentials: 0, reset_links: 0, email_verified: false };

describe("troca de e-mail do colaborador não entrega a conta (DD-51 i)", () => {
  it("ataque completo: nada da conta preparada alcança a empresa que convida o contador", async () => {
    const attacker = await preparedMember();
    const accountantEmail = nextEmail("contador");

    const patched = await patchMember(attacker.a, attacker.membershipId, {
      email: accountantEmail,
    });
    expect(patched.statusCode, patched.body).toBe(200);

    // A senha antiga não entra com o e-mail novo, nem com o antigo.
    expect((await passwordLogin(accountantEmail, ATTACKER_PASSWORD)).statusCode).toBe(401);
    expect((await passwordLogin(attacker.email, ATTACKER_PASSWORD)).statusCode).toBe(401);
    // O link pedido para o e-mail antigo não redefine a senha.
    const late = await resetPassword(attacker.pendingToken, "outraSenha1");
    expect(late.statusCode, late.body).toBe(400);
    expect(late.json().code).toBe("INVALID_TOKEN");
    expect((await passwordLogin(accountantEmail, "outraSenha1")).statusCode).toBe(401);
    expect(await accessOf(attacker.userId)).toEqual(NOTHING_LEFT);

    // O Dono honesto convida o contador: o e-mail reaproveita o mesmo usuário.
    const honest = await company();
    const invite = await call(
      honest.ownerSession,
      honest.tenantId,
      "POST",
      "/api/settings/accountants",
      { name: "Contadora Honesta", email: accountantEmail, acceptedPayrollNotice: true },
    );
    expect(invite.statusCode, invite.body).toBe(201);
    accountantResponseSchema.parse(invite.json());

    for (const url of ["/api/me", "/api/units", "/api/exports", "/api/profile"]) {
      const response = await call(attacker.session, honest.tenantId, "GET", url);
      expect(response.statusCode, url).toBe(401);
    }
    expect((await passwordLogin(accountantEmail, ATTACKER_PASSWORD)).statusCode).toBe(401);

    // O dono real do e-mail entra por código e vê a empresa que o convidou.
    h.clock.advance(2 * MINUTE);
    const session = await h.loginWithCode(accountantEmail);
    const me = await h.me(session);
    expect(me.statusCode, me.body).toBe(200);
    expect(me.json().companies.map((c: { tenantId: string }) => c.tenantId)).toContain(
      honest.tenantId,
    );
    expect((await call(session, honest.tenantId, "GET", "/api/units")).statusCode).toBe(200);
  });

  it("apagar o e-mail também derruba sessão, senha e link pendente", async () => {
    const target = await preparedMember();
    const patched = await patchMember(target.a, target.membershipId, {
      panelAccess: false,
      email: null,
    });
    expect(patched.statusCode, patched.body).toBe(200);
    expect(await accessOf(target.userId)).toEqual(NOTHING_LEFT);
    expect((await h.me(target.session)).statusCode).toBe(401);
    expect((await resetPassword(target.pendingToken, "outraSenha1")).statusCode).toBe(400);
  });

  it.each([
    ["o mesmo e-mail com outra caixa", (email: string) => ({ email: email.toUpperCase() })],
    ["só o nome", () => ({ displayName: "Nome Corrigido" })],
  ])("patch com %s mantém sessão, senha e link", async (_label, body) => {
    const target = await preparedMember();
    const patched = await patchMember(target.a, target.membershipId, body(target.email));
    expect(patched.statusCode, patched.body).toBe(200);

    expect((await h.me(target.session)).statusCode).toBe(200);
    expect(await accessOf(target.userId)).toMatchObject({
      credentials: 1,
      reset_links: 1,
      email_verified: true,
    });
    expect((await passwordLogin(target.email, ATTACKER_PASSWORD)).statusCode).toBe(200);
    expect((await resetPassword(target.pendingToken, "outraSenha1")).statusCode).toBe(200);
  });

  it("troca só do celular não mexe na senha, no link nem no e-mail verificado", async () => {
    const target = await preparedMember();
    const patched = await patchMember(target.a, target.membershipId, {
      phone: nextPhone(),
      confirmPhoneChange: true,
    });
    expect(patched.statusCode, patched.body).toBe(200);

    // As sessões caem por outra regra, anterior a esta (a troca de celular encerra sessões).
    expect(await accessOf(target.userId)).toMatchObject({
      credentials: 1,
      reset_links: 1,
      email_verified: true,
    });
    expect((await passwordLogin(target.email, ATTACKER_PASSWORD)).statusCode).toBe(200);
    expect((await resetPassword(target.pendingToken, "outraSenha1")).statusCode).toBe(200);
  });
});

/**
 * Pedidos que já tinham lido o e-mail antigo quando a troca foi gravada. O gatilho troca o e-mail
 * exatamente antes da gravação do pedido, o que reproduz a corrida sem depender de tempo.
 */
describe("pedido em andamento durante a troca de e-mail não deixa acesso para trás", () => {
  async function swappingEmailBefore<T>(
    event: string,
    table: "sessions" | "accounts" | "verifications",
    userId: string,
    run: () => Promise<T>,
  ): Promise<T> {
    const next = `trocado.${uuidv7().slice(-8)}@ex.com`;
    await h.db.admin.query(`create function swap_email_midflight() returns trigger as $fn$
      begin
        update users set email = '${next}', email_verified = false
          where id = '${userId}'::uuid and email is distinct from '${next}';
        return new;
      end $fn$ language plpgsql`);
    await h.db.admin.query(
      `create trigger swap_email_midflight before ${event} on ${table}
         for each row execute function swap_email_midflight()`,
    );
    try {
      return await run();
    } finally {
      await h.db.admin.query(`drop trigger swap_email_midflight on ${table}`);
      await h.db.admin.query("drop function swap_email_midflight()");
    }
  }

  it("login por senha não abre sessão", async () => {
    const target = await preparedMember();
    const response = await swappingEmailBefore("insert", "sessions", target.userId, () =>
      passwordLogin(target.email, ATTACKER_PASSWORD),
    );
    expect(response.statusCode, response.body).toBe(401);
    expect(await accessOf(target.userId)).toEqual(NOTHING_LEFT);
  });

  it("login por código não abre sessão", async () => {
    const target = await preparedMember();
    h.clock.advance(2 * MINUTE);
    expect((await h.requestCode(target.email, nextIp())).statusCode).toBe(200);
    const code = h.lastCode();
    const response = await swappingEmailBefore("insert", "sessions", target.userId, () =>
      h.signInCode(target.email, code),
    );
    expect(response.statusCode, response.body).toBeGreaterThanOrEqual(400);
    expect(response.statusCode).toBeLessThan(500);
    expect(await accessOf(target.userId)).toEqual(NOTHING_LEFT);
  });

  it("redefinição pelo link não grava senha", async () => {
    const target = await preparedMember();
    const response = await swappingEmailBefore("insert or update", "accounts", target.userId, () =>
      resetPassword(target.pendingToken, "outraSenha1"),
    );
    expect(response.statusCode, response.body).toBe(400);
    expect(response.json().code).toBe("INVALID_TOKEN");
    expect(await accessOf(target.userId)).toEqual(NOTHING_LEFT);
  });

  it("pedido de link não deixa link guardado", async () => {
    const target = await preparedMember();
    h.clock.advance(2 * MINUTE);
    await swappingEmailBefore("insert", "verifications", target.userId, async () => {
      await h.post("/api/recovery/request", { email: target.email }, undefined, nextIp());
      await h.tasks.drain();
    });
    expect(await accessOf(target.userId)).toEqual(NOTHING_LEFT);
  });
});

/**
 * A troca de contato de um Dono e a criação de vínculo por outra empresa não podem se cruzar:
 * senão o usuário fica com o contato de quem trocou e o vínculo de quem convidou.
 */
describe("troca de contato cruzada com o convite de outra empresa (DD-51 i)", () => {
  const realDirectory = () => createMemberDirectory(createDatabase(h.authPool));
  const owner = {
    role: "owner" as const,
    permissions: [],
    units: "all" as const,
    panelAccess: true,
  };

  const membershipsIn = (tenantId: string, userId: string) =>
    rows("select id from memberships where tenant_id = $1 and user_id = $2", [tenantId, userId]);
  const contactOf = async (userId: string) =>
    (await rows("select email, phone_e164 from users where id = $1", [userId]))[0];
  const ownerOf = async (tenantId: string) =>
    (
      await rows("select user_id from memberships where tenant_id = $1 and role = 'owner'", [
        tenantId,
      ])
    )[0].user_id as string;

  it("e-mail trocado entre a busca e o convite: o vínculo vai para quem tem o e-mail agora", async () => {
    const a = await company();
    const c = await company();
    const email = nextEmail("disputado");
    const { userId } = await addMember(a, email);
    const real = realDirectory();
    let swapped = false;
    const inviteAccountant = createInviteAccountant({
      accountants: createAccessRepo(createDatabase(h.appPool)),
      directory: {
        async findUserIdByEmail(address) {
          const found = await real.findUserIdByEmail(address);
          if (!swapped) {
            swapped = true;
            await real.updateUserContact(userId, { email: nextEmail("fuga") }, a.tenantId);
          }
          return found;
        },
      },
      now: () => new Date(),
    });
    const outcome = await inviteAccountant(
      { tenantId: c.tenantId, inviterUserId: await ownerOf(c.tenantId), inviter: owner },
      { name: "Contadora Honesta", email, acceptedPayrollNotice: true },
    );
    expect(outcome.kind).toBe("ok");
    expect(await membershipsIn(c.tenantId, userId)).toHaveLength(0);
    const [invitedUser] = await rows("select id from users where email = $1", [email]);
    expect(invitedUser.id).not.toBe(userId);
    expect(await membershipsIn(c.tenantId, invitedUser.id)).toHaveLength(1);
  });

  it.each([
    ["e-mail", "email_shared", () => ({ email: nextEmail("fuga") })],
    ["celular", "phone_shared", () => ({ phone: nextPhone(), confirmPhoneChange: true })],
  ])("vínculo criado depois da conferência: a troca de %s é recusada", async (_l, code, body) => {
    const a = await company();
    const c = await company();
    const { membershipId, userId } = await addMember(a, nextEmail("disputado"));
    const before = await contactOf(userId);
    // A outra empresa cria o vínculo depois de a rota conferir que não havia nenhum e antes de
    // ela gravar o contato: o gatilho dispara na gravação do vínculo de A, que fica no meio.
    await h.db.admin.query(`create function join_other_company() returns trigger as $fn$
      begin
        insert into memberships (id, tenant_id, user_id, role, all_units)
          values ('${uuidv7()}', '${c.tenantId}', '${userId}', 'accountant', true);
        return new;
      end $fn$ language plpgsql security definer`);
    await h.db.admin.query(
      `create trigger join_other_company after update on memberships
         for each row when (new.id = '${membershipId}')
         execute function join_other_company()`,
    );
    try {
      const response = await patchMember(a, membershipId, body());
      expect(response.statusCode, response.body).toBe(422);
      expect(response.json().code).toBe(code);
    } finally {
      await h.db.admin.query("drop trigger join_other_company on memberships");
      await h.db.admin.query("drop function join_other_company()");
    }
    expect(await contactOf(userId)).toEqual(before);
    // A inserção do próprio gatilho também participa do rollback.
    expect(await membershipsIn(c.tenantId, userId)).toHaveLength(0);
  });

  it.each([
    ["e-mail", () => ({ email: nextEmail("fuga") })],
    ["celular", () => ({ phoneE164: nextPhone() })],
  ])("cadastro de colaborador com troca de %s no meio responde conflito", async (_l, change) => {
    const a = await company();
    const c = await company();
    const email = nextEmail("disputado");
    const { userId } = await addMember(a, email);
    const { phone_e164: phone } = await contactOf(userId);
    const real = realDirectory();
    const directory: MemberDirectory = {
      ...real,
      async findUserByPhone(candidates) {
        const found = await real.findUserByPhone(candidates);
        await real.updateUserContact(userId, change(), a.tenantId);
        return found;
      },
    };
    const createMember = createCreateMember({
      appDb: createDatabase(h.appPool),
      members: createMembersRepo(createDatabase(h.appPool)),
      directory,
      productPhoneE164: null,
      now: () => new Date(),
    });
    const outcome = await createMember(
      { tenantId: c.tenantId, actorId: await ownerOf(c.tenantId) },
      {
        displayName: "Colaborador Disputado",
        phone,
        email,
        role: "manager",
        allUnits: false,
        unitIds: [c.unitId],
        defaultUnitId: c.unitId,
        panelAccess: true,
        permissions: [],
      },
    );
    expect(outcome).toMatchObject({ kind: "contact", issue: { code: "contact_conflict" } });
    expect(await membershipsIn(c.tenantId, userId)).toHaveLength(0);
  });
});
