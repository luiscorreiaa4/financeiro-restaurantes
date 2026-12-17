import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { asTenant, attempt, startTestDatabase, type TestDatabase } from "../test/database";
import { createTenant, type TenantFixture } from "../test/fixtures";
import { uuidv7 } from "./uuid";

/**
 * Acesso do suporte a lançamentos (RF38.R3, desenho F10 C14, C15, C25): o banco, e não só o código,
 * recusa ao papel `app_internal` o lançamento de uma empresa sem autorização vigente do dono e
 * qualquer lançamento de categoria sensível.
 */
const NO_PRIVILEGE = "42501";
const CHECK_VIOLATION = "23514";

type GrantKind = "none" | "active" | "expired" | "revoked";

let db: TestDatabase;
let a: TenantFixture;
let b: TenantFixture;

/** Lançamentos extras da empresa A, por situação da categoria. */
const extra = {
  sensitive: uuidv7(),
  system: uuidv7(),
  noCategory: uuidv7(),
  foreignCategory: uuidv7(),
  trashed: uuidv7(),
  underSensitiveParent: uuidv7(),
  underOkParent: uuidv7(),
  systemSensitive: uuidv7(),
};
let sensitiveCategoryId: string;
let systemCategoryId: string;

async function addEntry(
  f: TenantFixture,
  id: string,
  categoryId: string | null,
  deletedAt: string | null = null,
) {
  await db.admin.query(
    `insert into entries (id, tenant_id, unit_id, type, occurred_on, paid_on, description,
       amount_cents, net_cents, category_id, created_by, deleted_at)
     values ($1, $2, $3, 'expense', '2026-10-27', '2026-10-27', 'Extra', 500, 500, $4, $5, $6)`,
    [id, f.tenantId, f.unitId, categoryId, f.userId, deletedAt],
  );
}

beforeAll(async () => {
  db = await startTestDatabase();
  a = await createTenant(db.admin, "Restaurante A");
  b = await createTenant(db.admin, "Restaurante B");
  sensitiveCategoryId = uuidv7();
  systemCategoryId = uuidv7();
  await db.admin.query(
    `insert into categories (id, tenant_id, name, kind, dre_group, is_sensitive)
     values ($1, $2, 'Folha', 'expense', 'pessoal', true)`,
    [sensitiveCategoryId, a.tenantId],
  );
  await db.admin.query(
    `insert into categories (id, tenant_id, name, kind, dre_group)
     values ($1, null, 'Do sistema', 'expense', 'outras')`,
    [systemCategoryId],
  );
  // Hierarquia: subcategoria não sensível sob pai sensível (M3) e sob pai comum; sensível do sistema (M6).
  const sensitiveParentId = uuidv7();
  const sensitiveChildId = uuidv7();
  const okParentId = uuidv7();
  const okChildId = uuidv7();
  const systemSensitiveId = uuidv7();
  for (const [id, tenant, parent, name, sensitive] of [
    [sensitiveParentId, a.tenantId, null, "Pessoal (pai)", true],
    [sensitiveChildId, a.tenantId, sensitiveParentId, "Extras de pessoal", false],
    [okParentId, a.tenantId, null, "Despesas (pai)", false],
    [okChildId, a.tenantId, okParentId, "Despesas filha", false],
    [systemSensitiveId, null, null, "Folha do sistema", true],
  ] as const) {
    await db.admin.query(
      `insert into categories (id, tenant_id, parent_id, name, kind, dre_group, is_sensitive)
       values ($1, $2, $3, $4, 'expense', 'outras', $5)`,
      [id, tenant, parent, name, sensitive],
    );
  }
  await addEntry(a, extra.underSensitiveParent, sensitiveChildId);
  await addEntry(a, extra.underOkParent, okChildId);
  await addEntry(a, extra.systemSensitive, systemSensitiveId);
  await addEntry(a, extra.sensitive, sensitiveCategoryId);
  await addEntry(a, extra.system, systemCategoryId);
  await addEntry(a, extra.noCategory, null);
  // Categoria de outra empresa: o gatilho `entries_category_scope` (0001) já a recusa, então o
  // teste o desliga só nesta conexão para provar que a política também falha fechado.
  const admin = await db.admin.connect();
  try {
    await admin.query("set session_replication_role = replica");
    await admin.query(
      `insert into entries (id, tenant_id, unit_id, type, occurred_on, paid_on, description,
         amount_cents, net_cents, category_id, created_by)
       values ($1, $2, $3, 'expense', '2026-10-27', '2026-10-27', 'Extra', 500, 500, $4, $5)`,
      [extra.foreignCategory, a.tenantId, a.unitId, b.categoryId, a.userId],
    );
    await admin.query("set session_replication_role = origin");
  } finally {
    admin.release();
  }
  await addEntry(a, extra.trashed, a.categoryId, "2026-10-28T00:00:00Z");
});

