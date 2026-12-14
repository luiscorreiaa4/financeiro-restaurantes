import {
  ACCOUNTANT_PAYROLL_NOTICE_ACTION,
  type AccountantInvitePlan,
  planAccountantInvite,
} from "@app/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAccessRepo, createAccountantProfileRepo } from "../src/access-repo";
import { createDatabase } from "../src/client";
import { uuidv7 } from "../src/uuid";
import { startTestDatabase, type TestDatabase } from "./database";
import { createTenant, type TenantFixture } from "./fixtures";
import { runWhileHolding } from "./lock";

let db: TestDatabase;
let a: TenantFixture;
let b: TenantFixture;
let c: TenantFixture;
let accountantId: string;
const ACCOUNTANT_EMAIL = "contadora@escritorio.com.br";

beforeAll(async () => {
  db = await startTestDatabase();
  a = await createTenant(db.admin, "Restaurante A");
  b = await createTenant(db.admin, "Restaurante B");
  c = await createTenant(db.admin, "Restaurante C");
  accountantId = uuidv7();
  await db.admin.query(
    "insert into users (id, name, email) values ($1, 'Contadora', 'contadora@escritorio.com.br')",
    [accountantId],
  );
});

afterAll(async () => {
  await db?.stop();
});

function planFor(f: TenantFixture): AccountantInvitePlan {
  const plan = planAccountantInvite({
    inviter: { role: "owner", permissions: [], units: "all", panelAccess: true },
    inviterUserId: f.userId,
    accountantUserId: accountantId,
    displayName: "Contadora",
    email: "contadora@escritorio.com.br",
    acceptedPayrollNotice: true,
    tenantUnitIds: [f.unitId],
    now: new Date("2026-11-06T12:00:00Z"),
  });
  if (!plan.ok) throw new Error("plano de convite inválido no teste");
  return plan.value;
}

describe("convite do contador gravado (RF36, DD-03, DD-04)", () => {
  const repo = () => createAccessRepo(createDatabase(db.app));

  it("grava o vínculo convidado e o aceite do aviso na auditoria, na mesma transação", async () => {
    expect(await repo().inviteAccountant(a.tenantId, planFor(a), ACCOUNTANT_EMAIL)).toEqual({
      created: true,
    });

    const membership = await db.admin.query(
      `select role, status, all_units, panel_access, invited_by, permissions, display_name
       from memberships where tenant_id = $1 and user_id = $2`,
      [a.tenantId, accountantId],
    );
    expect(membership.rows).toEqual([
      {
        role: "accountant",
        status: "invited",
        all_units: true,
        panel_access: true,
        invited_by: a.userId,
        permissions: [],
        display_name: "Contadora",
      },
    ]);

    const audit = await db.admin.query(
      "select actor_id, action, target, metadata from audit_log where tenant_id = $1 and action = $2",
      [a.tenantId, "accountant_invite_accepted_payroll_notice"],
    );
    expect(audit.rows).toEqual([
      {
        actor_id: a.userId,
        action: "accountant_invite_accepted_payroll_notice",
        target: accountantId,
        metadata: { payrollNoticeAcceptedAt: "2026-11-06T12:00:00.000Z" },
      },
    ]);
  });

  it("convidar de novo na mesma empresa não duplica o vínculo nem a auditoria", async () => {
    expect(await repo().inviteAccountant(a.tenantId, planFor(a), ACCOUNTANT_EMAIL)).toEqual({
      created: false,
    });
    const { rows } = await db.admin.query(
      "select (select count(*)::int from memberships where tenant_id = $1 and user_id = $2) as m, (select count(*)::int from audit_log where tenant_id = $1 and action = 'accountant_invite_accepted_payroll_notice') as l",
      [a.tenantId, accountantId],
    );
    expect(rows[0]).toEqual({ m: 1, l: 1 });
  });

  it("o mesmo contador entra em várias empresas, cada uma com o seu vínculo (multicliente)", async () => {
    await repo().inviteAccountant(b.tenantId, planFor(b), ACCOUNTANT_EMAIL);
    await repo().inviteAccountant(c.tenantId, planFor(c), ACCOUNTANT_EMAIL);
    const { rows } = await db.admin.query(
      "select tenant_id from memberships where user_id = $1 and role = 'accountant' order by tenant_id",
      [accountantId],
    );
    expect(rows.map((row) => row.tenant_id).sort()).toEqual(
      [a.tenantId, b.tenantId, c.tenantId].sort(),
    );
  });
});

