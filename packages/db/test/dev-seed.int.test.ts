import { ACCOUNTANT_PAYROLL_NOTICE_ACTION, resolveSender } from "@app/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase } from "../src/client";
import {
  DEV_EMAILS,
  DEV_PASSWORD,
  DEV_PHONES,
  DevSeedInProductionError,
  seedDevData,
} from "../src/dev-seed";
import { createSenderDirectory } from "../src/sender-directory";
import { startTestDatabase, type TestDatabase } from "./database";

let db: TestDatabase;

beforeAll(async () => {
  db = await startTestDatabase();
});

afterAll(async () => {
  await db?.stop();
});

describe("seed de desenvolvimento", () => {
  it("recusa rodar em produção, sem gravar nada", async () => {
    await expect(seedDevData(createDatabase(db.admin), "production")).rejects.toBeInstanceOf(
      DevSeedInProductionError,
    );
    const { rows } = await db.admin.query("select count(*)::int as n from tenants");
    expect(rows[0].n).toBe(0);
  });

  it("pode rodar mais de uma vez sem duplicar", async () => {
    await seedDevData(createDatabase(db.admin), "development");
    await seedDevData(createDatabase(db.admin), "development");
    const { rows } = await db.admin.query(
      "select (select count(*)::int from tenants) as tenants, (select count(*)::int from memberships) as memberships",
    );
    expect(rows[0]).toEqual({ tenants: 2, memberships: 8 });
    const links = await db.admin.query("select count(*)::int as n from membership_units");
    expect(links.rows[0].n).toBe(4);
  });

  it("grava cadastros de apoio completos: tipos, cartão padrão, 'Não informado' e canal padrão", async () => {
    await seedDevData(createDatabase(db.admin), "development");
    const { rows } = await db.admin.query(
      `select
         (select count(*)::int from payment_methods where name = 'Não informada') as no_method,
         (select count(*)::int from sales_channels where name = 'Não informado') as no_channel,
         (select count(*)::int from payment_methods where is_default_card and type = 'credit') as card,
         (select count(*)::int from sales_channels where type = 'app' and name = 'iFood') as app,
         (select count(*)::int from units where default_sales_channel_id is not null and city is not null and uf is not null) as units_ready,
         (select count(*)::int from units) as units`,
    );
    expect(rows[0]).toEqual({
      no_method: 2,
      no_channel: 2,
      card: 2,
      app: 2,
      units_ready: 3,
      units: 3,
    });
  });

  it("a Contadora Demo existe só com e-mail, vê as duas empresas e o canal a ignora (DD-20, DE-26)", async () => {
    await seedDevData(createDatabase(db.admin), "development");
    const { rows } = await db.admin.query(
      `select u.phone_e164, u.email, m.role, m.all_units, m.panel_access, m.status
       from users u join memberships m on m.user_id = u.id
       where u.email = $1 order by m.tenant_id`,
      [DEV_EMAILS.accountant],
    );
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row).toMatchObject({
        phone_e164: null,
        role: "accountant",
        all_units: true,
        panel_access: true,
        status: "active",
      });
    }
    // Sem celular ela nunca é achada; e, mesmo que tivesse, o vínculo de contador é descartado.
    const directory = createSenderDirectory(createDatabase(db.ingest));
    expect(resolveSender(await directory.findMemberships([]))).toEqual({ kind: "unknown" });
  });

  it("grava o aceite da Contadora Demo nas duas empresas, uma vez cada", async () => {
    await seedDevData(createDatabase(db.admin), "development");
    await seedDevData(createDatabase(db.admin), "development");
    const { rows } = await db.admin.query(
      `select t.name as tenant, actor.email as actor,
              l.metadata->>'payrollNoticeAcceptedAt' as accepted_at
         from audit_log l
         join tenants t on t.id = l.tenant_id
         join users actor on actor.id = l.actor_id
         join users target on target.id::text = l.target
        where l.action = $1 and target.email = $2
        order by t.name`,
      [ACCOUNTANT_PAYROLL_NOTICE_ACTION, DEV_EMAILS.accountant],
    );
    expect(rows).toEqual([
      {
        tenant: "Restaurante Demo",
        actor: DEV_EMAILS.owner,
        accepted_at: "2026-01-01T12:00:00.000Z",
      },
      {
        tenant: "Restaurante Demo 2",
        actor: DEV_EMAILS.twoRestaurants,
        accepted_at: "2026-01-01T12:00:00.000Z",
      },
    ]);
  });

  it("cada telefone cai no caso de teste prometido", async () => {
    const directory = createSenderDirectory(createDatabase(db.ingest));
    const resolve = async (phone: string) =>
      resolveSender(await directory.findMemberships([phone]));

    const owner = await resolve(DEV_PHONES.owner);
    expect(owner).toMatchObject({ kind: "known", defaultUnitId: expect.any(String) });
    if (owner.kind === "known") expect(owner.sender.role).toBe("owner");

    const manager = await resolve(DEV_PHONES.manager);
    expect(manager).toMatchObject({ kind: "known" });
    if (manager.kind === "known") {
      expect(manager.sender.role).toBe("manager");
      expect(manager.sender.allUnits).toBe(false);
      expect(manager.sender.unitIds).toHaveLength(2);
    }
    const staff = await resolve(DEV_PHONES.staff);
    expect(staff).toMatchObject({ kind: "known" });
    if (staff.kind === "known") {
      expect(staff.sender.role).toBe("staff");
      expect(staff.sender.unitIds).toHaveLength(1);
    }

    const two = await resolve(DEV_PHONES.twoRestaurants);
    expect(two).toMatchObject({ kind: "known", tenantCount: 2 });
    if (two.kind === "known") expect(two.sender.tenantName).toBe("Restaurante Demo");

    expect(await resolve(DEV_PHONES.deactivated)).toEqual({ kind: "unknown" });
  });

  it("login do painel: todos com e-mail verificado e o dono com a senha conhecida de desenvolvimento", async () => {
    await seedDevData(createDatabase(db.admin), "development");
    const { rows } = await db.admin.query<{ email: string; email_verified: boolean }>(
      "select email, email_verified from users order by email",
    );
    expect(rows.map((r) => r.email)).toEqual(Object.values(DEV_EMAILS).sort());
    expect(rows.every((r) => r.email_verified)).toBe(true);

    const accounts = await db.admin.query<{ email: string; password: string }>(
      `select u.email, a.password from accounts a join users u on u.id = a.user_id
        where a.provider_id = 'credential' and a.account_id = a.user_id::text`,
    );
    expect(accounts.rows.map((r) => r.email)).toEqual([DEV_EMAILS.owner]);
    // Formato do Better Auth: sal (32 hex) e chave scrypt (128 hex); nunca a senha em claro.
    expect(accounts.rows[0]?.password).toMatch(/^[0-9a-f]{32}:[0-9a-f]{128}$/);
    expect(accounts.rows[0]?.password).not.toContain(DEV_PASSWORD);
  });
});
