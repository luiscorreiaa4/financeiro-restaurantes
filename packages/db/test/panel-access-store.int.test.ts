import { type PanelMembership, resolvePanelContext } from "@app/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAuthStore } from "../src/auth-store";
import { createDatabase, createPool, withTenant } from "../src/client";
import {
  createOwnedUnitsStore,
  createPanelAccessStore,
  createTenantUnitsReader,
  hasAnyActiveMembership,
} from "../src/panel-access-store";
import { uuidv7 } from "../src/uuid";
import { startTestDatabase, type TestDatabase } from "./database";
import { createTenant, type TenantFixture } from "./fixtures";

const PERMISSION_DENIED = "42501";

let db: TestDatabase;
let authPool: ReturnType<typeof createPool>;
let appPool: ReturnType<typeof createPool>;
let panelStore: ReturnType<typeof createPanelAccessStore>;
let authStore: ReturnType<typeof createAuthStore>;
let a: TenantFixture;
let b: TenantFixture;

beforeAll(async () => {
  db = await startTestDatabase();
  authPool = createPool(db.urls.auth);
  appPool = createPool(db.urls.app);
  panelStore = createPanelAccessStore(createDatabase(authPool), createDatabase(appPool));
  authStore = createAuthStore(createDatabase(authPool));
  a = await createTenant(db.admin, "Restaurante A");
  b = await createTenant(db.admin, "Restaurante B");
});

afterAll(async () => {
  await authPool?.end();
  await appPool?.end();
  await db?.stop();
});

async function newUser(): Promise<string> {
  const id = uuidv7();
  await db.admin.query("insert into users (id, name, email) values ($1, 'Pessoa', $2)", [
    id,
    `${id}@ex.com`,
  ]);
  return id;
}

async function newTenant(status = "active", name = "Empresa"): Promise<string> {
  const id = uuidv7();
  await db.admin.query(
    "insert into tenants (id,name,status,trial_started_at,trial_ends_at) values ($1,$2,$3,now()-interval '1 day',now()+interval '13 days')",
    [id, name, status],
  );
  await db.admin.query("insert into subscriptions(id,tenant_id) values ($1,$2)", [uuidv7(), id]);
  return id;
}

/** Empresa encerrada não recebe dado novo (RF37.R6): encerre depois de cadastrar tudo. */
const closeTenant = (tenantId: string) =>
  db.admin.query("update tenants set status = 'closed' where id = $1", [tenantId]);

async function newUnit(tenantId: string, name: string, status = "active"): Promise<string> {
  const id = uuidv7();
  await db.admin.query("insert into units (id, tenant_id, name, status) values ($1, $2, $3, $4)", [
    id,
    tenantId,
    name,
    status,
  ]);
  return id;
}

interface MembershipOptions {
  role?: string;
  allUnits?: boolean;
  panelAccess?: boolean;
  status?: string;
  deactivated?: boolean;
  unitIds?: string[];
  permissions?: string[];
  preferredAt?: Date | null;
}

async function newMembership(
  tenantId: string,
  userId: string,
  o: MembershipOptions = {},
): Promise<string> {
  const id = uuidv7();
  await db.admin.query(
    `insert into memberships
       (id, tenant_id, user_id, role, all_units, panel_access, status, deactivated_at, permissions, preferred_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10)`,
    [
      id,
      tenantId,
      userId,
      o.role ?? "owner",
      o.allUnits ?? false,
      o.panelAccess ?? false,
      o.status ?? "active",
      o.deactivated ? new Date("2026-11-01T00:00:00Z") : null,
      JSON.stringify(o.permissions ?? []),
      o.preferredAt ?? null,
    ],
  );
  for (const unitId of o.unitIds ?? []) {
    await db.admin.query(
      "insert into membership_units (id, tenant_id, membership_id, unit_id) values ($1, $2, $3, $4)",
      [uuidv7(), tenantId, id, unitId],
    );
  }
  return id;
}