afterAll(async () => {
  await db?.stop();
});

/** Troca a autorização da empresa: apaga as anteriores (e o que as referencia) e cria uma. */
async function setGrant(f: TenantFixture, kind: GrantKind): Promise<string | null> {
  await db.admin.query("delete from support_access_views where tenant_id = $1", [f.tenantId]);
  await db.admin.query("delete from support_access_grants where tenant_id = $1", [f.tenantId]);
  if (kind === "none") return null;
  const id = uuidv7();
  const times = {
    active: ["1 hour", "23 hours", null],
    expired: ["25 hours", "-1 hour", null],
    revoked: ["1 hour", "23 hours", "1 minute"],
  }[kind];
  await db.admin.query(
    `insert into support_access_grants (id, tenant_id, granted_by, created_at, expires_at, revoked_at, revoked_by)
     values ($1, $2, $3, now() - $4::interval, now() + $5::interval,
             case when $6::text is null then null else now() - $6::interval end,
             case when $6::text is null then null else $3::uuid end)`,
    [id, f.tenantId, f.userId, times[0], times[1], times[2]],
  );
  return id;
}

async function rolledBack<T>(pool: pg.Pool, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    return await fn(client);
  } finally {
    await client.query("rollback").catch(() => undefined);
    client.release();
  }
}

/** Ids dos lançamentos que o `app_internal` consegue ler da empresa. */
async function readable(f: TenantFixture): Promise<string[]> {
  const { rows } = await db.internal.query<{ id: string }>(
    "select id from entries where tenant_id = $1 order by id",
    [f.tenantId],
  );
  return rows.map((row) => row.id).sort();
}

async function readableCategories(f: TenantFixture): Promise<string[]> {
  const { rows } = await db.internal.query<{ id: string }>(
    "select id from categories where tenant_id = $1 order by id",
    [f.tenantId],
  );
  return rows.map((row) => row.id).sort();
}

const sorted = (ids: string[]) => [...ids].sort();