const INVITED_AT = new Date("2026-11-06T12:00:00Z");

let emailCounter = 0;

/** Pessoa só com e-mail, com nome global e perfil de contador opcionais. */
async function newPerson(
  person: { name?: string; office?: string | null; crc?: string | null } = {},
): Promise<{ id: string; email: string }> {
  const id = uuidv7();
  const email = `pessoa${++emailCounter}@escritorio.com.br`;
  await db.admin.query(
    "insert into users (id, name, email, accounting_office, crc) values ($1, $2, $3, $4, $5)",
    [id, person.name ?? "Nome Global", email, person.office ?? null, person.crc ?? null],
  );
  return { id, email };
}

/** Vínculo gravado direto, sem auditoria (dado anterior à F13a ou de outro papel). */
async function insertMembership(
  f: TenantFixture,
  userId: string,
  link: {
    role?: string;
    status?: string;
    displayName?: string | null;
    deactivated?: boolean;
  } = {},
): Promise<string> {
  const id = uuidv7();
  const status = link.status ?? "active";
  await db.admin.query(
    `insert into memberships (id, tenant_id, user_id, role, all_units, panel_access, status,
       display_name, deactivated_at)
     values ($1, $2, $3, $4, true, true, $5, $6, $7)`,
    [
      id,
      f.tenantId,
      userId,
      link.role ?? "accountant",
      status,
      link.displayName ?? null,
      (link.deactivated ?? status === "deactivated") ? new Date() : null,
    ],
  );
  return id;
}

async function setStatus(membershipId: string, status: string): Promise<void> {
  await db.admin.query("update memberships set status = $2, deactivated_at = $3 where id = $1", [
    membershipId,
    status,
    status === "deactivated" ? new Date() : null,
  ]);
}

async function insertAudit(
  f: TenantFixture,
  target: string,
  createdAt: string,
  action: string = ACCOUNTANT_PAYROLL_NOTICE_ACTION,
): Promise<void> {
  await db.admin.query(
    `insert into audit_log (id, tenant_id, actor_id, action, target, created_at)
     values ($1, $2, $3, $4, $5, $6)`,
    [uuidv7(), f.tenantId, f.userId, action, target, createdAt],
  );
}

async function membershipState(id: string): Promise<{ status: string; deactivated: boolean }> {
  const { rows } = await db.admin.query(
    "select status, deactivated_at is not null as deactivated from memberships where id = $1",
    [id],
  );
  return rows[0];
}

async function noticeAudits(f: TenantFixture, target: string) {
  const { rows } = await db.admin.query(
    `select actor_id, metadata from audit_log
      where tenant_id = $1 and action = $2 and target = $3 order by created_at, id`,
    [f.tenantId, ACCOUNTANT_PAYROLL_NOTICE_ACTION, target],
  );
  return rows;
}

const reactivationAudit = (f: TenantFixture, userId: string): AccountantInvitePlan["audit"] => ({
  action: ACCOUNTANT_PAYROLL_NOTICE_ACTION,
  actorId: f.userId,
  target: userId,
  metadata: { payrollNoticeAcceptedAt: "2026-12-10T15:00:00.000Z" },
});