async function authError(sql: string): Promise<string | undefined> {
  try {
    await authPool.query(sql);
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

describe("migration 0017: leitura do app_auth por coluna (DD-31)", () => {
  it("app_auth lê nome e situação da empresa, não a linha inteira nem a razão social", async () => {
    const { rows } = await authPool.query("select id, name, status from tenants where id = $1", [
      a.tenantId,
    ]);
    expect(rows).toEqual([{ id: a.tenantId, name: "Restaurante A", status: "active" }]);
    // O CNPJ passou a ser legível na 0031 (F13a, DD-51): coberto em `migrations-f13`.
    expect(await authError("select * from tenants")).toBe(PERMISSION_DENIED);
    expect(await authError("select legal_name from tenants")).toBe(PERMISSION_DENIED);
  });

  it("o Drizzle gera só as colunas pedidas e funciona sob GRANT de colunas (passo 1)", async () => {
    const { tenants } = await import("../schema");
    const { eq } = await import("drizzle-orm");
    const drizzleDb = createDatabase(authPool);
    const rows = await drizzleDb
      .select({ id: tenants.id, name: tenants.name, status: tenants.status })
      .from(tenants)
      .where(eq(tenants.id, a.tenantId));
    expect(rows).toEqual([{ id: a.tenantId, name: "Restaurante A", status: "active" }]);
  });

  it("app_auth lê id, tenant_id e status de units, não o name", async () => {
    const { rows } = await authPool.query("select id, tenant_id, status from units where id = $1", [
      a.unitId,
    ]);
    expect(rows).toEqual([{ id: a.unitId, tenant_id: a.tenantId, status: "active" }]);
    expect(await authError("select name from units")).toBe(PERMISSION_DENIED);
    expect(await authError("select cnpj from units")).toBe(PERMISSION_DENIED);
  });

  it("app_auth só lê (não grava) em tenants, units e membership_units", async () => {
    expect(await authError("update tenants set name = 'x'")).toBe(PERMISSION_DENIED);
    expect(await authError("delete from units")).toBe(PERMISSION_DENIED);
    expect(await authError("delete from membership_units")).toBe(PERMISSION_DENIED);
  });
});

describe("listPanelMemberships", () => {
  it("traz só vínculos ativos ou convidados com painel, com unitIds, de todas as empresas do usuário e de nenhum outro usuário", async () => {
    const user = await newUser();
    const other = await newUser();
    const t1 = await newTenant("active", "Empresa Um");
    const t2 = await newTenant("read_only", "Empresa Dois");
    const t3 = await newTenant("active", "Empresa Três");
    const u1 = await newUnit(t1, "Loja 1");
    const u2 = await newUnit(t2, "Loja 2");
    const u3 = await newUnit(t3, "Loja 3");
    await db.admin.query("update tenants set cnpj = '11222333000181' where id = $1", [t1]);
    const preferredAt = new Date("2026-11-05T10:00:00Z");
    const owner = await newMembership(t1, user, { role: "owner", allUnits: true, preferredAt });
    const accountant = await newMembership(t2, user, {
      role: "accountant",
      unitIds: [u2],
      permissions: ["EXPORTAR_DADOS"],
    });
    // Fora: lançador sem painel, vínculo desativado e vínculo de outro usuário.
    await newMembership(t3, user, { role: "staff", panelAccess: false, unitIds: [u3] });
    const t4 = await newTenant();
    await newUnit(t4, "Loja 4");
    await newMembership(t4, user, { role: "owner", allUnits: true, deactivated: true });
    const t5 = await newTenant();
    await newUnit(t5, "Loja 5");
    const invited = await newMembership(t5, user, {
      role: "owner",
      allUnits: true,
      status: "invited",
    });
    await newMembership(t1, other, { role: "owner", allUnits: true });

    const result = await panelStore.listPanelMemberships(user);

    expect(result.map((m) => m.membershipId).sort()).toEqual([owner, accountant, invited].sort());
    const byTenant = new Map(result.map((m) => [m.tenantId, m]));
    expect(byTenant.get(t1)).toEqual({
      membershipId: owner,
      tenantId: t1,
      tenantName: "Empresa Um",
      tenantCnpj: "11222333000181",
      accountStatus: "active",
      status: "active",
      role: "owner",
      permissions: [],
      panelAccess: false,
      allUnits: true,
      unitIds: [u1],
      defaultUnitId: null,
      preferredAt,
      createdAt: expect.any(Date),
    } satisfies PanelMembership);
    expect(byTenant.get(t5)).toMatchObject({ status: "invited", tenantCnpj: null });
    expect(byTenant.get(t2)).toMatchObject({
      accountStatus: "read_only",
      role: "accountant",
      permissions: ["EXPORTAR_DADOS"],
      allUnits: false,
      unitIds: [u2],
      preferredAt: null,
    });
    expect(await panelStore.listPanelMemberships(uuidv7())).toEqual([]);
  });

  it("convidado sem painel continua fora", async () => {
    const user = await newUser();
    const t = await newTenant();
    const u = await newUnit(t, "Loja");
    await newMembership(t, user, {
      role: "staff",
      panelAccess: false,
      status: "invited",
      unitIds: [u],
    });
    expect(await panelStore.listPanelMemberships(user)).toEqual([]);
    expect(await authStore.panelEntry(user)).toEqual({
      kind: "restricted",
      reason: "no_membership",
    });
  });

  it("invited com deactivated_at não entra", async () => {
    const user = await newUser();
    const t = await newTenant();
    await newUnit(t, "Loja");
    await newMembership(t, user, {
      role: "owner",
      allUnits: true,
      status: "invited",
      deactivated: true,
    });
    expect(await panelStore.listPanelMemberships(user)).toEqual([]);
    expect(await authStore.panelEntry(user)).toEqual({
      kind: "restricted",
      reason: "no_membership",
    });
  });

  it("lançador com painel liberado entra na lista", async () => {
    const user = await newUser();
    const t = await newTenant();
    const u = await newUnit(t, "Loja");
    await newMembership(t, user, { role: "staff", panelAccess: true, unitIds: [u] });
    const result = await panelStore.listPanelMemberships(user);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ role: "staff", panelAccess: true, unitIds: [u] });
  });

  it("unitIds exclui unidade inativa; com all_units traz todas as ativas", async () => {
    const user = await newUser();
    const manager = await newUser();
    const t = await newTenant();
    const active1 = await newUnit(t, "Ativa 1");
    const active2 = await newUnit(t, "Ativa 2");
    const inactive = await newUnit(t, "Inativa", "inactive");
    await newMembership(t, user, { role: "owner", allUnits: true });
    const t2 = await newTenant();
    const x = await newUnit(t2, "X");
    const y = await newUnit(t2, "Y", "inactive");
    await newMembership(t, manager, { role: "manager", unitIds: [active1, inactive] });
    await newMembership(t2, manager, { role: "manager", unitIds: [x, y] });

    const [ownerRow] = await panelStore.listPanelMemberships(user);
    expect([...(ownerRow?.unitIds ?? [])].sort()).toEqual([active1, active2].sort());

    const managerRows = await panelStore.listPanelMemberships(manager);
    const byTenant = new Map(managerRows.map((m) => [m.tenantId, m]));
    expect(byTenant.get(t)?.unitIds).toEqual([active1]);
    expect(byTenant.get(t2)?.unitIds).toEqual([x]);
  });

  it("as unidades de uma empresa não vazam para o vínculo de outra", async () => {
    const user = await newUser();
    const manager = await newUser();
    await newMembership(a.tenantId, user, { role: "owner", allUnits: true });
    await newMembership(b.tenantId, manager, { role: "manager", unitIds: [b.unitId] });
    const [row] = await panelStore.listPanelMemberships(user);
    expect(row?.unitIds).toEqual([a.unitId]);
    const [managerRow] = await panelStore.listPanelMemberships(manager);
    expect(managerRow?.unitIds).toEqual([b.unitId]);
  });
});