describe("política de entries para app_internal (C14, C25)", () => {
  it("há uma só política para o app_internal em entries, categories e payment_methods", async () => {
    const { rows } = await db.admin.query<{ tablename: string; cmd: string }>(
      `select tablename, cmd from pg_policies
        where schemaname = 'public' and tablename in ('entries', 'categories', 'payment_methods')
          and ('app_internal' = any(roles) or 'public' = any(roles))
        order by tablename`,
    );
    expect(rows).toEqual([
      { tablename: "categories", cmd: "SELECT" },
      { tablename: "entries", cmd: "SELECT" },
      { tablename: "payment_methods", cmd: "SELECT" },
    ]);
  });

  it("sem autorização, não lê lançamento, categoria nem forma de pagamento da empresa", async () => {
    await setGrant(a, "none");
    expect(await readable(a)).toEqual([]);
    expect(await readableCategories(a)).toEqual([]);
    const { rows } = await db.internal.query(
      "select id from payment_methods where tenant_id = $1",
      [a.tenantId],
    );
    expect(rows).toEqual([]);
    const total = await db.internal.query("select count(*)::int as n from entries");
    expect(total.rows[0].n).toBe(0);
  });

  it("com autorização vigente, lê os lançamentos da empresa sem categoria sensível", async () => {
    await setGrant(a, "active");
    // Fora: sensível (folha) e categoria de outra empresa (falha fechado).
    expect(await readable(a)).toEqual(
      sorted([a.entryId, extra.system, extra.noCategory, extra.underOkParent]),
    );
    expect(await readable(a)).not.toContain(extra.sensitive);
    expect(await readable(a)).not.toContain(extra.foreignCategory);
  });

  it("lixeira: o lançamento excluído não aparece, mesmo com autorização vigente (M4)", async () => {
    await setGrant(a, "active");
    expect(await readable(a)).not.toContain(extra.trashed);
    const { rows } = await db.admin.query("select deleted_at from entries where id = $1", [
      extra.trashed,
    ]);
    expect(rows[0].deleted_at).not.toBeNull();
  });

  it("subcategoria não sensível sob pai sensível: o lançamento não aparece (M3)", async () => {
    await setGrant(a, "active");
    const ids = await readable(a);
    expect(ids).not.toContain(extra.underSensitiveParent);
    // Controle: sob pai comum a subcategoria aparece.
    expect(ids).toContain(extra.underOkParent);
  });

  it("categoria sensível do sistema (tenant nulo): o lançamento não aparece (M6)", async () => {
    await setGrant(a, "active");
    expect(await readable(a)).not.toContain(extra.systemSensitive);
    const { rows } = await db.internal.query("select id from categories where name = $1", [
      "Folha do sistema",
    ]);
    expect(rows).toEqual([]);
  });

  it("a autorização de A não abre nada de B", async () => {
    await setGrant(a, "active");
    await setGrant(b, "none");
    expect(await readable(b)).toEqual([]);
    const total = await db.internal.query<{ tenant_id: string }>(
      "select distinct tenant_id from entries",
    );
    expect(total.rows.map((row) => row.tenant_id)).toEqual([a.tenantId]);
  });

  it("a autorização de B não abre A, e a de B abre B", async () => {
    await setGrant(a, "none");
    await setGrant(b, "active");
    expect(await readable(a)).toEqual([]);
    expect(await readable(b)).toContain(b.entryId);
    await setGrant(b, "none");
  });

  it("revogada: nenhuma linha", async () => {
    await setGrant(a, "revoked");
    expect(await readable(a)).toEqual([]);
    expect(await readableCategories(a)).toEqual([]);
  });

  it("vencida (expires_at no passado): nenhuma linha (Review Focus 3)", async () => {
    await setGrant(a, "expired");
    expect(await readable(a)).toEqual([]);
    expect(await readableCategories(a)).toEqual([]);
  });

  it("vence entre duas leituras: a segunda volta vazia, direto no banco", async () => {
    await setGrant(a, "active");
    expect(await readable(a)).toContain(a.entryId);
    await db.admin.query(
      "update support_access_grants set expires_at = now() - interval '1 second' where tenant_id = $1",
      [a.tenantId],
    );
    expect(await readable(a)).toEqual([]);
  });

  it("é revogada no meio: a leitura seguinte volta vazia", async () => {
    await setGrant(a, "active");
    expect(await readable(a)).toContain(a.entryId);
    await db.admin.query(
      "update support_access_grants set revoked_at = now() where tenant_id = $1",
      [a.tenantId],
    );
    expect(await readable(a)).toEqual([]);
  });

  it("categoria: do sistema e da empresa autorizada, nunca a sensível nem a de outra empresa", async () => {
    await setGrant(a, "active");
    const { rows } = await db.internal.query<{ id: string }>(
      "select id from categories where tenant_id is null or tenant_id = any($1)",
      [[a.tenantId, b.tenantId]],
    );
    const ids = rows.map((row) => row.id);
    expect(ids).toContain(a.categoryId);
    expect(ids).toContain(systemCategoryId);
    expect(ids).not.toContain(sensitiveCategoryId);
    expect(ids).not.toContain(b.categoryId);
  });

  it("falha fechado: a mesma categoria vira legível quando deixa de ser sensível", async () => {
    await setGrant(a, "active");
    expect(await readable(a)).not.toContain(extra.sensitive);
    await db.admin.query("update categories set is_sensitive = false where id = $1", [
      sensitiveCategoryId,
    ]);
    try {
      expect(await readable(a)).toContain(extra.sensitive);
    } finally {
      await db.admin.query("update categories set is_sensitive = true where id = $1", [
        sensitiveCategoryId,
      ]);
    }
    expect(await readable(a)).not.toContain(extra.sensitive);
  });

  it("categoria de uma empresa não autorizada nunca libera o lançamento, mesmo com B autorizada", async () => {
    await setGrant(a, "active");
    await setGrant(b, "active");
    try {
      expect(await readable(a)).not.toContain(extra.foreignCategory);
    } finally {
      await setGrant(b, "none");
    }
  });

  it("forma de pagamento: só o nome, só da empresa autorizada", async () => {
    await setGrant(a, "active");
    const { rows } = await db.internal.query<{ id: string; name: string }>(
      "select id, name from payment_methods",
    );
    expect(rows).toEqual([{ id: a.paymentMethodId, name: "Pix" }]);
    await expect(
      db.internal.query("select fee_percent_bp from payment_methods"),
    ).rejects.toMatchObject({ code: NO_PRIVILEGE });
  });
});