describe("contadores da empresa (F13a, RF36)", () => {
  const repo = () => createAccessRepo(createDatabase(db.app));

  async function invite(f: TenantFixture, person: { id: string; email: string }, name: string) {
    const plan = planAccountantInvite({
      inviter: { role: "owner", permissions: [], units: "all", panelAccess: true },
      inviterUserId: f.userId,
      accountantUserId: person.id,
      displayName: name,
      email: person.email,
      acceptedPayrollNotice: true,
      tenantUnitIds: [f.unitId],
      now: INVITED_AT,
    });
    if (!plan.ok) throw new Error("plano de convite inválido no teste");
    await repo().inviteAccountant(f.tenantId, plan.value, person.email);
    const { rows } = await db.admin.query(
      "select id from memberships where tenant_id = $1 and user_id = $2",
      [f.tenantId, person.id],
    );
    return rows[0].id as string;
  }

  it("lista só contadores da empresa, com escritório, CRC e data do último aceite", async () => {
    const x = await createTenant(db.admin, "Lista X");
    const y = await createTenant(db.admin, "Lista Y");
    const shared = await newPerson({ office: "Escritório Central", crc: "SP-123456" });
    const onlyY = await newPerson();
    const inX = await invite(x, shared, "Zélia Contadora");
    const inY = await invite(y, shared, "Zélia na Y");
    await invite(y, onlyY, "Só da Y");
    await setStatus(inX, "active");
    // Vale o aceite mais recente desta empresa: nem o antigo, nem outra ação, nem o de outra empresa.
    await insertAudit(x, shared.id, "2020-01-01T00:00:00Z");
    await insertAudit(x, shared.id, "2030-01-01T00:00:00Z");
    await insertAudit(x, shared.id, "2031-01-01T00:00:00Z", "member.deactivate");
    await insertAudit(y, shared.id, "2040-01-01T00:00:00Z");

    expect(await repo().listAccountants(x.tenantId)).toEqual([
      {
        membershipId: inX,
        userId: shared.id,
        name: "Zélia Contadora",
        email: shared.email,
        office: "Escritório Central",
        crc: "SP-123456",
        status: "active",
        invitedAt: INVITED_AT.toISOString(),
        payrollNoticeAcceptedAt: "2030-01-01T00:00:00.000Z",
      },
    ]);
    const listY = await repo().listAccountants(y.tenantId);
    expect(listY.map((item) => item.name)).toEqual(["Só da Y", "Zélia na Y"]);
    expect(listY.map((item) => item.membershipId)).toContain(inY);
    expect(listY.map((item) => item.membershipId)).not.toContain(inX);
    expect(listY[1]?.payrollNoticeAcceptedAt).toBe("2040-01-01T00:00:00.000Z");
  });

  it("ordena pelo nome mostrado, sem diferenciar maiúsculas", async () => {
    const x = await createTenant(db.admin, "Ordem");
    for (const name of ["Carla", "bruno", "Ana"]) {
      await insertMembership(x, (await newPerson()).id, { displayName: name });
    }
    const list = await repo().listAccountants(x.tenantId);
    expect(list.map((item) => item.name)).toEqual(["Ana", "bruno", "Carla"]);
  });

  it("mostra o nome que o dono deu no vínculo; sem ele, o nome do usuário", async () => {
    const x = await createTenant(db.admin, "Nomes");
    const named = await newPerson({ name: "Nome em Outra Empresa" });
    const legacy = await newPerson({ name: "Nome do Usuário" });
    const namedId = await insertMembership(x, named.id, { displayName: "Contadora do Dono" });
    const legacyId = await insertMembership(x, legacy.id, { displayName: null });
    expect((await repo().getAccountant(x.tenantId, namedId))?.name).toBe("Contadora do Dono");
    expect((await repo().getAccountant(x.tenantId, legacyId))?.name).toBe("Nome do Usuário");
    expect((await repo().listAccountants(x.tenantId)).map((item) => item.name)).toEqual([
      "Contadora do Dono",
      "Nome do Usuário",
    ]);
  });

  it("escritório e CRC só aparecem com o vínculo ativo (não revela que o e-mail já tinha conta)", async () => {
    const x = await createTenant(db.admin, "Perfil escondido");
    const person = await newPerson({ office: "Escritório Antigo", crc: "RJ-000111" });
    const id = await invite(x, person, "Contadora");
    const seen = async () => {
      const one = await repo().getAccountant(x.tenantId, id);
      const [listed] = await repo().listAccountants(x.tenantId);
      expect(listed).toEqual(one);
      return { status: one?.status, office: one?.office, crc: one?.crc };
    };

    expect(await seen()).toEqual({ status: "invited", office: null, crc: null });
    await setStatus(id, "active");
    expect(await seen()).toEqual({
      status: "active",
      office: "Escritório Antigo",
      crc: "RJ-000111",
    });
    await setStatus(id, "deactivated");
    expect(await seen()).toEqual({ status: "deactivated", office: null, crc: null });
  });

  it("vínculo com data de desativação conta como revogado, mesmo com outra situação gravada", async () => {
    const x = await createTenant(db.admin, "Legado");
    const person = await newPerson({ office: "Escritório", crc: "MG-1" });
    const id = await insertMembership(x, person.id, { status: "active", deactivated: true });
    expect(await repo().getAccountant(x.tenantId, id)).toMatchObject({
      status: "deactivated",
      office: null,
      crc: null,
    });
  });

  it("contador sem auditoria aparece com payrollNoticeAcceptedAt null", async () => {
    const x = await createTenant(db.admin, "Sem auditoria");
    const id = await insertMembership(x, (await newPerson()).id);
    expect(await repo().getAccountant(x.tenantId, id)).toMatchObject({
      payrollNoticeAcceptedAt: null,
      invitedAt: null,
    });
  });

  it("getAccountant de um gerente devolve null, e o contador de outra empresa também", async () => {
    const x = await createTenant(db.admin, "Gerente X");
    const y = await createTenant(db.admin, "Gerente Y");
    const managerId = await insertMembership(x, (await newPerson()).id, { role: "manager" });
    const inY = await insertMembership(y, (await newPerson()).id);
    expect(await repo().getAccountant(x.tenantId, managerId)).toBeNull();
    expect(await repo().getAccountant(x.tenantId, inY)).toBeNull();
    expect(await repo().getAccountant(x.tenantId, uuidv7())).toBeNull();
    expect(await repo().listAccountants(x.tenantId)).toEqual([]);
    expect((await repo().getAccountant(y.tenantId, inY))?.membershipId).toBe(inY);
  });

  it("reativa só de deactivated, audita uma vez; invited dá unchanged sem auditoria", async () => {
    const x = await createTenant(db.admin, "Reativar");
    const person = await newPerson();
    const id = await insertMembership(x, person.id, { status: "invited" });
    const reactivate = () =>
      repo().reactivateAccountant(x.tenantId, id, reactivationAudit(x, person.id));

    expect(await reactivate()).toBe("unchanged");
    await setStatus(id, "active");
    expect(await reactivate()).toBe("unchanged");
    expect(await membershipState(id)).toEqual({ status: "active", deactivated: false });
    expect(await noticeAudits(x, person.id)).toEqual([]);

    await setStatus(id, "deactivated");
    expect(await reactivate()).toBe("reactivated");
    expect(await membershipState(id)).toEqual({ status: "invited", deactivated: false });
    expect(await reactivate()).toBe("unchanged");
    expect(await noticeAudits(x, person.id)).toEqual([
      { actor_id: x.userId, metadata: { payrollNoticeAcceptedAt: "2026-12-10T15:00:00.000Z" } },
    ]);
  });

  it("reativações ao mesmo tempo gravam um único aceite", async () => {
    const x = await createTenant(db.admin, "Paralelo");
    const person = await newPerson();
    const id = await insertMembership(x, person.id, { status: "deactivated" });
    // Segura a linha para as duas chamadas ficarem esperando juntas.
    const blocker = await db.admin.connect();
    let calls: Promise<string[]>;
    try {
      await blocker.query("begin");
      await blocker.query("select 1 from memberships where id = $1 for update", [id]);
      calls = Promise.all(
        [1, 2].map(() =>
          repo().reactivateAccountant(x.tenantId, id, reactivationAudit(x, person.id)),
        ),
      );
      await new Promise((resolve) => setTimeout(resolve, 500));
      await blocker.query("commit");
    } finally {
      blocker.release();
    }
    expect((await calls).sort()).toEqual(["reactivated", "unchanged"]);
    expect(await noticeAudits(x, person.id)).toHaveLength(1);
  });

  it("não reativa gerente, contador de outra empresa nem com aceite apontando outra pessoa", async () => {
    const x = await createTenant(db.admin, "Alvo X");
    const y = await createTenant(db.admin, "Alvo Y");
    const manager = await newPerson();
    const accountant = await newPerson();
    const managerId = await insertMembership(x, manager.id, {
      role: "manager",
      status: "deactivated",
    });
    const inY = await insertMembership(y, accountant.id, { status: "deactivated" });
    const inX = await insertMembership(x, accountant.id, { status: "deactivated" });

    expect(
      await repo().reactivateAccountant(x.tenantId, managerId, reactivationAudit(x, manager.id)),
    ).toBe("not_found");
    expect(
      await repo().reactivateAccountant(x.tenantId, inY, reactivationAudit(x, accountant.id)),
    ).toBe("not_found");
    expect(
      await repo().reactivateAccountant(x.tenantId, inX, reactivationAudit(x, manager.id)),
    ).toBe("not_found");

    for (const id of [managerId, inY, inX]) {
      expect(await membershipState(id)).toEqual({ status: "deactivated", deactivated: true });
    }
    expect(await noticeAudits(x, manager.id)).toEqual([]);
    expect(await noticeAudits(x, accountant.id)).toEqual([]);
    expect(await noticeAudits(y, accountant.id)).toEqual([]);
  });
});