describe("hasActiveMembership (DD-31)", () => {
  it("falso quando a única empresa está closed", async () => {
    const user = await newUser();
    const t = await newTenant();
    await newUnit(t, "Loja");
    await newMembership(t, user, { role: "owner", allUnits: true });
    await closeTenant(t);
    expect(await authStore.hasActiveMembership(user)).toBe(false);
  });

  it("falso para gerente em empresa canceled e verdadeiro para owner", async () => {
    const owner = await newUser();
    const manager = await newUser();
    const t = await newTenant("canceled");
    const u = await newUnit(t, "Loja");
    await newMembership(t, owner, { role: "owner", allUnits: true });
    await newMembership(t, manager, { role: "manager", unitIds: [u] });
    expect(await authStore.hasActiveMembership(owner)).toBe(true);
    expect(await authStore.hasActiveMembership(manager)).toBe(false);
  });

  it("falso quando o vínculo não tem nenhuma unidade ativa", async () => {
    const user = await newUser();
    const t = await newTenant();
    const inactive = await newUnit(t, "Fechada", "inactive");
    await newMembership(t, user, { role: "manager", unitIds: [inactive] });
    expect(await authStore.hasActiveMembership(user)).toBe(false);
  });

  it("concorda com resolvePanelContext(listPanelMemberships) em todas as personas", async () => {
    interface Persona {
      tenantStatus: string;
      role: string;
      panelAccess?: boolean;
      allUnits?: boolean;
      deactivated?: boolean;
      status?: string;
      unitStatus?: string;
      withUnits?: boolean;
    }
    const personas: Persona[] = [];
    for (const tenantStatus of ["active", "read_only", "canceled", "closed"]) {
      for (const role of ["owner", "manager", "staff", "accountant"]) {
        for (const panelAccess of [false, true]) {
          for (const allUnits of [false, true]) {
            for (const unitStatus of ["active", "inactive"]) {
              personas.push({ tenantStatus, role, panelAccess, allUnits, unitStatus });
            }
          }
        }
      }
    }
    personas.push(
      { tenantStatus: "active", role: "owner", allUnits: true, deactivated: true },
      { tenantStatus: "active", role: "owner", allUnits: true, status: "invited" },
      { tenantStatus: "active", role: "accountant", status: "invited" },
      { tenantStatus: "active", role: "staff", panelAccess: true, status: "invited" },
      { tenantStatus: "active", role: "staff", panelAccess: false, status: "invited" },
      { tenantStatus: "active", role: "owner", status: "invited", deactivated: true },
      { tenantStatus: "active", role: "manager", withUnits: false },
    );

    let allowed = 0;
    let denied = 0;
    for (const p of personas) {
      const user = await newUser();
      const closed = p.tenantStatus === "closed";
      const t = await newTenant(closed ? "active" : p.tenantStatus);
      const u = await newUnit(t, "Loja", p.unitStatus ?? "active");
      await newMembership(t, user, {
        role: p.role,
        panelAccess: p.panelAccess ?? false,
        allUnits: p.allUnits ?? false,
        deactivated: p.deactivated ?? false,
        status: p.status ?? "active",
        unitIds: p.allUnits || p.withUnits === false ? [] : [u],
      });
      if (closed) await closeTenant(t);
      const expected = (await authStore.panelEntry(user)).kind === "full";
      expect(await authStore.hasActiveMembership(user), JSON.stringify(p)).toBe(expected);
      // RF05.R8: convidado com painel entra; sem painel ou desativado, não.
      if (p.status === "invited") {
        const withPanel = p.role !== "staff" || p.panelAccess === true;
        expect(expected, JSON.stringify(p)).toBe(withPanel && p.deactivated !== true);
      }
      // A entrada completa também concorda com a regra pura do painel.
      expect(resolvePanelContext(await panelStore.listPanelMemberships(user), null).ok).toBe(
        expected,
      );
      if (expected) allowed++;
      else denied++;
    }
    // O cenário precisa exercitar os dois lados.
    expect(allowed).toBeGreaterThan(0);
    expect(denied).toBeGreaterThan(0);
  });
});