describe("colunas e escrita do app_internal em entries (C14)", () => {
  it.each([
    ["entries", "supplier_id"],
    ["entries", "created_by"],
    ["entries", "fee_cents"],
    ["entries", "net_cents"],
    ["entries", "inbound_message_id"],
    ["entries", "delete_reason"],
    ["entries", "flags"],
    ["entries", "*"],
    ["categories", "support_words"],
    ["categories", "kind"],
    ["categories", "*"],
    ["payment_methods", "fee_percent_bp"],
    ["payment_methods", "*"],
    ["inbound_messages", "text"],
    ["inbound_messages", "raw"],
    ["inbound_messages", "transcription"],
  ])("%s.%s: permission denied", async (table, column) => {
    await setGrant(a, "active");
    await expect(db.internal.query(`select ${column} from ${table}`)).rejects.toMatchObject({
      code: NO_PRIVILEGE,
    });
  });

  it("não insere, altera nem apaga lançamentos, categorias e formas de pagamento", async () => {
    await setGrant(a, "active");
    await rolledBack(db.internal, async (client) => {
      for (const statement of [
        "insert into entries default values",
        "update entries set description = 'x'",
        "update entries set deleted_at = now()",
        "delete from entries",
        "insert into categories default values",
        "update categories set is_sensitive = false",
        "delete from categories",
        "update payment_methods set name = 'x'",
        "delete from payment_methods",
      ]) {
        expect(await attempt(client, statement), statement).toEqual({ error: NO_PRIVILEGE });
      }
    });
  });
});