describe("perfil do contador (papel app_auth, DD-51)", () => {
  const profiles = () => createAccountantProfileRepo(createDatabase(db.auth));

  it("traz escritório e CRC de quem é contador, convidado ou ativo", async () => {
    const x = await createTenant(db.admin, "Perfil X");
    const invited = await newPerson({ office: "Escritório A", crc: "SP-1" });
    const active = await newPerson();
    await insertMembership(x, invited.id, { status: "invited" });
    await insertMembership(x, active.id);
    expect(await profiles().readAccountantProfile(invited.id)).toEqual({
      office: "Escritório A",
      crc: "SP-1",
    });
    expect(await profiles().readAccountantProfile(active.id)).toEqual({ office: null, crc: null });
  });

  it("perfil é null para quem só tem vínculo desativado", async () => {
    const x = await createTenant(db.admin, "Perfil desativado X");
    const y = await createTenant(db.admin, "Perfil desativado Y");
    const person = await newPerson({ office: "Escritório B" });
    await insertMembership(x, person.id, { status: "deactivated" });
    await insertMembership(y, person.id, { status: "invited", deactivated: true });
    expect(await profiles().readAccountantProfile(person.id)).toBeNull();
  });

  it("perfil é null para quem não é contador", async () => {
    const x = await createTenant(db.admin, "Perfil dono");
    expect(await profiles().readAccountantProfile(x.userId)).toBeNull();
    expect(await profiles().readAccountantProfile(uuidv7())).toBeNull();
  });

  it("grava e limpa escritório e CRC só da própria pessoa", async () => {
    const x = await createTenant(db.admin, "Perfil gravado");
    const person = await newPerson();
    const other = await newPerson({ office: "Não muda", crc: "BA-9" });
    await insertMembership(x, person.id);
    await insertMembership(x, other.id);

    await profiles().updateAccountantProfile(person.id, { office: "Novo", crc: "PE-22" });
    expect(await profiles().readAccountantProfile(person.id)).toEqual({
      office: "Novo",
      crc: "PE-22",
    });
    await profiles().updateAccountantProfile(person.id, { office: null, crc: null });
    expect(await profiles().readAccountantProfile(person.id)).toEqual({ office: null, crc: null });
    expect(await profiles().readAccountantProfile(other.id)).toEqual({
      office: "Não muda",
      crc: "BA-9",
    });
  });
});

