import { type NewCompany, normalizeBrazilianPhone, validateSignupInput } from "@app/core";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase } from "../src/client";
import { createSignupRepo } from "../src/signup-repo";
import { uuidv7 } from "../src/uuid";
import { startTestDatabase, type TestDatabase } from "./database";
import { createTenant, type TenantFixture } from "./fixtures";
import { runWhileHolding } from "./lock";

let db: TestDatabase;
let a: TenantFixture;

beforeAll(async () => {
  db = await startTestDatabase();
  a = await createTenant(db.admin, "Restaurante A");
});

afterAll(async () => {
  await db?.stop();
});

const repo = () => createSignupRepo(createDatabase(db.auth));

let counter = 0;
const newPhone = () => `+55119${String(60000000 + ++counter)}`;

/** Colaborador da empresa A: a única situação em que o Dono de A pode trocar o contato dele. */
async function seedMember(phone: string | null): Promise<{ id: string; email: string }> {
  const id = uuidv7();
  const email = `membro${++counter}@exemplo.com`;
  await db.admin.query(
    "insert into users (id, name, email, phone_e164) values ($1, 'Membro', $2, $3)",
    [id, email, phone],
  );
  await db.admin.query(
    "insert into memberships (id, tenant_id, user_id, role) values ($1, $2, $3, 'staff')",
    [uuidv7(), a.tenantId, id],
  );
  return { id, email };
}

/** O pedido como o caso de uso o monta depois de conferir que `phone` é o celular confirmado. */
function newCompany(
  user: { id: string; email: string },
  phone: string,
  phoneE164ToSet: string | null = null,
): NewCompany {
  const form = validateSignupInput(
    {
      owner: { phone },
      company: { tradeName: "Cantina Nova", segment: "restaurant" },
      unit: { name: "Matriz", city: "Maceió", uf: "AL" },
      terms: { accepted: true },
    },
    "existing_user",
  );
  const normalized = normalizeBrazilianPhone(phone);
  if (!form.ok || !normalized.ok) throw new Error("formulário de teste inválido");
  const now = new Date();
  return {
    input: form.value,
    userId: user.id,
    phoneE164ToSet,
    expectedContact: { email: user.email, phones: normalized.value.lookupCandidates },
    ids: { tenantId: uuidv7(), unitId: uuidv7(), membershipId: uuidv7() },
    now,
    trialEndsAt: new Date(now.getTime() + 86_400_000),
    signupDate: "2026-12-10",
    legal: { terms: "1", privacy: "1", dpa: "1" },
    emailHash: "hash",
    ip: undefined,
    userAgent: undefined,
  };
}

/** A troca de contato em andamento: linha travada e alterada, ainda sem commit. */
const changing =
  (userId: string, column: "phone_e164" | "email", value: string) =>
  async (client: pg.PoolClient) => {
    await client.query("select id from users where id = $1 for update", [userId]);
    await client.query(`update users set ${column} = $2 where id = $1`, [userId, value]);
  };

async function expectNothingCreated(company: NewCompany): Promise<void> {
  const { rows } = await db.admin.query(
    `select (select count(*)::int from tenants where id = $1) as tenants,
            (select count(*)::int from units where tenant_id = $1) as units,
            (select count(*)::int from memberships where tenant_id = $1) as memberships,
            (select count(*)::int from auth_audit where user_id = $2) as audit`,
    [company.ids.tenantId, company.userId],
  );
  expect(rows[0]).toEqual({ tenants: 0, units: 0, memberships: 0, audit: 0 });
}

describe("createCompany: o contato confirmado ainda precisa valer na gravação (DD-51 j)", () => {
  it("sem troca no meio, cria a empresa", async () => {
    const phone = newPhone();
    const user = await seedMember(phone);
    const company = newCompany(user, phone);
    expect(await repo().createCompany(company)).toEqual({
      ok: true,
      value: { tenantId: company.ids.tenantId },
    });
  });

  it("celular trocado entre a conferência e a gravação: nada é criado", async () => {
    const phone = newPhone();
    const other = newPhone();
    const user = await seedMember(phone);
    const company = newCompany(user, phone);

    const result = await runWhileHolding(db.admin, changing(user.id, "phone_e164", other), () =>
      repo().createCompany(company),
    );

    expect(result).toEqual({ ok: false, error: "contact_changed" });
    await expectNothingCreated(company);
  });

  it("conta sem celular que ganha outro número no meio: nada é criado", async () => {
    const phone = newPhone();
    const other = newPhone();
    const user = await seedMember(null);
    const company = newCompany(user, phone, phone);

    const result = await runWhileHolding(db.admin, changing(user.id, "phone_e164", other), () =>
      repo().createCompany(company),
    );

    expect(result).toEqual({ ok: false, error: "contact_changed" });
    await expectNothingCreated(company);
  });

  it("e-mail trocado no meio (quem controla o e-mail novo ganharia a empresa): nada é criado", async () => {
    const phone = newPhone();
    const user = await seedMember(phone);
    const company = newCompany(user, phone);

    const result = await runWhileHolding(
      db.admin,
      changing(user.id, "email", `outro${++counter}@exemplo.com`),
      () => repo().createCompany(company),
    );

    expect(result).toEqual({ ok: false, error: "contact_changed" });
    await expectNothingCreated(company);
  });
});