describe("support_access_grants: o dono autoriza e revoga, só na própria empresa (C15)", () => {
  it("app da empresa B não lê nem revoga a autorização de A", async () => {
    await setGrant(a, "active");
    await asTenant(db.app, b.tenantId, async (client) => {
      const seen = await client.query("select id from support_access_grants where tenant_id = $1", [
        a.tenantId,
      ]);
      expect(seen.rows).toEqual([]);
      expect(
        await attempt(
          client,
          "update support_access_grants set revoked_at = now() where tenant_id = $1",
          [a.tenantId],
        ),
      ).toEqual({ rows: 0 });
      expect(
        await attempt(
          client,
          "insert into support_access_grants (id, tenant_id, granted_by, expires_at) values ($1, $2, $3, now() + interval '24 hours')",
          [uuidv7(), a.tenantId, b.userId],
        ),
      ).toEqual({ error: NO_PRIVILEGE });
    });
    const { rows } = await db.admin.query(
      "select revoked_at from support_access_grants where tenant_id = $1",
      [a.tenantId],
    );
    expect(rows).toEqual([{ revoked_at: null }]);
  });

  it("app da empresa A autoriza, renova e revoga a própria, e a leitura do suporte segue", async () => {
    await setGrant(a, "none");
    const id = uuidv7();
    await asTenant(db.app, a.tenantId, async (client) => {
      expect(
        await attempt(
          client,
          "insert into support_access_grants (id, tenant_id, granted_by, expires_at) values ($1, $2, $3, now() + interval '24 hours')",
          [id, a.tenantId, a.userId],
        ),
      ).toEqual({ rows: 1 });
      const seen = await client.query("select id from support_access_grants where id = $1", [id]);
      expect(seen.rows).toHaveLength(1);
      expect(
        await attempt(
          client,
          "update support_access_grants set expires_at = now() + interval '24 hours' where id = $1",
          [id],
        ),
      ).toEqual({ rows: 1 });
      expect(
        await attempt(
          client,
          "update support_access_grants set revoked_at = now(), revoked_by = $2 where id = $1",
          [id, a.userId],
        ),
      ).toEqual({ rows: 1 });
    });
  });

  it("só o dono ativo da própria empresa autoriza: gerente, lançador, inativo e outra empresa são recusados (M2)", async () => {
    await setGrant(a, "none");
    const staffId = uuidv7();
    const deactivatedId = uuidv7();
    for (const [id, role, status] of [
      [staffId, "staff", "active"],
      [deactivatedId, "owner", "deactivated"],
    ] as const) {
      await db.admin.query("insert into users (id, name, phone_e164) values ($1, 'X', $2)", [
        id,
        `+5531${String(900000000 + Math.floor(Math.random() * 1e6))}`,
      ]);
      await db.admin.query(
        "insert into memberships (id, tenant_id, user_id, role, status) values ($1, $2, $3, $4, $5)",
        [uuidv7(), a.tenantId, id, role, status],
      );
    }
    const { rows } = await db.admin.query<{ user_id: string }>(
      "select user_id from memberships where tenant_id = $1 and role = 'manager'",
      [a.tenantId],
    );
    const managerId = rows[0]?.user_id;
    expect(managerId).toBeDefined();
    await asTenant(db.app, a.tenantId, async (client) => {
      for (const grantedBy of [managerId, staffId, deactivatedId, b.userId]) {
        expect(
          await attempt(
            client,
            "insert into support_access_grants (id, tenant_id, granted_by, expires_at) values ($1, $2, $3, now() + interval '24 hours')",
            [uuidv7(), a.tenantId, grantedBy],
          ),
          String(grantedBy),
        ).toEqual({ error: NO_PRIVILEGE });
      }
      expect(
        await attempt(
          client,
          "insert into support_access_grants (id, tenant_id, granted_by, expires_at) values ($1, $2, $3, now() + interval '24 hours')",
          [uuidv7(), a.tenantId, a.userId],
        ),
      ).toEqual({ rows: 1 });
    });
  });

  it("duração: renovar para 24 h passa; 48 h e 26 h falham; a vencida da fixture é inserível (M1)", async () => {
    const grantId = await setGrant(a, "active");
    await asTenant(db.app, a.tenantId, async (client) => {
      expect(
        await attempt(
          client,
          "update support_access_grants set expires_at = now() + interval '24 hours' where id = $1",
          [grantId],
        ),
      ).toEqual({ rows: 1 });
      for (const interval of ["48 hours", "26 hours"]) {
        expect(
          await attempt(
            client,
            `update support_access_grants set expires_at = now() + interval '${interval}' where id = $1`,
            [grantId],
          ),
          interval,
        ).toEqual({ error: CHECK_VIOLATION });
      }
      expect(
        await attempt(
          client,
          "insert into support_access_grants (id, tenant_id, granted_by, expires_at) values ($1, $2, $3, now() + interval '48 hours')",
          [uuidv7(), a.tenantId, a.userId],
        ),
      ).toEqual({ error: CHECK_VIOLATION });
    });
    await setGrant(a, "expired");
  });

  it("revogação é definitiva: não volta a nulo nem muda (M1)", async () => {
    const grantId = await setGrant(a, "revoked");
    await asTenant(db.app, a.tenantId, async (client) => {
      for (const statement of [
        "update support_access_grants set revoked_at = null where id = $1",
        "update support_access_grants set revoked_at = now() where id = $1",
        "update support_access_grants set revoked_by = null where id = $1",
      ]) {
        expect(await attempt(client, statement, [grantId]), statement).toEqual({
          error: CHECK_VIOLATION,
        });
      }
      // Reaplicar os mesmos valores (revogar de novo, sem mudar nada) não é erro.
      expect(
        await attempt(
          client,
          "update support_access_grants set revoked_at = revoked_at, revoked_by = revoked_by where id = $1",
          [grantId],
        ),
      ).toEqual({ rows: 1 });
    });
    // Nem o administrador desfaz pelo caminho normal do banco: o gatilho vale para todos.
    await expect(
      db.admin.query("update support_access_grants set revoked_at = null where id = $1", [grantId]),
    ).rejects.toMatchObject({ code: CHECK_VIOLATION });
  });

  it("app só altera revoked_at, revoked_by e expires_at, e nunca apaga", async () => {
    await setGrant(a, "active");
    await asTenant(db.app, a.tenantId, async (client) => {
      for (const statement of [
        "update support_access_grants set tenant_id = tenant_id",
        "update support_access_grants set granted_by = granted_by",
        "update support_access_grants set created_at = now()",
        "update support_access_grants set id = id",
        "delete from support_access_grants",
      ]) {
        expect(await attempt(client, statement), statement).toEqual({ error: NO_PRIVILEGE });
      }
    });
  });

  it("não aceita autorização que vence antes de começar", async () => {
    await expect(
      db.admin.query(
        `insert into support_access_grants (id, tenant_id, granted_by, created_at, expires_at)
         values ($1, $2, $3, now(), now() - interval '1 hour')`,
        [uuidv7(), b.tenantId, b.userId],
      ),
    ).rejects.toMatchObject({ code: CHECK_VIOLATION });
  });

  it("app_internal lê (é a tabela que a política de entries consulta) e não escreve", async () => {
    await setGrant(a, "active");
    const { rows } = await db.internal.query(
      "select id from support_access_grants where tenant_id = $1",
      [a.tenantId],
    );
    expect(rows).toHaveLength(1);
    await rolledBack(db.internal, async (client) => {
      for (const statement of [
        "insert into support_access_grants default values",
        "update support_access_grants set revoked_at = now()",
        "update support_access_grants set expires_at = now() + interval '30 days'",
        "delete from support_access_grants",
      ]) {
        expect(await attempt(client, statement), statement).toEqual({ error: NO_PRIVILEGE });
      }
    });
  });

  it("app_ingest e app_auth não têm acesso", async () => {
    for (const pool of [db.ingest, db.auth]) {
      await expect(pool.query("select id from support_access_grants")).rejects.toMatchObject({
        code: NO_PRIVILEGE,
      });
    }
  });
});

