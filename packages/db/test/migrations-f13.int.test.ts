import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDatabase, type TestDatabase } from "./database";
import { createTenant, type TenantFixture } from "./fixtures";

/**
 * Migration 0031 (F13a, RF36): escritório e CRC do contador no usuário e leitura do CNPJ da
 * empresa pelo `app_auth`, para a lista de empresas do contador.
 */

const NO_PRIVILEGE = "42501";
const CHECK_VIOLATION = "23514";

let db: TestDatabase;
let a: TenantFixture;

beforeAll(async () => {
  db = await startTestDatabase();
  a = await createTenant(db.admin, "Restaurante A");
});

afterAll(async () => {
  await db?.stop();
});

/** Resultado de um comando do `app_auth`: "ok" ou o código SQLSTATE com o nome da restrição. */
async function authOutcome(
  sql: string,
  params: unknown[] = [],
): Promise<"ok" | { code?: string; constraint?: string }> {
  try {
    await db.auth.query(sql, params);
    return "ok";
  } catch (error) {
    const { code, constraint } = error as { code?: string; constraint?: string };
    return { code, constraint };
  }
}

describe("migration 0031: contador (F13a)", () => {
  it("app_auth lê tenants.cnpj e continua sem ler legal_name", async () => {
    await db.admin.query(
      "update tenants set cnpj = '11444777000161', legal_name = 'A Ltda' where id = $1",
      [a.tenantId],
    );

    const { rows } = await db.auth.query("select cnpj from tenants where id = $1", [a.tenantId]);

    expect(rows).toEqual([{ cnpj: "11444777000161" }]);
    expect(await authOutcome("select legal_name from tenants")).toMatchObject({
      code: NO_PRIVILEGE,
    });
  });

  it("recusa escritório com 121 caracteres e CRC com 21", async () => {
    const update = (column: "accounting_office" | "crc", length: number) =>
      authOutcome(`update users set ${column} = $1 where id = $2`, ["x".repeat(length), a.userId]);

    expect(await update("accounting_office", 120)).toBe("ok");
    expect(await update("crc", 20)).toBe("ok");
    expect(await update("accounting_office", 121)).toEqual({
      code: CHECK_VIOLATION,
      constraint: "users_accounting_office_length_check",
    });
    expect(await update("crc", 21)).toEqual({
      code: CHECK_VIOLATION,
      constraint: "users_crc_length_check",
    });
  });
});