describe("panelEntry (DD-33, A4)", () => {
  it("dono sem unidade ativa: restrito owner_no_unit", async () => {
    const user = await newUser();
    const t = await newTenant();
    await newMembership(t, user, { role: "owner", allUnits: true });
    expect(await authStore.panelEntry(user)).toEqual({
      kind: "restricted",
      reason: "owner_no_unit",
    });
    expect(await authStore.hasActiveMembership(user)).toBe(false);
  });

  it("dono com a empresa A sem unidade e a B normal: full", async () => {
    const user = await newUser();
    const ta = await newTenant();
    const tb = await newTenant();
    await newUnit(tb, "Loja");
    await newMembership(ta, user, { role: "owner", allUnits: true });
    await newMembership(tb, user, { role: "owner", allUnits: true });
    expect(await authStore.panelEntry(user)).toEqual({ kind: "full" });
  });

  it("só vínculo desativado: restrito no_membership", async () => {
    const user = await newUser();
    const t = await newTenant();
    await newUnit(t, "Loja");
    await newMembership(t, user, { role: "owner", allUnits: true, deactivated: true });
    expect(await authStore.panelEntry(user)).toEqual({
      kind: "restricted",
      reason: "no_membership",
    });
  });

  it("convidado com painel aparece na lista e a entrada é completa", async () => {
    const user = await newUser();
    const t = await newTenant();
    await newUnit(t, "Loja");
    const id = await newMembership(t, user, { role: "owner", allUnits: true, status: "invited" });
    const list = await panelStore.listPanelMemberships(user);
    expect(list.map((m) => [m.membershipId, m.status])).toEqual([[id, "invited"]]);
    expect(await authStore.panelEntry(user)).toEqual({ kind: "full" });
    // Entrar não ativa: quem ativa é a primeira requisição na empresa (`activateInvited`).
    expect(await hasAnyActiveMembership(createDatabase(authPool), user)).toBe(false);
  });

  it("usuário sem nenhum vínculo: restrito no_membership", async () => {
    expect(await authStore.panelEntry(await newUser())).toEqual({
      kind: "restricted",
      reason: "no_membership",
    });
  });

  it("gerente sem unidade ativa: recusado ask_owner", async () => {
    const user = await newUser();
    const t = await newTenant();
    const inactive = await newUnit(t, "Fechada", "inactive");
    await newMembership(t, user, { role: "manager", unitIds: [inactive] });
    expect(await authStore.panelEntry(user)).toEqual({ kind: "refused", reason: "ask_owner" });
  });

  it("lançador ativo sem painel: recusado no_access", async () => {
    const user = await newUser();
    const t = await newTenant();
    const u = await newUnit(t, "Loja");
    await newMembership(t, user, { role: "staff", panelAccess: false, unitIds: [u] });
    expect(await authStore.panelEntry(user)).toEqual({ kind: "refused", reason: "no_access" });
  });

  it("dono de empresa closed: recusado no_access", async () => {
    const user = await newUser();
    const t = await newTenant();
    await newUnit(t, "Loja");
    await newMembership(t, user, { role: "owner", allUnits: true });
    await closeTenant(t);
    expect(await authStore.panelEntry(user)).toEqual({ kind: "refused", reason: "no_access" });
  });

  it("hasAnyActiveMembership lê só vínculos ativos e não desativados", async () => {
    const t = await newTenant();
    const none = await newUser();
    const active = await newUser();
    const off = await newUser();
    const inv = await newUser();
    await newMembership(t, active, { role: "staff" });
    await newMembership(t, off, { role: "staff", deactivated: true });
    await newMembership(t, inv, { role: "staff", status: "invited" });
    const d = createDatabase(authPool);
    expect(await hasAnyActiveMembership(d, none)).toBe(false);
    expect(await hasAnyActiveMembership(d, active)).toBe(true);
    expect(await hasAnyActiveMembership(d, off)).toBe(false);
    expect(await hasAnyActiveMembership(d, inv)).toBe(false);
  });
});