describe("support_access_views: a equipe registra, o dono lê, ninguém altera (C14)", () => {
  const VIEW = `insert into support_access_views (id, tenant_id, grant_id, staff_user_id, staff_name, reason, month)
                values ($1, $2, $3, $4, 'Maria', 'chamado 1', '2026-10-01')`;

  it("app_internal grava com autorização vigente da mesma empresa", async () => {
    const grantId = await setGrant(a, "active");
    await rolledBack(db.internal, async (client) => {
      expect(await attempt(client, VIEW, [uuidv7(), a.tenantId, grantId, b.userId])).toEqual({
        rows: 1,
      });
    });
  });

  it("recusa gravar com autorização vencida, revogada ou de outra empresa", async () => {
    for (const kind of ["expired", "revoked"] as const) {
      const grantId = await setGrant(a, kind);
      await rolledBack(db.internal, async (client) => {
        expect(
          await attempt(client, VIEW, [uuidv7(), a.tenantId, grantId, b.userId]),
          kind,
        ).toEqual({
          error: NO_PRIVILEGE,
        });
      });
    }
    const grantOfB = await setGrant(b, "active");
    await setGrant(a, "active");
    await rolledBack(db.internal, async (client) => {
      expect(await attempt(client, VIEW, [uuidv7(), a.tenantId, grantOfB, b.userId])).toEqual({
        error: NO_PRIVILEGE,
      });
    });
    await setGrant(b, "none");
  });

  it("app_internal não altera, apaga nem lê as views", async () => {
    const grantId = await setGrant(a, "active");
    await db.admin.query(VIEW, [uuidv7(), a.tenantId, grantId, a.userId]);
    await rolledBack(db.internal, async (client) => {
      for (const statement of [
        "update support_access_views set reason = 'outro'",
        "update support_access_views set staff_name = 'outro'",
        "delete from support_access_views",
        "select id from support_access_views",
      ]) {
        expect(await attempt(client, statement), statement).toEqual({ error: NO_PRIVILEGE });
      }
    });
  });

  it("o dono lê as views da própria empresa e não as de outra; ninguém do app grava, altera ou apaga", async () => {
    const grantA = await setGrant(a, "active");
    const grantB = await setGrant(b, "active");
    await db.admin.query(VIEW, [uuidv7(), a.tenantId, grantA, a.userId]);
    await db.admin.query(VIEW, [uuidv7(), b.tenantId, grantB, b.userId]);
    await asTenant(db.app, a.tenantId, async (client) => {
      const { rows } = await client.query<{
        tenant_id: string;
        staff_name: string;
        reason: string;
      }>("select tenant_id, staff_name, reason from support_access_views");
      expect(rows).toEqual([{ tenant_id: a.tenantId, staff_name: "Maria", reason: "chamado 1" }]);
      for (const statement of [
        "update support_access_views set reason = 'x'",
        "delete from support_access_views",
      ]) {
        expect(await attempt(client, statement), statement).toEqual({ error: NO_PRIVILEGE });
      }
      expect(await attempt(client, VIEW, [uuidv7(), a.tenantId, grantA, a.userId])).toEqual({
        error: NO_PRIVILEGE,
      });
    });
    await setGrant(b, "none");
  });

  it("motivo vazio e mês fora do dia 1 são recusados", async () => {
    const grantId = await setGrant(a, "active");
    const cases: [string, string][] = [
      ["", "2026-10-01"],
      ["   ", "2026-10-01"],
      ["x".repeat(201), "2026-10-01"],
      ["ok", "2026-10-02"],
    ];
    for (const [reason, month] of cases) {
      await expect(
        db.admin.query(
          `insert into support_access_views (id, tenant_id, grant_id, staff_user_id, staff_name, reason, month)
           values ($1, $2, $3, $4, 'Maria', $5, $6)`,
          [uuidv7(), a.tenantId, grantId, a.userId, reason, month],
        ),
        `${reason.length} ${month}`,
      ).rejects.toMatchObject({ code: CHECK_VIOLATION });
    }
  });
});

