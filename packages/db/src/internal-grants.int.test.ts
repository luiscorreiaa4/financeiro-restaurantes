import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { internalAlerts } from "../schema";
import { asTenant, attempt, startTestDatabase, type TestDatabase } from "../test/database";
import { createTenant, TABLES, type TenantFixture } from "../test/fixtures";
import { createDatabase, withTenant } from "./client";
import { uuidv7 } from "./uuid";

/**
 * Painel interno (RF38, desenho F10 C2, C9, C25): o banco recusa o conteúdo dos clientes ao papel
 * `app_internal`, mesmo que o código erre.
 */
const NO_PRIVILEGE = "42501";

/**
 * Tabelas em que `app_internal` só vê linha com autorização vigente do dono (C14): o teste dessa
 * política está em `support-access.int.test.ts`; aqui só conta o GRANT por coluna.
 */
const CONDITIONAL = ["categories", "entries", "payment_methods"];

/** Onde `app_internal` insere (o resto das tabelas recusa INSERT). */
const INSERTABLE = [
  "internal_audit",
  "owner_email_changes",
  "referral_codes",
  "support_access_views",
  "tenant_limit_overrides",
];

/** Colunas que `app_internal` altera, por tabela (as demais recusam UPDATE). */
const UPDATABLE: Record<string, string[]> = {
  owner_email_changes: ["attempts", "confirmed_at", "expires_at"],
  tenant_limit_overrides: [
    "ai_cost_limit_usd_micros",
    "cost_per_message_ref_usd_micros",
    "updated_at",
    "updated_by",
    "whatsapp_queries_per_month",
  ],
  referral_codes: ["active", "partner_name"],
  tenants: ["trial_ends_at"],
};

/** Tudo o que `app_internal` lê. Coluna fora desta lista é recusada pelo banco. */
const READABLE: Record<string, string[]> = {
  ai_usage: [
    "audio_seconds",
    "cache_read_tokens",
    "cache_write_tokens",
    "cost_usd_micros",
    "created_at",
    "id",
    "inbound_message_id",
    "input_tokens",
    "model",
    "output_tokens",
    "provider",
    "tenant_id",
  ],
  categories: ["id", "is_sensitive", "name", "parent_id", "tenant_id"],
  entries: [
    "amount_cents",
    "category_id",
    "deleted_at",
    "description",
    "id",
    "occurred_on",
    "payment_method_id",
    "tenant_id",
    "type",
    "unit_id",
  ],
  inbound_messages: ["error", "id", "received_at", "status", "tenant_id", "type", "updated_at"],
  internal_alerts: [
    "created_at",
    "id",
    "kind",
    "month",
    "tenant_id",
    "threshold_usd_micros",
    "value_usd_micros",
  ],
  internal_audit: [
    "action",
    "actor_user_id",
    "created_at",
    "id",
    "metadata",
    "target",
    "tenant_id",
  ],
  memberships: ["role", "status", "tenant_id", "user_id"],
  owner_email_changes: [
    "attempts",
    "code_hash",
    "confirmed_at",
    "created_at",
    "expires_at",
    "id",
    "identity_method",
    "identity_note",
    "new_email",
    "requested_by",
    "tenant_id",
    "user_id",
  ],
  payment_methods: ["id", "name", "tenant_id"],
  referral_codes: [
    "active",
    "code",
    "created_at",
    "created_by",
    "id",
    "partner_kind",
    "partner_name",
  ],
  support_access_grants: [
    "created_at",
    "expires_at",
    "granted_by",
    "id",
    "revoked_at",
    "revoked_by",
    "tenant_id",
  ],
  tenant_limit_overrides: [
    "ai_cost_limit_usd_micros",
    "cost_per_message_ref_usd_micros",
    "id",
    "tenant_id",
    "updated_at",
    "updated_by",
    "whatsapp_queries_per_month",
  ],
  tenants: [
    "cnpj",
    "created_at",
    "id",
    "name",
    "plan",
    "referral_code_id",
    "status",
    "trial_ends_at",
    "trial_started_at",
  ],
  units: ["id", "name", "status", "tenant_id"],
  users: ["email", "id", "name", "phone_e164"],
  whatsapp_queries: ["created_at", "tenant_id"],
  whatsapp_status_events: [
    "error_code",
    "error_title",
    "occurred_at",
    "received_at",
    "status",
    "tenant_id",
  ],
};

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

