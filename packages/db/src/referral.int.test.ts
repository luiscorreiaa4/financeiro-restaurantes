import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { attempt, startTestDatabase, type TestDatabase } from "../test/database";
import { uuidv7 } from "./uuid";

/**
 * Códigos de indicação (RF01.R14, desenho F10 C16): `referral_codes` é um catálogo global da
 * equipe. O cadastro (`app_auth`) só lê `id`, `code` e `active`; a equipe (`app_internal`) lê tudo,
 * cria e altera só nome do parceiro e situação; o papel da empresa (`app`) não vê a tabela.
 */
const NO_PRIVILEGE = "42501";
const UNIQUE_VIOLATION = "23505";
const CHECK_VIOLATION = "23514";

let db: TestDatabase;
let staffId: string;
let counter = 0;

beforeAll(async () => {
  db = await startTestDatabase();
  staffId = uuidv7();
  await db.admin.query("insert into users (id, name, email) values ($1, 'Equipe', $2)", [
    staffId,
    `equipe.${staffId}@exemplo.com`,
  ]);
});

afterAll(async () => {
  await db?.stop();
});

/** Código novo pelo admin, com sufixo próprio para não colidir entre testes. */
async function createCode(code = `TESTE-${++counter}`, active = true) {
  const id = uuidv7();
  await db.admin.query(
    `insert into referral_codes (id, code, partner_name, partner_kind, active)
     values ($1, $2, 'Contabilidade X', 'accountant', $3)`,
    [id, code, active],
  );
  return { id, code };
}

/** Uma tentativa numa transação sempre desfeita: nada fica no banco depois. */
async function run(pool: TestDatabase["admin"], statement: string, params: unknown[] = []) {
  const client = await pool.connect();
  try {
    await client.query("begin");
    return await attempt(client, statement, params);
  } finally {
    await client.query("rollback").catch(() => undefined);
    client.release();
  }
}

describe("referral_codes: app_auth (cadastro)", () => {
  it("lê id, code e active de todos os códigos, ativos ou não", async () => {
    const on = await createCode(undefined, true);
    const off = await createCode(undefined, false);
    const { rows } = await db.auth.query<{ id: string; code: string; active: boolean }>(
      "select id, code, active from referral_codes where id = any($1) order by code",
      [[on.id, off.id]],
    );
    expect(rows.map((row) => [row.code, row.active])).toEqual([
      [on.code, true],
      [off.code, false],
    ]);
  });

  it("não lê o nome do parceiro, o tipo nem quem criou", async () => {
    for (const column of ["partner_name", "partner_kind", "created_by", "created_at", "*"]) {
      expect(await run(db.auth, `select ${column} from referral_codes`), column).toEqual({
        error: NO_PRIVILEGE,
      });
    }
  });

  it("não altera, não apaga nem insere", async () => {
    const { id } = await createCode();
    for (const [statement, params] of [
      ["update referral_codes set active = false where id = $1", [id]],
      ["update referral_codes set code = 'OUTRO' where id = $1", [id]],
      ["delete from referral_codes where id = $1", [id]],
      [
        "insert into referral_codes (id, code, partner_name, partner_kind) values ($1, 'INTRUSO', 'x', 'other')",
        [uuidv7()],
      ],
    ] as const) {
      expect(await run(db.auth, statement, [...params]), statement).toEqual({
        error: NO_PRIVILEGE,
      });
    }
  });

  it("grava o código da conta nova no cadastro, sem ler a conta de volta", async () => {
    const { id } = await createCode();
    const tenantId = uuidv7();
    await db.auth.query(
      "insert into tenants (id, name, referral_code_id) values ($1, 'Nova', $2)",
      [tenantId, id],
    );
    const { rows } = await db.admin.query("select referral_code_id from tenants where id = $1", [
      tenantId,
    ]);
    expect(rows).toEqual([{ referral_code_id: id }]);
  });
});

describe("referral_codes: app (empresa)", () => {
  it("não lê, não altera, não apaga e não insere", async () => {
    await createCode();
    for (const statement of [
      "select id from referral_codes",
      "select count(*) from referral_codes",
      "update referral_codes set active = false",
      "delete from referral_codes",
      "insert into referral_codes (id, code, partner_name, partner_kind) values (gen_random_uuid(), 'INTRUSO', 'x', 'other')",
    ]) {
      expect(await run(db.app, statement), statement).toEqual({ error: NO_PRIVILEGE });
    }
  });

  it("app_ingest também não acessa", async () => {
    expect(await run(db.ingest, "select id from referral_codes")).toEqual({
      error: NO_PRIVILEGE,
    });
  });
});