describe("tenant_limit_overrides (C3, C4)", () => {
  const UPSERT = `insert into tenant_limit_overrides (id, tenant_id, ai_cost_limit_usd_micros, updated_by)
    values ($1, $2, $3, $4)
    on conflict (tenant_id) do update set ai_cost_limit_usd_micros = excluded.ai_cost_limit_usd_micros, updated_at = now()`;

  it("app lê só a própria empresa e não escreve", async () => {
    await asTenant(db.app, a.tenantId, async (client) => {
      const { rows } = await client.query<{ tenant_id: string }>(
        "select tenant_id from tenant_limit_overrides",
      );
      expect(rows).toEqual([{ tenant_id: a.tenantId }]);
      for (const statement of [
        "update tenant_limit_overrides set whatsapp_queries_per_month = 1",
        "delete from tenant_limit_overrides",
      ]) {
        expect(await attempt(client, statement), statement).toEqual({ error: NO_PRIVILEGE });
      }
      expect(await attempt(client, UPSERT, [uuidv7(), a.tenantId, 1, a.userId])).toEqual({
        error: NO_PRIVILEGE,
      });
    });
  });

  it("app_internal lê, insere e altera de qualquer empresa (upsert por tenant_id), e não apaga", async () => {
    await rolledBack(db.internal, async (client) => {
      expect(
        await attempt(client, UPSERT, [uuidv7(), a.tenantId, 3_000_000_000, a.userId]),
      ).toEqual({
        rows: 1,
      });
      const { rows } = await client.query<{ v: string }>(
        "select ai_cost_limit_usd_micros::text as v from tenant_limit_overrides where tenant_id = $1",
        [a.tenantId],
      );
      // Passa de 2^31: a coluna é bigint, em micro-dólar inteiro.
      expect(rows).toEqual([{ v: "3000000000" }]);
      expect(
        await attempt(client, "delete from tenant_limit_overrides where tenant_id = $1", [
          a.tenantId,
        ]),
      ).toEqual({ error: NO_PRIVILEGE });
      // A empresa de uma linha não muda depois de criada.
      for (const column of ["id", "tenant_id"]) {
        expect(
          await attempt(client, `update tenant_limit_overrides set ${column} = ${column}`),
          column,
        ).toEqual({ error: NO_PRIVILEGE });
      }
    });
  });

  it("recusa valor negativo e aceita nulo (usa o padrão)", async () => {
    for (const column of [
      "ai_cost_limit_usd_micros",
      "cost_per_message_ref_usd_micros",
      "whatsapp_queries_per_month",
    ]) {
      await expect(
        db.admin.query(`update tenant_limit_overrides set ${column} = -1 where tenant_id = $1`, [
          a.tenantId,
        ]),
        column,
      ).rejects.toMatchObject({ code: CHECK_VIOLATION });
    }
    const { rows } = await db.admin.query(
      `select ai_cost_limit_usd_micros, cost_per_message_ref_usd_micros, whatsapp_queries_per_month
         from tenant_limit_overrides where tenant_id = $1`,
      [a.tenantId],
    );
    expect(rows).toEqual([
      {
        ai_cost_limit_usd_micros: null,
        cost_per_message_ref_usd_micros: null,
        whatsapp_queries_per_month: null,
      },
    ]);
  });

  it("app_ingest e app_auth não têm acesso", async () => {
    for (const pool of [db.ingest, db.auth]) {
      await expect(pool.query("select id from tenant_limit_overrides")).rejects.toMatchObject({
        code: NO_PRIVILEGE,
      });
    }
  });
});

