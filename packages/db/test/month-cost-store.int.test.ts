import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase } from "../src/client";
import { createInternalAlertStore } from "../src/internal-alert-store";
import { createMonthCostStore } from "../src/month-cost-store";
import { uuidv7 } from "../src/uuid";
import { startTestDatabase, type TestDatabase } from "./database";
import { createTenant, type TenantFixture } from "./fixtures";

let db: TestDatabase;
let a: TenantFixture;
let b: TenantFixture;

const run = (sql: string, params: unknown[] = []) => db.admin.query(sql, params);

beforeAll(async () => {
  db = await startTestDatabase();
  a = await createTenant(db.admin);
  b = await createTenant(db.admin);
});

afterAll(async () => {
  await db.stop();
});

describe("monthCost", () => {
  /** Custos de `a` em março: 00:30 do dia 1 e 23:30 do dia 31 em São Paulo entram. */
  const inMarch = [
    ["2026-03-01T03:30:00Z", 1_111],
    ["2026-03-15T12:00:00Z", 222],
    ["2026-04-01T02:30:00Z", 33],
  ] as const;

  beforeAll(async () => {
    const usage = (f: TenantFixture, micros: number, at: string) =>
      run(
        `insert into ai_usage (id, tenant_id, provider, model, cost_usd_micros, created_at)
         values ($1, $2, 'anthropic', 'modelo', $3, $4)`,
        [uuidv7(), f.tenantId, micros, at],
      );
    const message = (f: TenantFixture, status: string, at: string) => {
      const id = uuidv7();
      return run(
        `insert into inbound_messages (id, tenant_id, wa_message_id, type, raw, status, received_at)
         values ($1, $2, $3, 'text', '{}', $4, $5)`,
        [id, f.tenantId, `wamid.${id}`, status, at],
      );
    };
    for (const [at, micros] of inMarch) await usage(a, micros, at);
    await usage(a, 700_000, "2026-03-01T02:30:00Z");
    await usage(a, 900_000, "2026-04-01T03:00:00Z");
    await usage(b, 5_000, "2026-03-20T12:00:00Z");
    await message(a, "processed", "2026-03-01T03:30:00Z");
    await message(a, "processed", "2026-03-10T12:00:00Z");
    await message(a, "failed", "2026-03-10T12:00:00Z");
    await message(a, "processed", "2026-03-01T02:30:00Z");
    await message(b, "processed", "2026-03-10T12:00:00Z");
  });

  it("é a soma dos registros do mês de São Paulo, só da empresa (RNF08.CA01)", async () => {
    const store = createMonthCostStore(createDatabase(db.app));

    expect(await store.monthCost(a.tenantId, "2026-03")).toEqual({
      costUsdMicros: inMarch.reduce((sum, [, micros]) => sum + micros, 0),
      processed: 2,
    });
  });

  it("mês sem nada vale zero", async () => {
    const store = createMonthCostStore(createDatabase(db.app));

    expect(await store.monthCost(a.tenantId, "2025-05")).toEqual({
      costUsdMicros: 0,
      processed: 0,
    });
  });
});

describe("insertOnce", () => {
  const alert = {
    kind: "monthly_cost",
    month: "2026-03",
    valueUsdMicros: 6_000_000,
    thresholdUsdMicros: 5_000_000,
  } as const;

  it("grava uma vez por empresa, tipo e mês", async () => {
    const store = createInternalAlertStore(createDatabase(db.app));

    expect(await store.insertOnce(a.tenantId, alert)).toBe(true);
    expect(await store.insertOnce(a.tenantId, { ...alert, valueUsdMicros: 7_000_000 })).toBe(false);
    expect(await store.insertOnce(a.tenantId, { ...alert, kind: "cost_per_message" })).toBe(true);
    expect(await store.insertOnce(a.tenantId, { ...alert, month: "2026-04" })).toBe(true);
    expect(await store.insertOnce(b.tenantId, alert)).toBe(true);

    const { rows } = await run(
      `select value_usd_micros::int as value from internal_alerts
        where tenant_id = $1 and kind = 'monthly_cost' and month = '2026-03-01'`,
      [a.tenantId],
    );
    expect(rows).toEqual([{ value: 6_000_000 }]);
  });

  it("dois processamentos concorrentes gravam uma linha só", async () => {
    const store = createInternalAlertStore(createDatabase(db.app));
    const concurrent = { ...alert, month: "2026-07" } as const;

    const results = await Promise.all([
      store.insertOnce(a.tenantId, concurrent),
      store.insertOnce(a.tenantId, concurrent),
    ]);

    expect(results.sort()).toEqual([false, true]);
  });
});