describe("activateInvited (RF05.R8, DD-51)", () => {
  async function invitedAccountant() {
    const userId = await newUser();
    const tenantId = await newTenant();
    await newUnit(tenantId, "Loja");
    const membershipId = await newMembership(tenantId, userId, {
      role: "accountant",
      allUnits: true,
      status: "invited",
    });
    return { tenantId, membershipId, userId };
  }

  async function statusOf(membershipId: string): Promise<string | undefined> {
    const { rows } = await db.admin.query<{ status: string }>(
      "select status from memberships where id = $1",
      [membershipId],
    );
    return rows[0]?.status;
  }

  async function activations(membershipId: string) {
    const { rows } = await db.admin.query(
      `select tenant_id, actor_id, action, target, metadata from audit_log
        where action = 'member.activated_by_panel' and target = $1`,
      [membershipId],
    );
    return rows;
  }

  it("activateInvited muda uma vez e audita uma vez com duas chamadas paralelas", async () => {
    const input = await invitedAccountant();
    // Trava a linha por fora: as duas chamadas ficam em voo ao mesmo tempo, sem depender de sorte.
    const blocker = await db.admin.connect();
    let calls: Promise<boolean[]>;
    try {
      await blocker.query("begin");
      await blocker.query("select id from memberships where id = $1 for update", [
        input.membershipId,
      ]);
      calls = Promise.all([panelStore.activateInvited(input), panelStore.activateInvited(input)]);
      await expect
        .poll(async () => {
          const { rows } = await db.admin.query<{ waiting: number }>(
            "select count(*)::int as waiting from pg_stat_activity where wait_event_type = 'Lock'",
          );
          return rows[0]?.waiting;
        })
        .toBe(2);
      await blocker.query("commit");
    } finally {
      // Sem efeito depois do commit; se o teste falhar antes, não devolve a transação aberta.
      await blocker.query("rollback");
      blocker.release();
    }

    expect((await calls).sort()).toEqual([false, true]);
    expect(await statusOf(input.membershipId)).toBe("active");
    expect(await activations(input.membershipId)).toEqual([
      {
        tenant_id: input.tenantId,
        actor_id: input.userId,
        action: "member.activated_by_panel",
        target: input.membershipId,
        metadata: {},
      },
    ]);
    expect(await panelStore.activateInvited(input)).toBe(false);
    expect(await activations(input.membershipId)).toHaveLength(1);
  });

  it("activateInvited não toca vínculo desativado", async () => {
    const userId = await newUser();
    const tenantId = await newTenant();
    // Dado legado: convidado com `deactivated_at` preenchido.
    const legacy = await newMembership(tenantId, userId, {
      role: "owner",
      status: "invited",
      deactivated: true,
    });
    expect(await panelStore.activateInvited({ tenantId, membershipId: legacy, userId })).toBe(
      false,
    );
    expect(await statusOf(legacy)).toBe("invited");

    const other = await newUser();
    const off = await newMembership(tenantId, other, {
      role: "manager",
      status: "deactivated",
      deactivated: true,
    });
    expect(await panelStore.activateInvited({ tenantId, membershipId: off, userId: other })).toBe(
      false,
    );
    expect(await statusOf(off)).toBe("deactivated");
    expect(await activations(legacy)).toEqual([]);
    expect(await activations(off)).toEqual([]);
  });

  it("activateInvited só atinge o vínculo daquele usuário na empresa informada", async () => {
    const target = await invitedAccountant();
    const stranger = await invitedAccountant();
    expect(await panelStore.activateInvited({ ...target, userId: stranger.userId })).toBe(false);
    expect(await panelStore.activateInvited({ ...target, tenantId: stranger.tenantId })).toBe(
      false,
    );
    expect(await statusOf(target.membershipId)).toBe("invited");
    expect(await statusOf(stranger.membershipId)).toBe("invited");
    expect(await activations(target.membershipId)).toEqual([]);
  });
});