/** Transação sem `app.tenant_id`, sempre desfeita. */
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

async function publicColumns(): Promise<{ table: string; column: string }[]> {
  const { rows } = await db.admin.query<{ table: string; column: string }>(
    `select table_name as "table", column_name as "column" from information_schema.columns
     where table_schema = 'public' order by table_name, column_name`,
  );
  return rows;
}

describe("papéis da aplicação", () => {
  it("nenhum herda de outro nem é concedido a alguém", async () => {
    const { rows } = await db.admin.query(
      `select r.rolname as role, m.rolname as member
         from pg_auth_members am
         join pg_roles r on r.oid = am.roleid
         join pg_roles m on m.oid = am.member
        where r.rolname = any($1) or m.rolname = any($1)`,
      [["app", "app_auth", "app_ingest", "app_internal"]],
    );
    expect(rows).toEqual([]);
  });
});

describe("privilégios efetivos do app_internal", () => {
  it("lê exatamente as colunas de metadado, coluna por coluna", async () => {
    const { rows } = await db.admin.query<{ table: string; column: string }>(
      `select table_name as "table", column_name as "column" from information_schema.columns
       where table_schema = 'public'
         and has_column_privilege('app_internal', format('public.%I', table_name), column_name, 'SELECT')
       order by table_name, column_name`,
    );
    const readable: Record<string, string[]> = {};
    for (const { table, column } of rows) {
      readable[table] = [...(readable[table] ?? []), column];
    }
    expect(readable).toEqual(READABLE);
  });

  it("escreve só onde o painel precisa, e só pelos privilégios previstos", async () => {
    const { rows } = await db.admin.query<{ table: string; privilege: string }>(
      `select c.relname as "table", p.privilege
         from pg_class c
         join pg_namespace n on n.oid = c.relnamespace
         cross join unnest(array['INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) as p(privilege)
        where n.nspname = 'public' and c.relkind = 'r'
          and (has_table_privilege('app_internal', c.oid, p.privilege)
               or (p.privilege in ('INSERT','UPDATE','REFERENCES')
                   and has_any_column_privilege('app_internal', c.oid, p.privilege)))
        order by c.relname, p.privilege`,
    );
    expect(rows).toEqual([
      { table: "internal_audit", privilege: "INSERT" },
      { table: "owner_email_changes", privilege: "INSERT" },
      { table: "owner_email_changes", privilege: "UPDATE" },
      { table: "referral_codes", privilege: "INSERT" },
      { table: "referral_codes", privilege: "UPDATE" },
      { table: "support_access_views", privilege: "INSERT" },
      { table: "tenant_limit_overrides", privilege: "INSERT" },
      { table: "tenant_limit_overrides", privilege: "UPDATE" },
      { table: "tenants", privilege: "UPDATE" },
    ]);
  });

  it("toda coluna fora da lista é recusada ao ser lida", async () => {
    const hidden = (await publicColumns()).filter(
      ({ table, column }) => !READABLE[table]?.includes(column),
    );
    expect(hidden.length).toBeGreaterThan(0);
    await rolledBack(db.internal, async (client) => {
      for (const { table, column } of hidden) {
        expect(
          await attempt(client, `select "${column}" from "${table}" limit 1`),
          `${table}.${column}`,
        ).toEqual({ error: NO_PRIVILEGE });
      }
    });
  });

  it("não apaga em nenhuma tabela e só insere e altera onde o painel precisa", async () => {
    await rolledBack(db.internal, async (client) => {
      for (const table of TABLES) {
        const statements = [`delete from ${table}`, `truncate ${table}`];
        if (!INSERTABLE.includes(table)) statements.push(`insert into ${table} default values`);
        for (const statement of statements) {
          expect(await attempt(client, statement), statement).toEqual({ error: NO_PRIVILEGE });
        }
      }
      for (const { table, column } of await publicColumns()) {
        if (UPDATABLE[table]?.includes(column)) continue;
        expect(
          await attempt(client, `update "${table}" set "${column}" = default`),
          `update ${table}.${column}`,
        ).toEqual({ error: NO_PRIVILEGE });
      }
    });
  });

  it("não cria objetos no schema public", async () => {
    await rolledBack(db.internal, async (client) => {
      expect(await attempt(client, "create table intrusa (id int)")).toEqual({
        error: NO_PRIVILEGE,
      });
    });
  });
});

