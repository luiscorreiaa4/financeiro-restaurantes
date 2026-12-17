import { NO_OVERRIDES } from "@app/core";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase } from "../src/client";
import { createTenantLimitsAdmin, createTenantLimitsStore } from "../src/tenant-limits-store";
import { createTenantTrialAdmin } from "../src/tenant-trial-admin";
import { uuidv7 } from "../src/uuid";
import { startTestDatabase, type TestDatabase } from "./database";
import { createTenant, type TenantFixture } from "./fixtures";

/**
 * Limites próprios e extensão do teste (F10b, RF21, desenho F10 C10, C11): a equipe grava pelo
 * papel `app_internal`, o dono lê só a própria linha pelo papel `app`, e a trilha entra na mesma
 * transação da escrita.
 */
const NOW = new Date("2026-03-15T12:00:00Z");
const DAY = 86_400_000;

let db: TestDatabase;
let a: TenantFixture;
let b: TenantFixture;
let staffUserId: string;

const run = (sql: string, params: unknown[] = []) => db.admin.query(sql, params);
const internalDb = () => createDatabase(db.internal);
const admin = () => createTenantLimitsAdmin(internalDb());
const trial = () => createTenantTrialAdmin(internalDb());
const store = () => createTenantLimitsStore(createDatabase(db.app));
const auditRows = async () =>
  (
    await run(
      "select actor_user_id, action, tenant_id, target, metadata from internal_audit order by created_at, id",
    )
  ).rows;

beforeAll(async () => {
  db = await startTestDatabase();
  a = await createTenant(db.admin, "Cantina");
  b = await createTenant(db.admin, "Boteco");
  staffUserId = b.userId;
});

afterAll(async () => {
  await db?.stop();
});

beforeEach(async () => {
  await run("truncate tenant_limit_overrides, internal_audit");
  await run("update tenants set trial_started_at = null, trial_ends_at = null, status = 'active'");
});