describe("owner_email_changes: só o app_internal (C12)", () => {
  const INSERT = `insert into owner_email_changes (id, tenant_id, user_id, new_email, code_hash, identity_method,
      identity_note, expires_at, requested_by)
    values ($1, $2, $3, $4, 'hash', $5, 'Videochamada com documento', now() + interval '15 minutes', $6)`;

  it("app_internal cria, lê e só atualiza tentativas, confirmação e validade", async () => {
    await rolledBack(db.internal, async (client) => {
      const id = uuidv7();
      expect(
        await attempt(client, INSERT, [
          id,
          a.tenantId,
          a.userId,
          "novo@exemplo.com",
          "other",
          b.userId,
        ]),
      ).toEqual({ rows: 1 });
      const { rows } = await client.query(
        "select attempts, confirmed_at, code_hash from owner_email_changes where id = $1",
        [id],
      );
      expect(rows).toEqual([{ attempts: 0, confirmed_at: null, code_hash: "hash" }]);
      for (const statement of [
        "update owner_email_changes set attempts = attempts + 1",
        "update owner_email_changes set confirmed_at = now()",
        "update owner_email_changes set expires_at = now()",
      ]) {
        expect(await attempt(client, statement), statement).toMatchObject({
          rows: expect.any(Number),
        });
      }
      for (const statement of [
        "update owner_email_changes set code_hash = 'outro'",
        "update owner_email_changes set new_email = 'outro@exemplo.com'",
        "update owner_email_changes set user_id = requested_by",
        "delete from owner_email_changes",
      ]) {
        expect(await attempt(client, statement), statement).toEqual({ error: NO_PRIVILEGE });
      }
    });
  });

  it("no máximo 3 tentativas e validade de 15 minutos; invalidar na hora continua possível (M5)", async () => {
    await rolledBack(db.internal, async (client) => {
      const id = uuidv7();
      await client.query(INSERT, [id, a.tenantId, a.userId, "teto@exemplo.com", "other", b.userId]);
      expect(
        await attempt(client, "update owner_email_changes set attempts = 3 where id = $1", [id]),
      ).toEqual({ rows: 1 });
      expect(
        await attempt(client, "update owner_email_changes set attempts = 4 where id = $1", [id]),
      ).toEqual({ error: CHECK_VIOLATION });
      expect(
        await attempt(
          client,
          "update owner_email_changes set expires_at = now() + interval '60 minutes' where id = $1",
          [id],
        ),
      ).toEqual({ error: CHECK_VIOLATION });
      expect(
        await attempt(client, "update owner_email_changes set expires_at = now() where id = $1", [
          id,
        ]),
      ).toEqual({ rows: 1 });
    });
    await expect(
      db.admin.query(
        `insert into owner_email_changes (id, tenant_id, user_id, new_email, code_hash, identity_method,
           identity_note, expires_at, requested_by)
         values ($1, $2, $3, 'longo@exemplo.com', 'h', 'other', 'x', now() + interval '30 minutes', $3)`,
        [uuidv7(), a.tenantId, a.userId],
      ),
    ).rejects.toMatchObject({ code: CHECK_VIOLATION });
  });

  it("app, app_ingest e app_auth não leem nem gravam", async () => {
    for (const pool of [db.app, db.ingest, db.auth]) {
      await rolledBack(pool, async (client) => {
        await client.query("select set_config('app.tenant_id', $1, true)", [a.tenantId]);
        expect(await attempt(client, "select id from owner_email_changes")).toEqual({
          error: NO_PRIVILEGE,
        });
        expect(
          await attempt(client, INSERT, [
            uuidv7(),
            a.tenantId,
            a.userId,
            "x@exemplo.com",
            "other",
            a.userId,
          ]),
        ).toEqual({ error: NO_PRIVILEGE });
      });
    }
  });

  it("método de identidade fora da lista fechada e e-mail fora do padrão são recusados", async () => {
    for (const [method, email] of [
      ["telefonema", "novo@exemplo.com"],
      ["other", "Novo@Exemplo.com"],
    ]) {
      await expect(
        db.admin.query(INSERT, [uuidv7(), a.tenantId, a.userId, email, method, a.userId]),
        `${method} ${email}`,
      ).rejects.toMatchObject({ code: CHECK_VIOLATION });
    }
    for (const method of ["video_call_document", "company_data_and_phone", "other"]) {
      await rolledBack(db.admin, async (client) => {
        await client.query(INSERT, [
          uuidv7(),
          a.tenantId,
          a.userId,
          "ok@exemplo.com",
          method,
          a.userId,
        ]);
      });
    }
  });
});

describe("tenants: a equipe só estende o teste (C24)", () => {
  it("app_internal altera trial_ends_at e nenhuma outra coluna", async () => {
    await rolledBack(db.internal, async (client) => {
      expect(
        await attempt(
          client,
          "update tenants set trial_ends_at = now() + interval '30 days' where id = $1",
          [a.tenantId],
        ),
      ).toEqual({ rows: 1 });
      for (const statement of [
        "update tenants set name = 'x'",
        "update tenants set status = 'suspended'",
        "update tenants set plan = 'pro'",
        "update tenants set trial_started_at = now()",
        "insert into tenants default values",
        "delete from tenants",
      ]) {
        expect(await attempt(client, statement), statement).toEqual({ error: NO_PRIVILEGE });
      }
    });
  });

  it("outros papéis continuam sem poder alterar tenants", async () => {
    for (const pool of [db.ingest, db.auth]) {
      await rolledBack(pool, async (client) => {
        expect(await attempt(client, "update tenants set trial_ends_at = now()")).toEqual({
          error: NO_PRIVILEGE,
        });
      });
    }
  });
});

describe("troca de e-mail do dono: o app_auth já alcança users e sessions (B5)", () => {
  it("app_auth altera users.email e apaga as sessões do usuário", async () => {
    await rolledBack(db.auth, async (client) => {
      const changed = await client.query("update users set email = $2 where id = $1", [
        a.userId,
        "trocado@exemplo.com",
      ]);
      expect(changed.rowCount).toBe(1);
      const deleted = await client.query("delete from sessions where user_id = $1", [a.userId]);
      expect(deleted.rowCount).toBeGreaterThanOrEqual(1);
    });
  });
});