describe("leitura de metadado pelo app_internal (sem tenant)", () => {
  it.each(Object.keys(READABLE).filter((table) => !CONDITIONAL.includes(table)))(
    "%s: vê as linhas das duas empresas",
    async (table) => {
      if (table === "users") {
        const { rows } = await db.internal.query<{ id: string }>(
          "select id from users where id = any($1)",
          [[a.userId, b.userId]],
        );
        expect(rows.map((row) => row.id).sort()).toEqual([a.userId, b.userId].sort());
        return;
      }
      if (table === "referral_codes") {
        // Catálogo global, sem tenant_id: lê a linha criada pelo admin.
        const id = uuidv7();
        await db.admin.query(
          "insert into referral_codes (id, code, partner_name, partner_kind) values ($1, $2, 'x', 'other')",
          [id, `LEITURA-${id.slice(-8).toUpperCase()}`],
        );
        const { rows } = await db.internal.query("select id from referral_codes where id = $1", [
          id,
        ]);
        expect(rows).toEqual([{ id }]);
        return;
      }
      const column = table === "tenants" ? "id" : "tenant_id";
      const { rows } = await db.internal.query<{ tenant: string }>(
        `select distinct ${column} as tenant from ${table} where ${column} = any($1)`,
        [[a.tenantId, b.tenantId]],
      );
      expect(rows.map((row) => row.tenant).sort()).toEqual([a.tenantId, b.tenantId].sort());
    },
  );

  it.each(["text", "transcription", "media_key", "raw", "wa_id", "wa_user_id", "*"])(
    "não lê o conteúdo nem o remetente das mensagens: %s (RF38.R2)",
    async (column) => {
      await expect(
        db.internal.query(`select ${column} from inbound_messages`),
      ).rejects.toMatchObject({ code: NO_PRIVILEGE });
    },
  );

  it("não lê lançamentos, categorias nem as tabelas de autenticação", async () => {
    for (const statement of [
      "select supplier_id from entries",
      "select created_by from entries",
      "select kind from categories",
      "select fee_percent_bp from payment_methods",
      "select text from outbound_messages",
      "select draft from pending_questions",
      "select password from accounts",
      "select token from sessions",
      "select value from verifications",
      "select secret from two_factors",
      "select backup_codes from two_factors",
    ]) {
      await expect(db.internal.query(statement), statement).rejects.toMatchObject({
        code: NO_PRIVILEGE,
      });
    }
  });

  it("as políticas do app_internal são as previstas, e entries, categories e payment_methods têm uma só", async () => {
    const { rows } = await db.admin.query<{ tablename: string; cmd: string }>(
      `select tablename, cmd from pg_policies
       where schemaname = 'public' and ('app_internal' = any(roles) or 'public' = any(roles))
       order by tablename, cmd`,
    );
    const expected = [
      ...Object.keys(READABLE).map((tablename) => ({ tablename, cmd: "SELECT" })),
      ...INSERTABLE.map((tablename) => ({ tablename, cmd: "INSERT" })),
      ...Object.keys(UPDATABLE).map((tablename) => ({ tablename, cmd: "UPDATE" })),
    ].sort((x, y) => x.tablename.localeCompare(y.tablename) || x.cmd.localeCompare(y.cmd));
    expect(rows).toEqual(expected);
  });
});