describe("convite contra a troca de e-mail do usuário (DD-51 i)", () => {
  const repo = () => createAccessRepo(createDatabase(db.app));

  /** Usuário e o plano de convite montado para o e-mail que ele tinha na busca. */
  async function target(label: string) {
    const f = await createTenant(db.admin, `Convite ${label}`);
    const id = uuidv7();
    const email = `${label}@escritorio.com.br`;
    await db.admin.query("insert into users (id, name, email) values ($1, 'Pessoa', $2)", [
      id,
      email,
    ]);
    const plan = planAccountantInvite({
      inviter: { role: "owner", permissions: [], units: "all", panelAccess: true },
      inviterUserId: f.userId,
      accountantUserId: id,
      displayName: "Pessoa",
      email,
      acceptedPayrollNotice: true,
      tenantUnitIds: [f.unitId],
      now: INVITED_AT,
    });
    if (!plan.ok) throw new Error("plano de convite inválido no teste");
    return { f, id, email, plan: plan.value };
  }

  const written = async (tenantId: string, userId: string) =>
    (
      await db.admin.query(
        `select (select count(*)::int from memberships where tenant_id = $1 and user_id = $2) as m,
                (select count(*)::int from audit_log where tenant_id = $1 and target = $2::text) as l`,
        [tenantId, userId],
      )
    ).rows[0];

  it("e-mail já trocado: não grava vínculo nem aceite", async () => {
    const { f, id, email, plan } = await target("trocado");
    await db.admin.query("update users set email = 'outro.trocado@ex.com' where id = $1", [id]);
    expect(await repo().inviteAccountant(f.tenantId, plan, email)).toBe("contact_changed");
    expect(await written(f.tenantId, id)).toEqual({ m: 0, l: 0 });
  });

  it("troca ainda sem commit: o convite espera, vê o e-mail novo e se desfaz", async () => {
    const { f, id, email, plan } = await target("corrida");
    const result = await runWhileHolding(
      db.admin,
      async (client) => {
        await client.query("select 1 from users where id = $1 for update", [id]);
        await client.query("update users set email = 'outro.corrida@ex.com' where id = $1", [id]);
      },
      () => repo().inviteAccountant(f.tenantId, plan, email),
    );
    expect(result).toBe("contact_changed");
    expect(await written(f.tenantId, id)).toEqual({ m: 0, l: 0 });
  });
});