describe("referral_codes: app_internal (equipe)", () => {
  it("lê todas as colunas", async () => {
    const { id, code } = await createCode();
    const { rows } = await db.internal.query(
      `select id, code, partner_name, partner_kind, active, created_at, created_by
         from referral_codes where id = $1`,
      [id],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      code,
      partner_name: "Contabilidade X",
      partner_kind: "accountant",
      active: true,
      created_by: null,
    });
  });

  it("cria um código e registra quem criou", async () => {
    const id = uuidv7();
    await db.internal.query(
      `insert into referral_codes (id, code, partner_name, partner_kind, created_by)
       values ($1, 'CONTABILX', 'Contabilidade X', 'other', $2)`,
      [id, staffId],
    );
    const { rows } = await db.admin.query(
      "select created_by, active from referral_codes where id = $1",
      [id],
    );
    expect(rows).toEqual([{ created_by: staffId, active: true }]);
  });

  it("altera o nome do parceiro e a situação, e nada além", async () => {
    const { id } = await createCode();
    await db.internal.query(
      "update referral_codes set partner_name = 'Novo nome', active = false where id = $1",
      [id],
    );
    const { rows } = await db.admin.query(
      "select partner_name, active from referral_codes where id = $1",
      [id],
    );
    expect(rows).toEqual([{ partner_name: "Novo nome", active: false }]);

    for (const column of ["code", "partner_kind", "created_at", "created_by", "id"]) {
      expect(
        await run(db.internal, `update referral_codes set ${column} = ${column}`),
        column,
      ).toEqual({ error: NO_PRIVILEGE });
    }
  });

  it("não apaga", async () => {
    expect(await run(db.internal, "delete from referral_codes")).toEqual({
      error: NO_PRIVILEGE,
    });
    expect(await run(db.internal, "truncate referral_codes")).toEqual({ error: NO_PRIVILEGE });
  });

  it("lê tenants.referral_code_id", async () => {
    const { id } = await createCode();
    const tenantId = uuidv7();
    await db.admin.query("insert into tenants (id, name, referral_code_id) values ($1, 'T', $2)", [
      tenantId,
      id,
    ]);
    const { rows } = await db.internal.query("select referral_code_id from tenants where id = $1", [
      tenantId,
    ]);
    expect(rows).toEqual([{ referral_code_id: id }]);
  });
});

describe("referral_codes: regras do banco", () => {
  it("recusa código duplicado (violação única)", async () => {
    const { code } = await createCode();
    expect(
      await run(
        db.admin,
        "insert into referral_codes (id, code, partner_name, partner_kind) values ($1, $2, 'y', 'other')",
        [uuidv7(), code],
      ),
    ).toEqual({ error: UNIQUE_VIOLATION });
  });

  it.each(["contabilx", " CONTABILX", "AB", "COM ESPACO", "ACENTUAÇÃO", "A".repeat(33), ""])(
    "recusa código fora do formato: %j",
    async (code) => {
      expect(
        await run(
          db.admin,
          "insert into referral_codes (id, code, partner_name, partner_kind) values ($1, $2, 'y', 'other')",
          [uuidv7(), code],
        ),
      ).toEqual({ error: CHECK_VIOLATION });
    },
  );

  it.each(["ABC", "A-1", "A".repeat(32), "0123456789"])("aceita código %j", async (code) => {
    expect(
      await run(
        db.admin,
        "insert into referral_codes (id, code, partner_name, partner_kind) values ($1, $2, 'y', 'other')",
        [uuidv7(), code],
      ),
    ).toEqual({ rows: 1 });
  });

  it("recusa tipo de parceiro desconhecido", async () => {
    expect(
      await run(
        db.admin,
        "insert into referral_codes (id, code, partner_name, partner_kind) values ($1, 'TIPOX', 'y', 'agency')",
        [uuidv7()],
      ),
    ).toEqual({ error: CHECK_VIOLATION });
  });

  it("recusa referral_code_id que não existe", async () => {
    expect(
      await run(db.admin, "insert into tenants (id, name, referral_code_id) values ($1, 'T', $2)", [
        uuidv7(),
        uuidv7(),
      ]),
    ).toEqual({ error: "23503" });
  });

  it("tem RLS ligado e forçado", async () => {
    const { rows } = await db.admin.query(
      "select relrowsecurity, relforcerowsecurity from pg_class where relname = 'referral_codes'",
    );
    expect(rows).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);
  });
});