describe("internal_last_entry_at()", () => {
  const QUERY = "select tenant_id, last_entry_at from internal_last_entry_at()";

  async function insertEntry(f: TenantFixture, createdAt: string, deletedAt: string | null) {
    await db.admin.query(
      `insert into entries (id, tenant_id, unit_id, type, occurred_on, paid_on, description,
         amount_cents, net_cents, created_by, created_at, deleted_at)
       values ($1, $2, $3, 'expense', '2026-10-27', '2026-10-27', 'Teste', 100, 100, $4, $5, $6)`,
      [uuidv7(), f.tenantId, f.unitId, f.userId, createdAt, deletedAt],
    );
  }

  it("devolve o último lançamento de cada empresa e ignora a lixeira", async () => {
    await insertEntry(a, "2030-01-10T12:00:00Z", null);
    await insertEntry(a, "2030-03-01T12:00:00Z", "2030-03-02T12:00:00Z");
    await insertEntry(b, "2030-02-20T12:00:00Z", null);
    const { rows } = await db.internal.query<{ tenant_id: string; last_entry_at: Date }>(QUERY);
    const last = new Map(rows.map((row) => [row.tenant_id, row.last_entry_at.toISOString()]));
    expect(last.get(a.tenantId)).toBe("2030-01-10T12:00:00.000Z");
    expect(last.get(b.tenantId)).toBe("2030-02-20T12:00:00.000Z");
  });

  it("nenhum outro papel da aplicação executa a função", async () => {
    for (const pool of [db.app, db.ingest, db.auth]) {
      await expect(pool.query(QUERY)).rejects.toMatchObject({ code: NO_PRIVILEGE });
    }
  });

  it("é SECURITY DEFINER com search_path fixo", async () => {
    const { rows } = await db.admin.query<{ prosecdef: boolean; proconfig: string[] }>(
      "select prosecdef, proconfig from pg_proc where proname = 'internal_last_entry_at'",
    );
    expect(rows).toEqual([
      { prosecdef: true, proconfig: ["search_path=public, pg_temp", "row_security=off"] },
    ]);
  });

  it("com dona sem BYPASSRLS, dá erro em vez de lista vazia", async () => {
    await rolledBack(db.admin, async (client) => {
      await client.query("create role dona_sem_bypass nologin");
      await client.query("grant select on entries to dona_sem_bypass");
      await client.query("alter function internal_last_entry_at() owner to dona_sem_bypass");
      await client.query("set local role app_internal");
      expect(await attempt(client, QUERY)).toEqual({ error: NO_PRIVILEGE });
    });
  });
});

describe("internal_audit (RF38.Obs2)", () => {
  const INSERT =
    "insert into internal_audit (id, actor_user_id, action, tenant_id) values ($1, $2, 'account_opened', $3)";

  it("app_internal grava com e sem empresa, e lê", async () => {
    await rolledBack(db.internal, async (client) => {
      for (const tenantId of [a.tenantId, null]) {
        const id = uuidv7();
        await client.query(INSERT, [id, a.userId, tenantId]);
        const { rows } = await client.query(
          "select tenant_id, metadata from internal_audit where id = $1",
          [id],
        );
        expect(rows).toEqual([{ tenant_id: tenantId, metadata: {} }]);
      }
    });
  });

  it("é só acréscimo: app_internal não altera nem apaga", async () => {
    await rolledBack(db.internal, async (client) => {
      for (const statement of [
        "update internal_audit set action = 'x'",
        "delete from internal_audit",
      ]) {
        expect(await attempt(client, statement), statement).toEqual({ error: NO_PRIVILEGE });
      }
    });
  });

  it("app, app_ingest e app_auth não leem nem gravam", async () => {
    for (const pool of [db.app, db.ingest, db.auth]) {
      await rolledBack(pool, async (client) => {
        await client.query("select set_config('app.tenant_id', $1, true)", [a.tenantId]);
        expect(await attempt(client, "select id from internal_audit")).toEqual({
          error: NO_PRIVILEGE,
        });
        expect(await attempt(client, INSERT, [uuidv7(), a.userId, a.tenantId])).toEqual({
          error: NO_PRIVILEGE,
        });
      });
    }
  });
});