describe("limites próprios", () => {
  it("sem linha: o dono lê `null` (vale o padrão)", async () => {
    expect(await store().get(a.tenantId)).toBeNull();
  });

  it("grava, o dono lê a própria e a equipe devolve antes e depois", async () => {
    const next = {
      monthlyLimitUsdMicros: 2_000_000,
      perMessageRefUsdMicros: null,
      queriesPerMonth: 10,
    };

    const result = await admin().set(a.tenantId, next, staffUserId);

    expect(result).toEqual({ before: NO_OVERRIDES, after: next });
    expect(await store().get(a.tenantId)).toEqual(next);
    expect(await store().get(b.tenantId)).toBeNull();
  });

  it("repetir o mesmo corpo é idempotente: uma linha só", async () => {
    const next = {
      monthlyLimitUsdMicros: 7_000_000,
      perMessageRefUsdMicros: 20_000,
      queriesPerMonth: 50,
    };

    await admin().set(a.tenantId, next, staffUserId);
    const second = await admin().set(a.tenantId, next, staffUserId);

    expect(second?.before).toEqual(next);
    expect(
      (await run("select 1 from tenant_limit_overrides where tenant_id = $1", [a.tenantId]))
        .rowCount,
    ).toBe(1);
  });

  it("`null` nas três chaves volta ao padrão e a linha antiga some do efeito", async () => {
    await admin().set(
      a.tenantId,
      { monthlyLimitUsdMicros: 1, perMessageRefUsdMicros: 2, queriesPerMonth: 3 },
      staffUserId,
    );

    const result = await admin().set(a.tenantId, NO_OVERRIDES, staffUserId);

    expect(result?.after).toEqual(NO_OVERRIDES);
    expect(await store().get(a.tenantId)).toEqual(NO_OVERRIDES);
  });

  it("zero é um valor próprio, não o padrão", async () => {
    await admin().set(
      a.tenantId,
      { monthlyLimitUsdMicros: 0, perMessageRefUsdMicros: null, queriesPerMonth: 0 },
      staffUserId,
    );
    expect(await store().get(a.tenantId)).toEqual({
      monthlyLimitUsdMicros: 0,
      perMessageRefUsdMicros: null,
      queriesPerMonth: 0,
    });
  });

  it("ajustar uma empresa não mexe na outra", async () => {
    await admin().set(a.tenantId, { ...NO_OVERRIDES, queriesPerMonth: 10 }, staffUserId);
    expect(await store().get(b.tenantId)).toBeNull();
    expect((await run("select 1 from tenant_limit_overrides")).rowCount).toBe(1);
  });

  it("empresa que não existe: `null`, sem linha nem trilha", async () => {
    expect(await admin().set(uuidv7(), NO_OVERRIDES, staffUserId)).toBeNull();
    expect((await run("select 1 from tenant_limit_overrides")).rowCount).toBe(0);
    expect(await auditRows()).toEqual([]);
  });

  it("grava a trilha `tenant.limits.set` com antes e depois, em micro-dólar inteiro", async () => {
    const first = {
      monthlyLimitUsdMicros: 2_000_000,
      perMessageRefUsdMicros: null,
      queriesPerMonth: 10,
    };
    const second = {
      monthlyLimitUsdMicros: null,
      perMessageRefUsdMicros: 30_000,
      queriesPerMonth: 10,
    };
    await admin().set(a.tenantId, first, staffUserId);
    await admin().set(a.tenantId, second, staffUserId);

    expect(await auditRows()).toEqual([
      {
        actor_user_id: staffUserId,
        action: "tenant.limits.set",
        tenant_id: a.tenantId,
        target: null,
        metadata: { before: NO_OVERRIDES, after: first },
      },
      {
        actor_user_id: staffUserId,
        action: "tenant.limits.set",
        tenant_id: a.tenantId,
        target: null,
        metadata: { before: first, after: second },
      },
    ]);
  });

  it("se a trilha não grava, o limite também não fica (mesma transação)", async () => {
    await run("revoke insert on internal_audit from app_internal");
    try {
      await expect(
        admin().set(a.tenantId, { ...NO_OVERRIDES, queriesPerMonth: 10 }, staffUserId),
      ).rejects.toThrow();
    } finally {
      await run("grant insert on internal_audit to app_internal");
    }
    expect((await run("select 1 from tenant_limit_overrides")).rowCount).toBe(0);
  });

  it("gravações ao mesmo tempo (primeira da empresa): uma linha e trilhas encadeadas pela trava", async () => {
    const quotas = [10, 20, 30, 40, 50];
    await Promise.all(
      quotas.map((queriesPerMonth) =>
        admin().set(a.tenantId, { ...NO_OVERRIDES, queriesPerMonth }, staffUserId),
      ),
    );

    expect(
      (await run("select 1 from tenant_limit_overrides where tenant_id = $1", [a.tenantId]))
        .rowCount,
    ).toBe(1);
    // Com a trava, cada trilha parte do que a anterior deixou: dá uma corrente única, da
    // sobreposição vazia até o valor que ficou. Sem ela, várias partiriam do vazio.
    const sameLimits = (x: typeof NO_OVERRIDES, y: typeof NO_OVERRIDES) =>
      x.monthlyLimitUsdMicros === y.monthlyLimitUsdMicros &&
      x.perMessageRefUsdMicros === y.perMessageRefUsdMicros &&
      x.queriesPerMonth === y.queriesPerMonth;
    type Step = { before: typeof NO_OVERRIDES; after: typeof NO_OVERRIDES };
    const steps = (await auditRows()).map((row) => row.metadata as Step);
    expect(steps).toHaveLength(quotas.length);
    const chain: Step[] = [];
    let current: typeof NO_OVERRIDES = NO_OVERRIDES;
    for (let n = 0; n < quotas.length; n += 1) {
      const next = steps.filter((step) => sameLimits(step.before, current));
      expect(next, `elo ${n}`).toHaveLength(1);
      const step = next[0] as Step;
      chain.push(step);
      current = step.after;
    }
    expect(chain.map((step) => step.after.queriesPerMonth).sort()).toEqual(quotas);
    expect(await store().get(a.tenantId)).toEqual(current);
  });
});