describe("createTenantUnitsReader", () => {
  it("listActiveUnits sob withTenant(A) não vê unidade de B (RNF02.CA01) e vem ordenada por nome", async () => {
    const t = await newTenant();
    await newUnit(t, "Zeta");
    await newUnit(t, "Alfa");
    await newUnit(t, "Inativa", "inactive");
    const appDb = createDatabase(appPool);
    const reader = createTenantUnitsReader();

    const forA = await withTenant(appDb, a.tenantId, (tx) => reader.listActiveUnits(tx));
    expect(forA).toEqual([{ id: a.unitId, name: "Matriz" }]);
    expect(forA.some((u) => u.id === b.unitId)).toBe(false);

    const forT = await withTenant(appDb, t, (tx) => reader.listActiveUnits(tx));
    expect(forT.map((u) => u.name)).toEqual(["Alfa", "Zeta"]);
  });
});

describe("ownedCompanies (F9, DD-55)", () => {
  it("traz só empresa não encerrada, sem unidade ativa, com vínculo ativo de dono da pessoa", async () => {
    const store = createOwnedUnitsStore(createDatabase(authPool));
    const me = await newUser();
    const other = await newUser();
    const insert = async (tenantId: string, userId: string, role: string, status = "active") => {
      const id = uuidv7();
      await db.admin.query(
        `insert into memberships (id, tenant_id, user_id, role, all_units, status, deactivated_at)
         values ($1, $2, $3, $4, true, $5, $6)`,
        [id, tenantId, userId, role, status, status === "deactivated" ? new Date() : null],
      );
      return id;
    };
    const noUnit = await newTenant("active", "Zeta sem unidade");
    const inactiveUnit = await newTenant("active", "Alfa com inativa");
    await newUnit(inactiveUnit, "Fechada", "inactive");
    const mine = [await insert(noUnit, me, "owner"), await insert(inactiveUnit, me, "owner")];
    const withUnit = await newTenant("active", "Com unidade");
    await newUnit(withUnit, "Aberta");
    await insert(withUnit, me, "owner");
    for (const [role, status] of [
      ["manager", "active"],
      ["accountant", "active"],
      ["owner", "deactivated"],
      ["owner", "invited"],
    ] as const)
      await insert(await newTenant(), me, role, status);
    await insert(await newTenant(), other, "owner");
    const closed = await newTenant();
    await insert(closed, me, "owner");
    await closeTenant(closed);

    expect(await store.ownedCompanies(me)).toEqual([
      {
        membershipId: mine[1],
        tenantId: inactiveUnit,
        tenantName: "Alfa com inativa",
        accountStatus: "active",
      },
      {
        membershipId: mine[0],
        tenantId: noUnit,
        tenantName: "Zeta sem unidade",
        accountStatus: "active",
      },
    ]);
  });
});