describe("internal_alerts (RF21.R4)", () => {
  const alert = (tenantId: string, month = "2026-12-01") => ({
    tenantId,
    kind: "monthly_cost",
    month,
    valueUsdMicros: 6_000_000,
    thresholdUsdMicros: 5_000_000,
  });
  const INSERT = `insert into internal_alerts (id, tenant_id, kind, month, value_usd_micros, threshold_usd_micros)
    values ($1, $2, $3, $4, 1, 0)`;

  it("app grava o alerta da própria empresa uma vez só, sem precisar de SELECT", async () => {
    const database = createDatabase(db.app);
    const insertOnce = () =>
      withTenant(database, a.tenantId, async (tx) => {
        const result = await tx
          .insert(internalAlerts)
          .values(alert(a.tenantId))
          .onConflictDoNothing();
        return result.rowCount;
      });

    expect(await insertOnce()).toBe(1);
    expect(await insertOnce()).toBe(0);

    const { rows } = await db.admin.query(
      "select 1 from internal_alerts where tenant_id = $1 and month = '2026-12-01'",
      [a.tenantId],
    );
    expect(rows).toHaveLength(1);
  });

  it("com alvo de conflito ou RETURNING o banco recusa: exigiriam SELECT", async () => {
    await asTenant(db.app, a.tenantId, async (client) => {
      for (const suffix of [
        " on conflict (tenant_id, kind, month) do nothing",
        " on conflict do nothing returning id",
        " returning id",
      ]) {
        expect(
          await attempt(client, INSERT + suffix, [
            uuidv7(),
            a.tenantId,
            "monthly_cost",
            "2026-08-01",
          ]),
          suffix,
        ).toEqual({ error: NO_PRIVILEGE });
      }
    });
  });

  it("app não grava alerta de outra empresa nem sem empresa definida", async () => {
    await asTenant(db.app, a.tenantId, async (client) => {
      for (const conflict of ["", " on conflict do nothing"]) {
        expect(
          await attempt(client, INSERT + conflict, [
            uuidv7(),
            b.tenantId,
            "monthly_cost",
            "2026-11-01",
          ]),
        ).toEqual({ error: NO_PRIVILEGE });
      }
    });
    await expect(
      db.app.query(INSERT, [uuidv7(), a.tenantId, "monthly_cost", "2026-11-01"]),
    ).rejects.toMatchObject({ code: NO_PRIVILEGE });
  });

  it("app não lê, altera nem apaga alertas", async () => {
    await asTenant(db.app, a.tenantId, async (client) => {
      for (const statement of [
        "select id from internal_alerts",
        "update internal_alerts set kind = kind",
        "delete from internal_alerts",
      ]) {
        expect(await attempt(client, statement), statement).toEqual({ error: NO_PRIVILEGE });
      }
    });
  });

  it("app_ingest e app_auth não têm acesso", async () => {
    for (const pool of [db.ingest, db.auth]) {
      await rolledBack(pool, async (client) => {
        expect(await attempt(client, "select id from internal_alerts")).toEqual({
          error: NO_PRIVILEGE,
        });
        expect(
          await attempt(client, INSERT, [uuidv7(), a.tenantId, "monthly_cost", "2026-10-01"]),
        ).toEqual({ error: NO_PRIVILEGE });
      });
    }
  });

  it("recusa tipo desconhecido e mês que não começa no dia 1", async () => {
    for (const [kind, month] of [
      ["outro", "2026-09-01"],
      ["monthly_cost", "2026-09-02"],
    ]) {
      await expect(
        db.admin.query(INSERT, [uuidv7(), a.tenantId, kind, month]),
        `${kind} ${month}`,
      ).rejects.toMatchObject({ code: "23514" });
    }
  });
});

describe("colunas do segundo fator", () => {
  it("nascem desligadas: usuário sem 2FA e sessão sem marca", async () => {
    const { rows } = await db.auth.query(
      `select u.two_factor_enabled, s.second_factor_at
         from users u join sessions s on s.user_id = u.id where u.id = $1`,
      [a.userId],
    );
    expect(rows).toEqual([{ two_factor_enabled: false, second_factor_at: null }]);
  });

  it("app_auth lê, grava, altera e apaga two_factors", async () => {
    await rolledBack(db.auth, async (client) => {
      const id = uuidv7();
      await client.query(
        "insert into two_factors (id, user_id, secret, backup_codes) values ($1, $2, 's', 'c')",
        [id, b.userId],
      );
      const { rows } = await client.query(
        "select verified, failed_verification_count, locked_until from two_factors where id = $1",
        [id],
      );
      expect(rows).toEqual([{ verified: true, failed_verification_count: 0, locked_until: null }]);
      const updated = await client.query("update two_factors set verified = false where id = $1", [
        id,
      ]);
      expect(updated.rowCount).toBe(1);
      const deleted = await client.query("delete from two_factors where id = $1", [id]);
      expect(deleted.rowCount).toBe(1);
    });
  });
});