describe("estender o teste", () => {
  const trialEnd = async (id: string) =>
    (await run("select trial_ends_at, trial_started_at, status from tenants where id = $1", [id]))
      .rows[0];

  it("soma os dias ao fim atual quando ele ainda não passou; status e início não mudam", async () => {
    const end = new Date(NOW.getTime() + 3 * DAY);
    const start = new Date(NOW.getTime() - 11 * DAY);
    await run("update tenants set trial_ends_at = $2, trial_started_at = $3 where id = $1", [
      a.tenantId,
      end,
      start,
    ]);

    const result = await trial().extend(a.tenantId, { days: 30, now: NOW }, staffUserId);

    expect(result).toEqual({
      kind: "extended",
      before: end,
      after: new Date(end.getTime() + 30 * DAY),
    });
    expect(await trialEnd(a.tenantId)).toEqual({
      trial_ends_at: new Date(end.getTime() + 30 * DAY),
      trial_started_at: start,
      status: "active",
    });
  });

  it("teste já vencido conta a partir de agora", async () => {
    await run("update tenants set trial_ends_at = $2 where id = $1", [
      a.tenantId,
      new Date(NOW.getTime() - 5 * DAY),
    ]);
    const result = await trial().extend(a.tenantId, { days: 7, now: NOW }, staffUserId);
    expect(result).toMatchObject({ kind: "extended", after: new Date(NOW.getTime() + 7 * DAY) });
  });

  it("não mexe no status, mesmo com a conta em outro estado", async () => {
    await run("update tenants set status = 'read_only', trial_ends_at = $2 where id = $1", [
      a.tenantId,
      NOW,
    ]);
    await trial().extend(a.tenantId, { days: 30, now: NOW }, staffUserId);
    expect((await trialEnd(a.tenantId))?.status).toBe("read_only");
  });

  it("grava `tenant.trial.extend` com antes e depois em ISO e sem texto livre", async () => {
    const end = new Date(NOW.getTime() + DAY);
    await run("update tenants set trial_ends_at = $2 where id = $1", [a.tenantId, end]);

    await trial().extend(a.tenantId, { days: 30, now: NOW }, staffUserId);

    expect(await auditRows()).toEqual([
      {
        actor_user_id: staffUserId,
        action: "tenant.trial.extend",
        tenant_id: a.tenantId,
        target: null,
        metadata: {
          before: end.toISOString(),
          after: new Date(end.getTime() + 30 * DAY).toISOString(),
          days: 30,
        },
      },
    ]);
  });

  it("sem fim anterior: antes `null` na trilha", async () => {
    await trial().extend(a.tenantId, { days: 1, now: NOW }, staffUserId);
    expect((await auditRows())[0]?.metadata).toEqual({
      before: null,
      after: new Date(NOW.getTime() + DAY).toISOString(),
      days: 1,
    });
  });

  it("dias fora de 1 a 90 ou não inteiros: `invalid`, sem escrita nem trilha", async () => {
    for (const days of [0, -1, 91, 1.5, Number.NaN]) {
      expect(
        await trial().extend(a.tenantId, { days, now: NOW }, staffUserId),
        String(days),
      ).toEqual({
        kind: "invalid",
      });
    }
    expect((await trialEnd(a.tenantId))?.trial_ends_at).toBeNull();
    expect(await auditRows()).toEqual([]);
  });

  it("empresa que não existe: `not_found`", async () => {
    expect(await trial().extend(uuidv7(), { days: 5, now: NOW }, staffUserId)).toEqual({
      kind: "not_found",
    });
    expect(await auditRows()).toEqual([]);
  });

  it("a outra empresa não é afetada", async () => {
    await trial().extend(a.tenantId, { days: 5, now: NOW }, staffUserId);
    expect((await trialEnd(b.tenantId))?.trial_ends_at).toBeNull();
  });

  it("se a trilha não grava, o prazo também não muda", async () => {
    await run("revoke insert on internal_audit from app_internal");
    try {
      await expect(
        trial().extend(a.tenantId, { days: 5, now: NOW }, staffUserId),
      ).rejects.toThrow();
    } finally {
      await run("grant insert on internal_audit to app_internal");
    }
    expect((await trialEnd(a.tenantId))?.trial_ends_at).toBeNull();
  });
});
