import { randomUUID } from "node:crypto";
import {
  effectiveAccount,
  NO_OVERRIDES,
  type PaidPlan,
  PLAN_CATALOG,
  type PlanCatalog,
} from "@app/core";
import {
  assertWritableIn,
  createDatabase,
  createInternalReader,
  createTenantLimitsAdmin,
  createTenantLimitsStore,
  createTenantTrialAdmin,
  lockAccount,
  readAccount,
  subscriptionCommands,
  subscriptionQuotes,
  uuidv7,
  withTenant,
} from "@app/db";
import { startTestDatabase, type TestDatabase } from "@app/db/testing";
import { PgBoss } from "pg-boss";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createFakeBillingGateway } from "../src/infra/fake-billing-gateway";
import { createLogger } from "../src/infra/logger";
import { createPgBossQueue } from "../src/infra/pg-boss-queue";
import { createQueriesQuotaFor } from "../src/modules/internal/effective-limits-for";
import type { BillingEvent, BillingGateway } from "../src/modules/subscription/billing-gateway";
import { createWakeBilling } from "../src/modules/subscription/queues";
import { createBillingService } from "../src/modules/subscription/reconcile";
import { seedTrial } from "./support/auth-harness";

let db: TestDatabase;
beforeAll(async () => {
  db = await startTestDatabase();
});
afterAll(async () => {
  await db?.stop();
});
const q = (sql: string, ...args: unknown[]) => db.admin.query(sql, args);
const app = () => createDatabase(db.app);
const internal = () => createDatabase(db.internal);
/** O pacote integral tem a própria suíte: `subscription-export.int.test.ts`. */
const idlePackages = {
  processPackage: async () => "skipped" as const,
  failStuckPackage: async () => "skipped" as const,
  processPurge: async () => undefined,
  failStuckPurge: async () => undefined,
};
async function seed() {
  const tenantId = uuidv7(),
    userId = uuidv7();
  await q("insert into tenants(id,name) values ($1,'Piloto')", tenantId);
  await seedTrial(db, tenantId, new Date("2026-01-01T12:00:00Z"));
  await q("insert into users(id,name) values($1,'Dono')", userId);
  await q(
    "insert into memberships(id,tenant_id,user_id,role,all_units) values ($1,$2,$3,'owner',true)",
    uuidv7(),
    tenantId,
    userId,
  );
  await q("insert into units(id,tenant_id,name) values ($1,$2,'Matriz')", uuidv7(), tenantId);
  return { tenantId, userId };
}
it("canal, uso e F10 aplicam o Profissional, inclusive sobreposição zero, sem mudar P20", async () => {
  const { tenantId, userId } = await seed();
  await q("update tenants set plan='professional' where id=$1", tenantId);
  const quota = createQueriesQuotaFor(createTenantLimitsStore(app()));
  const reader = createInternalReader(internal());
  for (const expected of [1000, 0]) {
    if (expected === 0)
      await createTenantLimitsAdmin(internal()).set(
        tenantId,
        { ...NO_OVERRIDES, queriesPerMonth: 0 },
        userId,
      );
    expect(await quota(tenantId)).toBe(expected);
    expect((await reader.getAccount(tenantId))?.limits.effective).toMatchObject({
      queriesPerMonth: expected,
      monthlyLimitUsdMicros: 5000000,
    });
    expect(
      (await reader.usageByMonth("2026-01")).items.find((i) => i.tenant.id === tenantId)
        ?.queriesQuota,
    ).toBe(expected);
  }
});
it("extensão de teste relê o relógio sob trava e preserva uma restrição sem causa conhecida", async () => {
  const { tenantId, userId } = await seed();
  await q("update tenants set status='read_only' where id=$1", tenantId);
  const now = () => new Date("2026-01-18T03:00:00Z");
  expect(
    await createTenantTrialAdmin(internal()).extend(tenantId, { days: 2, now }, userId),
  ).toMatchObject({ kind: "extended", after: new Date("2026-01-20T03:00:00Z") });
  expect(
    effectiveAccount(await withTenant(app(), tenantId, (tx) => readAccount(tx, tenantId)), now()),
  ).toMatchObject({ status: "read_only", restrictionReason: "unknown" });
});

const terms = {
  ...PLAN_CATALOG.plans.essential,
  maxUsers: 5,
  maxUnits: 5,
  rank: 1,
  prices: { monthly: { firstUnitCents: 10000, additionalUnitCents: 8000 } },
};
const catalog: PlanCatalog = {
  ...PLAN_CATALOG,
  version: "synthetic",
  plans: {
    ...PLAN_CATALOG.plans,
    essential: terms,
    professional: { ...terms, rank: 2, queriesPerMonth: 1000 },
  },
};
async function scenario() {
  const { tenantId, userId } = await seed();
  let instant = "2026-01-19T12:00:00Z";
  const clock = { now: () => new Date(instant) };
  const script: BillingEvent[] = [];
  const gateway = createFakeBillingGateway({
    appDb: app(),
    nodeEnv: "test",
    clock,
    events: () => script,
  });
  const notifications = new Set<string>();
  const service = (adapter: BillingGateway = gateway, planCatalog: PlanCatalog = catalog) =>
    createBillingService({
      appDb: app(),
      clock,
      catalog: planCatalog,
      gateway: adapter,
      logger: createLogger("silent"),
      notify: async (notice) => {
        notifications.add(notice.id);
      },
    });
  const processor = service();
  const state = async () =>
    (
      await q(
        "select s.*,s.next_billing_on::text,t.status,t.plan from subscriptions s join tenants t on t.id=s.tenant_id where tenant_id=$1",
        tenantId,
      )
    ).rows[0];
  async function change(
    plan: PaidPlan = "essential",
    effectiveOn = instant.slice(0, 10),
    registrar = processor,
  ) {
    const { version } = await state();
    const commandId = uuidv7(),
      quoteId = uuidv7();
    await withTenant(app(), tenantId, async (tx) => {
      await lockAccount(tx, tenantId);
      await tx.insert(subscriptionQuotes).values({
        id: quoteId,
        userId,
        tenantId,
        version,
        catalogVersion: "synthetic",
        plan,
        billingCycle: "monthly",
        contractedUnits: 1,
        totalCents: 10000,
        discountCents: 0,
        effectiveOn,
        expiresAt: new Date(clock.now().getTime() + 900000),
      });
      await tx.insert(subscriptionCommands).values({
        id: commandId,
        userId,
        tenantId,
        action: "changePlan",
        expectedVersion: version,
        clientRequestId: randomUUID(),
        quoteId,
      });
      await registrar.registerCommandIn(tx, tenantId, commandId);
    });
    const { subscription_ref: subscriptionRef } = await state();
    const base = (sequence: number) => ({
      tenantId,
      subscriptionRef,
      sequence,
      commandId,
      providerEventId: `event-${sequence}`,
      occurredAt: instant,
    });
    const contract = (sequence: number, nextBillingOn = "2026-02-19") =>
      ({
        ...base(sequence),
        kind: "planConfirmed",
        plan,
        billingCycle: "monthly",
        contractedUnits: 1,
        nextBillingOn,
      }) as const;
    const invoice = (sequence: number) =>
      ({
        ...base(sequence),
        kind: "invoiceIssued",
        invoiceRef: "invoice-1",
        currency: "BRL",
        amountCents: 10000,
        issuedOn: "2026-01-19",
        dueOn: "2026-01-20",
      }) as const;
    const payment = (
      sequence: number,
      kind: "paymentFailed" | "paymentConfirmed" = "paymentConfirmed",
    ) =>
      ({
        ...base(sequence),
        kind,
        invoiceRef: "invoice-1",
        currency: "BRL",
        amountCents: 10000,
      }) as const;
    return { commandId, base, contract, invoice, payment };
  }
  return {
    tenantId,
    userId,
    gateway,
    state,
    change,
    script,
    service,
    processor,
    clock,
    notifications,
    advance: (iso: string) => {
      instant = iso;
    },
  };
}
it("simulação recusa produção e nenhuma tentativa ou recibo confirma a contratação", async () => {
  expect(() =>
    createFakeBillingGateway({
      appDb: app(),
      nodeEnv: "production",
      clock: { now: () => new Date() },
    }),
  ).toThrow();
  const a = await scenario();
  const c = await a.change();
  expect(await a.state()).toMatchObject({
    billing_kind: "pending",
    status: "read_only",
    plan: "trial",
  });
  await Promise.all([
    a.processor.dispatchEffects(a.tenantId),
    a.service().dispatchEffects(a.tenantId),
  ]);
  expect(await a.state()).toMatchObject({ billing_kind: "pending", last_sequence: 0 });
  expect(
    (
      await q(
        "select * from subscription_effects where command_id=$1 and completed_at is not null",
        c.commandId,
      )
    ).rows,
  ).toHaveLength(1);
  expect(await a.processor.applyBillingEvent(c.contract(1))).toBe("applied");
  expect(await a.state()).toMatchObject({
    billing_kind: "contract",
    status: "active",
    plan: "essential",
    last_sequence: 1,
  });
});
it("sequência 1,3,2,2 recupera a lacuna após reinício sem repetir fatura ou aceitar conflito", async () => {
  const a = await scenario(),
    c = await a.change();
  await a.processor.dispatchEffects(a.tenantId);
  const apply = a.processor.applyBillingEvent;
  expect(await apply(c.contract(1))).toBe("applied");
  expect(await apply(c.payment(3, "paymentFailed"))).toBe("gap");
  expect(await apply({ ...c.invoice(2), amountCents: 1 })).toBe("conflict");
  expect(await a.state()).toMatchObject({ last_sequence: 1 });
  a.script.push(c.invoice(2));
  await a.service().reconcileAccount(a.tenantId);
  expect(await a.state()).toMatchObject({ last_sequence: 3 });
  expect(await apply(c.invoice(2))).toBe("duplicate");
  expect(await apply({ ...c.invoice(2), providerEventId: "other" })).toBe("conflict");
  expect(await apply({ ...c.payment(4), invoiceRef: "wrong" })).toBe("conflict");
  expect(await apply({ ...c.payment(4), providerEventId: "event-1" })).toBe("conflict");
  expect(await apply({ ...c.payment(4), amountCents: 0 })).toBe("conflict");
  expect(await apply({ ...c.payment(4), card: "invalid" })).toBe("invalid");
  expect(await a.state()).toMatchObject({ last_sequence: 3 });
  expect(
    (await q("select status from subscription_invoices where tenant_id=$1", a.tenantId)).rows,
  ).toEqual([{ status: "open" }]);
  for (const [day, status] of [
    [21, "active"],
    [27, "active"],
    [28, "read_only"],
  ] as const) {
    a.advance(`2026-01-${day}T03:00:00Z`);
    await a.processor.reconcileAccount(a.tenantId);
    await a.processor.dispatchEffects(a.tenantId);
    expect((await a.state()).status).toBe(status);
  }
  expect(a.notifications.size).toBe(3);
  expect(await apply(c.payment(4))).toBe("applied");
  expect(await a.state()).toMatchObject({ status: "active", last_sequence: 4 });
});
it.each([true, false])("eleva agora e revalida na virada atrasada, excedente %s", async (grow) => {
  const a = await scenario();
  for (const [index, plan] of (["essential", "professional", "essential"] as const).entries()) {
    const c = await a.change(plan, index === 2 ? "2026-02-19" : undefined);
    await a.processor.dispatchEffects(a.tenantId);
    expect(
      await a.processor.applyBillingEvent(
        c.contract(index + 1, index === 2 ? "2026-03-19" : undefined),
      ),
    ).toBe("applied");
  }
  expect(await a.state()).toMatchObject({ plan: "professional", next_billing_on: "2026-02-19" });
  if (grow)
    await q("insert into units(id,tenant_id,name) values($1,$2,'Loja')", uuidv7(), a.tenantId);
  a.advance("2026-02-22T12:00:00Z");
  await a.processor.reconcileAccount(a.tenantId);
  await a.processor.reconcileAccount(a.tenantId);
  await a.processor.dispatchEffects(a.tenantId);
  expect(await a.state()).toMatchObject({
    plan: grow ? "professional" : "essential",
    scheduled_change: null,
    next_billing_on: grow ? "2026-02-19" : "2026-03-19",
  });
  expect(a.notifications.size).toBe(grow ? 1 : 0);
});

it("cancelamento prevalece sobre pagamento tardio e reversão preserva obrigação vencida", async () => {
  const a = await scenario(),
    c = await a.change(),
    generation = uuidv7();
  const { processor, tenantId, userId } = a;
  await processor.dispatchEffects(tenantId);
  await processor.applyBillingEvent(c.contract(1));
  await processor.applyBillingEvent(c.invoice(2));
  const upgrade = await a.change("professional");
  await processor.dispatchEffects(tenantId);
  expect(await processor.applyBillingEvent(upgrade.contract(3))).toBe("applied");
  expect(
    await processor.applyBillingEvent({ ...upgrade.invoice(4), invoiceRef: "invoice-2" }),
  ).toBe("applied");
  async function action(action: "cancel" | "reverse" | "regularize") {
    const commandId = uuidv7();
    const { version } = await a.state();
    const invoiceId = (
      await q(
        "select id from subscription_invoices where tenant_id=$1 and invoice_ref='invoice-2'",
        tenantId,
      )
    ).rows[0].id;
    await withTenant(app(), tenantId, async (tx) => {
      await lockAccount(tx, tenantId);
      await tx.insert(subscriptionCommands).values({
        id: commandId,
        tenantId,
        userId,
        action,
        expectedVersion: version,
        clientRequestId: randomUUID(),
        ...(action === "regularize" ? { invoiceId } : { cancellationId: generation }),
      });
      await processor.registerCommandIn(
        tx,
        tenantId,
        commandId,
        action === "cancel" ? { reason: "price" } : undefined,
      );
    });
    await processor.dispatchEffects(tenantId);
    return commandId;
  }
  const cancelId = await action("cancel");
  expect((await a.state()).status).toBe("canceled");
  expect(await processor.applyBillingEvent({ ...c.payment(5), amountCents: 12 })).toBe("conflict");
  expect(await processor.applyBillingEvent(c.payment(5))).toBe("applied");
  expect(await processor.applyBillingEvent(c.payment(5))).toBe("duplicate");
  expect(await a.state()).toMatchObject({ status: "canceled", last_sequence: 5 });
  expect(
    (
      await q(
        "select status from subscription_invoices where tenant_id=$1 order by invoice_ref",
        tenantId,
      )
    ).rows,
  ).toEqual([{ status: "paid" }, { status: "open" }]);
  expect(
    await processor.applyBillingEvent({
      ...c.base(6),
      commandId: cancelId,
      kind: "cancelConfirmed",
      cancellationId: generation,
    }),
  ).toBe("applied");
  a.advance("2026-02-02T12:00:00Z");
  const commandId = await action("reverse");
  const reverse = { ...c.base(7), commandId, kind: "reverseConfirmed", cancellationId: generation };
  expect(await processor.applyBillingEvent({ ...reverse, cancellationId: uuidv7() })).toBe(
    "conflict",
  );
  expect(await processor.applyBillingEvent(reverse)).toBe("applied");
  expect(await a.state()).toMatchObject({ status: "read_only", restriction_reason: "overdue" });
  const failed = { ...upgrade.payment(8, "paymentFailed"), invoiceRef: "invoice-2" };
  expect(await processor.applyBillingEvent({ ...failed, amountCents: 1 })).toBe("conflict");
  expect(await processor.applyBillingEvent(failed)).toBe("superseded");
  expect(await processor.applyBillingEvent(failed)).toBe("duplicate");
  expect(await a.state()).toMatchObject({ status: "read_only", last_sequence: 8 });
  const regularize = await action("regularize");
  expect(
    (await q("select next_action from subscription_commands where id=$1", regularize)).rows[0]
      .next_action,
  ).toBe(`sim-${regularize}`);
  expect((await a.state()).status).toBe("read_only");
  expect(
    await processor.applyBillingEvent({
      ...c.payment(9),
      invoiceRef: "invoice-2",
      commandId: regularize,
    }),
  ).toBe("applied");
  expect((await a.state()).status).toBe("active");
});
it("queda após submissão deixa efeito recuperável com a mesma chave e sem trava durante a rede", async () => {
  const a = await scenario(),
    c = await a.change();
  const received: string[] = [];
  const restarted = a.service({
    ...a.gateway,
    submit: async (command) => {
      await withTenant(app(), a.tenantId, (tx) => lockAccount(tx, a.tenantId));
      const receipt = await a.gateway.submit(command);
      received.push(receipt.commandId);
      if (received.length === 1) throw new Error("queda");
      return receipt;
    },
  });
  await expect(restarted.dispatchEffects(a.tenantId)).rejects.toThrow();
  await restarted.dispatchEffects(a.tenantId);
  expect(received).toEqual([c.commandId, c.commandId]);
  expect(
    (
      await q(
        "select attempts from subscription_effects where command_id=$1 and completed_at is not null",
        c.commandId,
      )
    ).rows,
  ).toEqual([{ attempts: 2 }]);
});

it("servidor cria fila de assinatura com DLQ e política de novas tentativas", async () => {
  const onError = (error: Error) => {
    throw error;
  };
  const queue = await createPgBossQueue(db.urls.admin, onError);
  const boss = new PgBoss({ connectionString: db.urls.admin });
  await boss.start();
  try {
    expect(await boss.getQueue("subscription-reconcile")).toMatchObject({
      deadLetter: "subscription-reconcile-dlq",
      retryLimit: 5,
    });
  } finally {
    await boss.stop();
    await queue.stop();
  }
});

it("recupera todos os vencimentos antigos em lote, repete o transitório e isola a DLQ", async () => {
  const { startSubscriptionWorker } = await import("../src/infra/subscription-worker");
  const { tenantId: a } = await seed(),
    { tenantId: b } = await seed();
  const now = () => new Date("2026-09-28T12:00:00Z");
  await q("update subscriptions set reconcile_at='2026-02-01' where tenant_id in ($1,$2)", a, b);
  const boss = new PgBoss({ connectionString: db.urls.admin });
  await boss.start();
  const logs: string[] = [];
  const logger = createLogger("warn", { write: (line) => logs.push(line) });
  const attempts = new Map<string, number>();
  const opts = {
    connectionString: db.urls.admin,
    logger,
    onError: (e: Error) => {
      throw e;
    },
    clock: { now },
    pollingIntervalSeconds: 0.5,
    queueConfig: { retryLimit: 5, retryDelay: 0, retryBackoff: false, expireInSeconds: 20 },
    ...idlePackages,
    processAccount: async (id: string) => {
      const count = (attempts.get(id) ?? 0) + 1;
      attempts.set(id, count);
      if ((id === a && count === 1) || id === b) throw new Error("conteúdo-privado");
    },
  };
  const worker = await startSubscriptionWorker(opts);
  try {
    expect(await boss.getQueue("subscription-reconcile")).toMatchObject({ retryLimit: 5 });
    expect(await boss.getSchedule("subscription-reconcile", "daily")).toMatchObject({
      options: { tz: "America/Sao_Paulo", missed: "once" },
    });
    await boss.send(
      "subscription-reconcile",
      { tenantId: a, raw: "conteúdo-privado" },
      { singletonKey: uuidv7() },
    );
    await expect
      .poll(
        async () =>
          Number(
            (
              await q(
                "select count(*) as n from pgboss.job where name='subscription-reconcile-dlq'",
              )
            ).rows[0].n,
          ),
        { timeout: 20000 },
      )
      .toBe(2);
    expect(attempts.get(a)).toBe(2);
    expect(attempts.get(b)).toBe(6);
    expect(logs.join("")).not.toContain("conteúdo-privado");
    expect(logs.join("")).toContain("subscription_job_failed");
  } finally {
    await worker.stop();
    await boss.stop();
  }
});

it("não admite em duplicidade a mesma obrigação com data de emissão alterada", async () => {
  const a = await scenario(),
    c = await a.change();
  await a.processor.dispatchEffects(a.tenantId);
  expect(await a.processor.applyBillingEvent(c.contract(1))).toBe("applied");
  expect(await a.processor.applyBillingEvent(c.invoice(2))).toBe("applied");
  a.advance("2026-01-20T12:00:00Z");
  expect(
    await a.processor.applyBillingEvent({
      ...c.invoice(3),
      invoiceRef: "invoice-2",
      issuedOn: "2026-01-20",
    }),
  ).toBe("conflict");
});
it("reconciliação substitui uma lacuna de valor falso pela confirmação correta e preserva o cursor", async () => {
  const a = await scenario(),
    c = await a.change();
  await a.processor.dispatchEffects(a.tenantId);
  expect(await a.processor.applyBillingEvent({ ...c.invoice(2), amountCents: 12 })).toBe("gap");
  a.script.push(c.contract(1), c.invoice(2), c.payment(3));
  await a.service().reconcileAccount(a.tenantId);
  expect(await a.state()).toMatchObject({ last_sequence: 3, status: "active" });
  expect(
    (
      await q(
        "select status,amount_cents from subscription_invoices where tenant_id=$1",
        a.tenantId,
      )
    ).rows,
  ).toEqual([{ status: "paid", amount_cents: "10000" }]);
});
it("dois workers drenam um job em andamento sem repetir a submissão", async () => {
  const { startSubscriptionWorker } = await import("../src/infra/subscription-worker");
  const { tenantId } = await seed();
  function signal() {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }
  const ready = signal(),
    release = signal();
  const opts = {
    connectionString: db.urls.admin,
    logger: createLogger("silent"),
    onError: (e: Error) => {
      throw e;
    },
    clock: { now: () => new Date("2025-01-01T00:00:00Z") },
    pollingIntervalSeconds: 0.5,
    ...idlePackages,
    processAccount: async (id: string) => {
      if (id === tenantId) {
        ready.resolve();
        await release.promise;
      }
    },
  };
  const boss = new PgBoss({ connectionString: db.urls.admin });
  await boss.start();
  const workers = await Promise.all([startSubscriptionWorker(opts), startSubscriptionWorker(opts)]);
  const stopWorkers = () => Promise.all(workers.map((worker) => worker.stop()));
  let stopped: ReturnType<typeof stopWorkers> | undefined;
  try {
    const id = await boss.send("subscription-reconcile", { tenantId }, { singletonKey: tenantId });
    await ready.promise;
    expect(
      await boss.send("subscription-reconcile", { tenantId }, { singletonKey: tenantId }),
    ).toBeNull();
    stopped = stopWorkers();
    release.resolve();
    await stopped;
    expect((await q("select state from pgboss.job where id=$1", id)).rows).toEqual([
      { state: "completed" },
    ]);
  } finally {
    release.resolve();
    await (stopped ?? stopWorkers());
    await boss.stop();
  }
});

it("identidade divergente da lacuna não avança sem consultar a fonte", async () => {
  const a = await scenario(),
    c = await a.change();
  await a.processor.dispatchEffects(a.tenantId);
  expect(await a.processor.applyBillingEvent(c.invoice(2))).toBe("gap");
  expect(
    await a.processor.applyBillingEvent({ ...c.contract(1), providerEventId: "event-2" }),
  ).toBe("conflict");
  expect((await a.state()).last_sequence).toBe(0);
  a.script.push(c.contract(1), c.invoice(2));
  expect(await a.service().reconcileAccount(a.tenantId)).toMatchObject({ lastSequence: 2 });
});
it("confirmação aponta para uma assinatura existente e uma conta específica", async () => {
  const a = await scenario(),
    b = await scenario(),
    c = await a.change();
  await a.processor.dispatchEffects(a.tenantId);
  expect(await a.processor.applyBillingEvent({ ...c.contract(1), tenantId: b.tenantId })).toBe(
    "conflict",
  );
  expect(await a.processor.applyBillingEvent({ ...c.contract(1), tenantId: uuidv7() })).toBe(
    "conflict",
  );
  expect(await a.processor.applyBillingEvent({ ...c.contract(1), commandId: uuidv7() })).toBe(
    "conflict",
  );
  expect(await a.processor.applyBillingEvent({ ...c.contract(1), contractedUnits: 3 })).toBe(
    "conflict",
  );
  expect(
    await a.processor.applyBillingEvent({ ...c.contract(1), subscriptionRef: "another" }),
  ).toBe("conflict");
  expect((await a.state()).last_sequence).toBe(0);
  expect((await b.state()).last_sequence).toBe(0);
});
it("extensão libera só o teste, inclusive antes da próxima varredura", async () => {
  const a = await scenario();
  await a.processor.reconcileAccount(a.tenantId);
  expect((await a.state()).restriction_reason).toBe("trial_expired");
  const now = () => new Date("2026-01-19T12:00:00Z");
  await createTenantTrialAdmin(internal()).extend(a.tenantId, { days: 3, now }, a.userId);
  expect(
    effectiveAccount(
      await withTenant(app(), a.tenantId, (tx) => readAccount(tx, a.tenantId)),
      now(),
    ).status,
  ).toBe("active");
  await a.processor.reconcileAccount(a.tenantId);
  expect((await a.state()).status).toBe("active");
});

type Scenario = Awaited<ReturnType<typeof scenario>>;
const cancellationCommand = (a: Scenario, action: "cancel" | "reverse", cancellationId: string) =>
  billingCommand(a, action, { cancellationId });
async function billingCommand(
  a: Scenario,
  action: "cancel" | "reverse" | "regularize",
  target: { cancellationId: string } | { invoiceId: string },
) {
  const { tenantId, userId } = a;
  const id = uuidv7();
  const { version } = await a.state();
  await withTenant(app(), tenantId, async (tx) => {
    await lockAccount(tx, tenantId);
    await tx.insert(subscriptionCommands).values({
      id,
      tenantId,
      userId,
      action,
      ...target,
      expectedVersion: version,
      clientRequestId: randomUUID(),
    });
    await a.processor.registerCommandIn(
      tx,
      tenantId,
      id,
      action === "cancel" ? { reason: "price" } : undefined,
    );
  });
  await a.processor.dispatchEffects(tenantId);
  return id;
}
async function confirmed(
  a: Scenario,
  sequence: number,
  plan: "essential" | "professional" = "essential",
  downgrade = false,
) {
  const c = await a.change(plan, downgrade ? "2026-02-19" : undefined);
  await a.processor.dispatchEffects(a.tenantId);
  expect(
    await a.processor.applyBillingEvent(c.contract(sequence, downgrade ? "2026-03-19" : undefined)),
  ).toBe("applied");
  return c;
}
it("fonte contesta o pagamento retido, resposta vazia e replay local preservam a disputa após reinício", async () => {
  const a = await scenario(),
    c = await confirmed(a, 1);
  const apply = a.processor.applyBillingEvent;
  expect(await apply(c.payment(3))).toBe("gap");
  a.script.push(c.invoice(2), { ...c.payment(3), amountCents: 1 });
  expect(await a.processor.reconcileAccount(a.tenantId)).toMatchObject({ lastSequence: 2 });
  a.script.length = 0;
  expect(await a.service().reconcileAccount(a.tenantId)).toMatchObject({ lastSequence: 2 });
  expect(await a.service().applyBillingEvent(c.payment(3))).toBe("conflict");
  expect(
    (await q("select status from subscription_invoices where tenant_id=$1", a.tenantId)).rows,
  ).toEqual([{ status: "open" }]);
  a.script.push(c.payment(3));
  expect(await a.service().reconcileAccount(a.tenantId)).toMatchObject({ lastSequence: 3 });
  expect(
    (await q("select status from subscription_invoices where tenant_id=$1", a.tenantId)).rows,
  ).toEqual([{ status: "paid" }]);
});
it("reversão preserva a dívida e a renovação do contrato na próxima competência", async () => {
  const a = await scenario(),
    c = await confirmed(a, 1),
    generation = uuidv7();
  const apply = a.processor.applyBillingEvent;
  await apply(c.invoice(2));
  const cancelId = await cancellationCommand(a, "cancel", generation);
  await apply({
    ...c.base(3),
    kind: "cancelConfirmed",
    commandId: cancelId,
    cancellationId: generation,
  });
  a.advance("2026-02-08T12:00:00Z");
  const reverse = await cancellationCommand(a, "reverse", generation);
  await apply({
    ...c.base(4),
    kind: "reverseConfirmed",
    commandId: reverse,
    cancellationId: generation,
  });
  a.advance("2026-02-19T12:00:00Z");
  expect(
    await apply({
      ...c.invoice(5),
      invoiceRef: "renew",
      issuedOn: "2026-02-19",
      dueOn: "2026-02-20",
      nextBillingOn: "2026-03-19",
    }),
  ).toBe("applied");
  expect(await a.state()).toMatchObject({
    last_sequence: 5,
    status: "read_only",
    next_billing_on: "2026-03-19",
  });
  expect(
    (await q("select status from subscription_invoices where tenant_id=$1", a.tenantId)).rows,
  ).toEqual([{ status: "open" }, { status: "open" }]);
  expect(await apply({ ...c.payment(6), invoiceRef: "renew" })).toBe("applied");
  expect((await a.state()).status).toBe("read_only");
});
it("ACK válido de cancelamento ultrapassado pela reversão avança sem reabrir a geração", async () => {
  const a = await scenario(),
    c = await confirmed(a, 1),
    generation = uuidv7();
  const apply = a.processor.applyBillingEvent;
  const cancelId = await cancellationCommand(a, "cancel", generation);
  const ack = {
    ...c.base(3),
    kind: "cancelConfirmed",
    commandId: cancelId,
    cancellationId: generation,
  };
  a.advance("2026-01-20T12:00:00Z");
  const reverse = await cancellationCommand(a, "reverse", generation);
  expect(
    await apply({
      ...c.base(2),
      kind: "reverseConfirmed",
      commandId: reverse,
      cancellationId: generation,
    }),
  ).toBe("applied");
  expect(await apply({ ...ack, cancellationId: uuidv7() })).toBe("conflict");
  expect(await apply(ack)).toBe("superseded");
  expect(await apply(ack)).toBe("duplicate");
  expect(await a.state()).toMatchObject({
    last_sequence: 3,
    status: "active",
    cancellation_id: null,
    next_billing_on: "2026-02-19",
  });
  expect(await apply({ ...c.invoice(4), issuedOn: "2026-01-20" })).toBe("applied");
});
it("Essencial A, Profissional B, Essencial C: apenas C pode emitir na competência de C", async () => {
  const a = await scenario(),
    first = await confirmed(a, 1);
  await confirmed(a, 2, "professional");
  const current = await confirmed(a, 3, "essential", true);
  a.advance("2026-02-19T12:00:00Z");
  await a.processor.reconcileAccount(a.tenantId);
  const dates = { issuedOn: "2026-02-19", dueOn: "2026-02-20" };
  expect(
    await a.processor.applyBillingEvent({ ...first.invoice(4), ...dates, invoiceRef: "stale" }),
  ).toBe("superseded");
  expect(
    await a.processor.applyBillingEvent({ ...current.invoice(5), ...dates, invoiceRef: "current" }),
  ).toBe("applied");
  expect(
    (await q("select invoice_ref from subscription_invoices where tenant_id=$1", a.tenantId)).rows,
  ).toEqual([{ invoice_ref: "current" }]);
});
it.each(["recusada", "cancelada"] as const)(
  "redução %s preserva emissão do Profissional",
  async (mode) => {
    const a = await scenario(),
      p = await confirmed(a, 1, "professional");
    const scheduled = await confirmed(a, 2, "essential", true);
    expect(await a.processor.applyBillingEvent(p.invoice(3))).toBe("applied");
    let sequence = 4;
    if (mode === "recusada") {
      await q("insert into units(id,tenant_id,name) values($1,$2,'Loja')", uuidv7(), a.tenantId);
    } else {
      const generation = uuidv7();
      await cancellationCommand(a, "cancel", generation);
      const reverse = await cancellationCommand(a, "reverse", generation);
      expect(
        await a.processor.applyBillingEvent({
          ...p.base(sequence++),
          kind: "reverseConfirmed",
          commandId: reverse,
          cancellationId: generation,
        }),
      ).toBe("applied");
    }
    a.advance("2026-02-19T12:00:00Z");
    await a.processor.reconcileAccount(a.tenantId);
    expect(
      (await q("select status from subscription_commands where id=$1", scheduled.commandId)).rows,
    ).toEqual([{ status: "failed" }]);
    expect(
      await a.processor.applyBillingEvent({
        ...p.invoice(sequence),
        invoiceRef: "renew",
        issuedOn: "2026-02-19",
        dueOn: "2026-02-21",
        nextBillingOn: "2026-03-19",
      }),
    ).toBe("applied");
  },
);

it.each(["billing_submit", "billing_notice"] as const)(
  "worker retoma reserva abandonada de %s sem segunda aceitação no simulador",
  async (action) => {
    const { startSubscriptionWorker } = await import("../src/infra/subscription-worker");
    const a = await scenario();
    if (action === "billing_notice") {
      const c = await confirmed(a, 1);
      await a.processor.applyBillingEvent(c.invoice(2));
      a.advance("2026-01-21T12:00:00Z");
      await a.processor.reconcileAccount(a.tenantId);
    } else await a.change();
    const { clock, tenantId } = a;
    const logger = createLogger("silent");
    const simulator = () => createFakeBillingGateway({ appDb: app(), clock, nodeEnv: "test" });
    const original = simulator();
    const dead = () => new Promise<never>(() => {});
    const beforeCrash = createBillingService({
      appDb: app(),
      clock,
      catalog,
      logger,
      gateway: {
        ...original,
        submit: async (command) => {
          await original.submit(command);
          return dead();
        },
      },
      notify: async (notice) => {
        await original.notify(notice);
        return dead();
      },
    });
    const accepted = async () =>
      (
        await q(
          "select id from subscription_effects where tenant_id=$1 and action=$2 and completed_at is not null",
          tenantId,
          `sim_${action}`,
        )
      ).rows;
    const outcome = async () =>
      (
        await q(
          "select attempts,completed_at is not null as done from subscription_effects where tenant_id=$1 and action=$2",
          tenantId,
          action,
        )
      ).rows;
    // O processo interrompido não chega ao finish, nem registra uma falha tratada.
    await Promise.race([
      beforeCrash.dispatchEffects(tenantId),
      expect.poll(accepted, { timeout: 5000 }).toHaveLength(1),
    ]);
    const id = (await accepted())[0].id;
    const gateway = simulator();
    const resumed = createBillingService({
      appDb: app(),
      clock,
      catalog,
      logger,
      gateway,
      notify: gateway.notify,
    });
    await resumed.dispatchEffects(tenantId);
    expect(await outcome()).toEqual([{ attempts: 1, done: false }]);
    a.advance("2026-01-21T12:03:00Z");
    const worker = await startSubscriptionWorker({
      connectionString: db.urls.admin,
      logger,
      clock,
      onError: (e) => {
        throw e;
      },
      pollingIntervalSeconds: 0.5,
      ...idlePackages,
      processAccount: async (id) => {
        if (id !== tenantId) return;
        await resumed.reconcileAccount(id);
        await resumed.dispatchEffects(id);
      },
    });
    try {
      await expect.poll(outcome, { timeout: 15000 }).toEqual([{ attempts: 2, done: true }]);
      expect(await accepted()).toEqual([{ id }]);
    } finally {
      await worker.stop();
    }
  },
);

it("a emissão da competência após a virada revalida a mudança mesmo se chegar antes da varredura", async () => {
  const a = await scenario();
  await confirmed(a, 1, "professional");
  const scheduled = await confirmed(a, 2, "essential", true);
  a.advance("2026-02-19T12:00:00Z");
  expect(
    await a.processor.applyBillingEvent({
      ...scheduled.invoice(3),
      issuedOn: "2026-02-19",
      dueOn: "2026-02-20",
    }),
  ).toBe("applied");
  expect(await a.state()).toMatchObject({ plan: "essential", scheduled_change: null });
  expect(
    (await q("select plan from subscription_invoices where tenant_id=$1", a.tenantId)).rows,
  ).toEqual([{ plan: "essential" }]);
});
it("um comando e um aviso aceitos não permitem outra identidade ao reiniciar o simulador", async () => {
  const a = await scenario(),
    c = await a.change();
  await a.processor.dispatchEffects(a.tenantId);
  const gateway = createFakeBillingGateway({ appDb: app(), nodeEnv: "test", clock: a.clock });
  const notice = { id: uuidv7(), tenantId: a.tenantId, recipientId: a.userId, milestone: "D1" };
  await Promise.all([gateway.notify(notice), a.gateway.notify(notice)]);
  await expect(gateway.notify({ ...notice, recipientId: uuidv7() })).rejects.toThrow(
    "billing_identity_conflict",
  );
  await expect(
    gateway.submit({
      tenantId: a.tenantId,
      commandId: c.commandId,
      subscriptionRef: (await a.state()).subscription_ref,
      action: "changePlan",
      plan: "essential",
      billingCycle: "monthly",
      contractedUnits: 1,
      currency: "BRL",
      amountCents: 1,
      effectiveOn: "2026-01-19",
    }),
  ).rejects.toThrow("billing_identity_conflict");
  expect(
    (
      await q(
        "select action from subscription_effects where tenant_id=$1 and action like 'sim_%' order by action",
        a.tenantId,
      )
    ).rows,
  ).toEqual([{ action: "sim_billing_notice" }, { action: "sim_billing_submit" }]);
});

it("duas entregas locais divergentes mantêm a posição em disputa até a fonte resolver", async () => {
  const a = await scenario(),
    c = await confirmed(a, 1);
  const attempts = await Promise.all([
    a.processor.applyBillingEvent(c.payment(3)),
    a.service().applyBillingEvent(c.payment(3, "paymentFailed")),
  ]);
  expect(attempts.sort()).toEqual(["conflict", "gap"]);
  a.script.push(c.invoice(2));
  expect(await a.service().reconcileAccount(a.tenantId)).toMatchObject({ lastSequence: 2 });
  a.script.length = 0;
  expect(await a.service().reconcileAccount(a.tenantId)).toMatchObject({ lastSequence: 2 });
  expect(await a.service().applyBillingEvent(c.payment(3))).toBe("conflict");
  expect(
    (await q("select status from subscription_invoices where tenant_id=$1", a.tenantId)).rows,
  ).toEqual([{ status: "open" }]);
  a.script.push(c.payment(3, "paymentFailed"));
  expect(await a.service().reconcileAccount(a.tenantId)).toMatchObject({ lastSequence: 3 });
  expect(
    (await q("select status from subscription_invoices where tenant_id=$1", a.tenantId)).rows,
  ).toEqual([{ status: "open" }]);
});
it("identidade repetida em duas posições retidas exige prova da fonte para ambas", async () => {
  const a = await scenario(),
    c = await confirmed(a, 1);
  const apply = a.processor.applyBillingEvent;
  expect(await apply(c.payment(3, "paymentFailed"))).toBe("gap");
  expect(await apply({ ...c.payment(4), providerEventId: "event-3" })).toBe("conflict");
  a.script.push(c.invoice(2), c.payment(3, "paymentFailed"));
  expect(await a.service().reconcileAccount(a.tenantId)).toMatchObject({ lastSequence: 3 });
  expect(await apply(c.payment(4))).toBe("conflict");
  a.script.push(c.payment(4));
  expect(await a.service().reconcileAccount(a.tenantId)).toMatchObject({ lastSequence: 4 });
});
it.each([true, false])(
  "emissão da redução excedida não bloqueia renovação, varredura primeiro %s",
  async (cronFirst) => {
    const a = await scenario(),
      pro = await confirmed(a, 1, "professional");
    const apply = a.processor.applyBillingEvent;
    expect(await apply(pro.invoice(2))).toBe("applied");
    const reduced = await confirmed(a, 3, "essential", true);
    await q("insert into units(id,tenant_id,name) values($1,$2,'Loja')", uuidv7(), a.tenantId);
    a.advance("2026-02-19T12:00:00Z");
    if (cronFirst) await a.processor.reconcileAccount(a.tenantId);
    const dates = { issuedOn: "2026-02-19", dueOn: "2026-02-21", nextBillingOn: "2026-03-19" };
    const discarded = { ...reduced.invoice(4), ...dates, invoiceRef: "discarded" };
    expect(await apply(discarded)).toBe("superseded");
    expect(await apply(discarded)).toBe("duplicate");
    if (!cronFirst) await a.processor.reconcileAccount(a.tenantId);
    expect(await apply({ ...pro.invoice(5), ...dates, invoiceRef: "renew" })).toBe("applied");
    expect(await a.state()).toMatchObject({
      last_sequence: 5,
      scheduled_change: null,
      next_billing_on: "2026-03-19",
      plan: "professional",
    });
    expect(
      (
        await q(
          "select invoice_ref from subscription_invoices where tenant_id=$1 order by invoice_ref",
          a.tenantId,
        )
      ).rows,
    ).toEqual([{ invoice_ref: "invoice-1" }, { invoice_ref: "renew" }]);
  },
);
it("emissão superada em cancelamento não ocupa a obrigação da primeira fatura após reversão", async () => {
  const a = await scenario(),
    c = await confirmed(a, 1),
    generation = uuidv7();
  const apply = a.processor.applyBillingEvent;
  const cancel = await cancellationCommand(a, "cancel", generation);
  await apply({
    ...c.base(2),
    kind: "cancelConfirmed",
    commandId: cancel,
    cancellationId: generation,
  });
  expect(await apply(c.invoice(3))).toBe("superseded");
  expect(await apply(c.invoice(3))).toBe("duplicate");
  const reverse = await cancellationCommand(a, "reverse", generation);
  expect(
    await apply({
      ...c.base(4),
      kind: "reverseConfirmed",
      commandId: reverse,
      cancellationId: generation,
    }),
  ).toBe("applied");
  expect(await apply({ ...c.invoice(5), invoiceRef: "current" })).toBe("applied");
  expect(await apply(c.payment(6))).toBe("conflict");
  expect(await apply({ ...c.payment(6), invoiceRef: "current" })).toBe("applied");
  expect(
    (await q("select status from subscription_invoices where tenant_id=$1", a.tenantId)).rows,
  ).toEqual([{ status: "paid" }]);
});
it("esgotamento do efeito em pg-boss vai à DLQ e não cria sétima submissão após reinício", async () => {
  const { startSubscriptionWorker } = await import("../src/infra/subscription-worker");
  const a = await scenario();
  await a.change();
  const { clock, tenantId } = a;
  const logs: string[] = [];
  const logger = createLogger("warn", { write: (s) => logs.push(s) });
  let attempts = 0;
  const worker = () => {
    const service = createBillingService({
      appDb: app(),
      clock,
      catalog,
      logger,
      notify: a.gateway.notify,
      gateway: {
        ...a.gateway,
        submit: async () => {
          attempts++;
          throw new Error("conteúdo-privado");
        },
      },
    });
    return startSubscriptionWorker({
      connectionString: db.urls.admin,
      logger,
      clock,
      onError: (e) => {
        throw e;
      },
      queueConfig: { retryLimit: 5, retryDelay: 0, retryBackoff: false, expireInSeconds: 20 },
      pollingIntervalSeconds: 0.5,
      ...idlePackages,
      processAccount: async (id) => {
        if (id === tenantId) await service.dispatchEffects(id);
      },
    });
  };
  const first = await worker();
  try {
    await expect
      .poll(
        async () =>
          (
            await q(
              "select 1 from pgboss.job where name='subscription-reconcile-dlq' and data->>'tenantId'=$1",
              tenantId,
            )
          ).rows.length,
        { timeout: 20000 },
      )
      .toBe(1);
    expect(attempts).toBe(6);
  } finally {
    await first.stop();
  }
  const restarted = await worker();
  try {
    await expect
      .poll(
        async () =>
          (
            await q(
              "select 1 from pgboss.job where name='subscription-reconcile' and data->>'tenantId'=$1 and state='completed'",
              tenantId,
            )
          ).rows.length,
        { timeout: 15000 },
      )
      .toBe(1);
    expect(attempts).toBe(6);
    expect(
      (
        await q(
          "select attempts,completed_at is not null as done from subscription_effects where tenant_id=$1 and action='billing_submit'",
          tenantId,
        )
      ).rows,
    ).toEqual([{ attempts: 6, done: true }]);
    expect(
      (
        await q(
          "select action from subscription_effects where tenant_id=$1 and action in ('billing_exhausted','sim_billing_submit')",
          tenantId,
        )
      ).rows,
    ).toEqual([{ action: "billing_exhausted" }]);
    expect(logs.join("")).toContain("billing_effect_exhausted");
    expect(logs.join("")).not.toContain("conteúdo-privado");
  } finally {
    await restarted.stop();
  }
});
it("última reserva abandonada expira sem nova chamada ao adaptador", async () => {
  const a = await scenario();
  await a.change();
  await q(
    "update subscription_effects set attempts=6,due_at='2026-01-19T12:02:00Z' where tenant_id=$1 and action='billing_submit'",
    a.tenantId,
  );
  a.advance("2026-01-19T12:03:00Z");
  await expect(a.service().dispatchEffects(a.tenantId)).rejects.toThrow("billing_effect_exhausted");
  await a.service().dispatchEffects(a.tenantId);
  expect(
    (
      await q(
        "select action from subscription_effects where tenant_id=$1 and action in ('billing_exhausted','sim_billing_submit')",
        a.tenantId,
      )
    ).rows,
  ).toEqual([{ action: "billing_exhausted" }]);
});

it.each([
  { sequence: 3, providerEventId: "event-1" },
  { sequence: 1, providerEventId: "event-3" },
])(
  "colisão entre aplicado e retido mantém a disputa da posição futura ($sequence, $providerEventId)",
  async (collision) => {
    const a = await scenario();
    const c = await confirmed(a, 1);
    const apply = a.processor.applyBillingEvent;
    expect(await apply(c.payment(3))).toBe("gap");
    expect(await apply(c.contract(1))).toBe("duplicate");
    expect(await apply({ ...c.payment(3), ...collision })).toBe("conflict");
    a.script.push(c.invoice(2));
    expect(await a.service().reconcileAccount(a.tenantId)).toMatchObject({ lastSequence: 2 });
    a.script.length = 0;
    const restarted = a.service();
    expect(await restarted.reconcileAccount(a.tenantId)).toMatchObject({ lastSequence: 2 });
    expect(await restarted.applyBillingEvent(c.payment(3))).toBe("conflict");
    const invoices = async () =>
      (await q("select status from subscription_invoices where tenant_id=$1", a.tenantId)).rows;
    expect(await invoices()).toEqual([{ status: "open" }]);
    a.script.push(c.payment(3));
    expect(await restarted.reconcileAccount(a.tenantId)).toMatchObject({ lastSequence: 3 });
    expect(await invoices()).toEqual([{ status: "paid" }]);
  },
);

it.each([true, false])(
  "ACK antigo não autoriza reversão retroativa da segunda geração, cancelamento confirmado %s",
  async (confirmedCancel) => {
    const a = await scenario();
    const c = await confirmed(a, 1);
    const first = uuidv7(),
      second = uuidv7();
    const apply = a.processor.applyBillingEvent;
    const cancel1 = await cancellationCommand(a, "cancel", first);
    const oldAck = {
      ...c.base(confirmedCancel ? 4 : 3),
      kind: "cancelConfirmed",
      commandId: cancel1,
      cancellationId: first,
    };
    a.advance("2026-01-20T12:00:00Z");
    const reverse1 = await cancellationCommand(a, "reverse", first);
    expect(
      await apply({
        ...c.base(2),
        kind: "reverseConfirmed",
        commandId: reverse1,
        cancellationId: first,
      }),
    ).toBe("applied");
    a.advance("2026-01-22T12:00:00Z");
    const cancel2 = await cancellationCommand(a, "cancel", second);
    if (confirmedCancel) {
      a.advance("2026-01-23T12:00:00Z");
      expect(
        await apply({
          ...c.base(3),
          kind: "cancelConfirmed",
          commandId: cancel2,
          cancellationId: second,
        }),
      ).toBe("applied");
    }
    expect(await apply(oldAck)).toBe("superseded");
    expect(await apply(oldAck)).toBe("duplicate");
    a.advance("2026-01-24T12:00:00Z");
    const reverse2 = await cancellationCommand(a, "reverse", second);
    const current = {
      ...c.base(oldAck.sequence + 1),
      kind: "reverseConfirmed",
      commandId: reverse2,
      cancellationId: second,
    };
    const membershipId = (
      await q("select id from memberships where tenant_id=$1 and user_id=$2", a.tenantId, a.userId)
    ).rows[0].id;
    const authorize = () =>
      withTenant(app(), a.tenantId, (tx) =>
        assertWritableIn(
          tx,
          a.tenantId,
          { kind: "panel", membershipId, userId: a.userId, unitId: "all" },
          "business_write",
          a.clock,
        ),
      );
    const backdated = confirmedCancel ? "2026-01-22T18:00:00Z" : "2026-01-21T18:00:00Z";
    expect(await a.service().applyBillingEvent({ ...current, occurredAt: backdated })).toBe(
      "conflict",
    );
    expect(await a.state()).toMatchObject({
      status: "canceled",
      cancellation_id: second,
      last_sequence: oldAck.sequence,
      canceled_at: new Date("2026-01-22T12:00:00Z"),
    });
    await expect(authorize()).rejects.toMatchObject({ reason: "canceled" });
    expect(await apply(current)).toBe("applied");
    expect(await a.state()).toMatchObject({
      status: "active",
      cancellation_id: null,
      last_sequence: current.sequence,
    });
    await expect(authorize()).resolves.toBeUndefined();
  },
);

it.each([
  { reverse: false, malformed: false },
  { reverse: true, malformed: false },
  { reverse: false, malformed: true },
  { reverse: true, malformed: true },
])(
  "lote remoto divergente preserva identidades e exige prova separada das posições 3 e 4 (invertido $reverse, inválido $malformed)",
  async ({ reverse, malformed }) => {
    const a = await scenario();
    const c = await confirmed(a, 1);
    const held = c.payment(3);
    expect(await a.processor.applyBillingEvent(held)).toBe("gap");
    const batch: BillingEvent[] = [
      c.invoice(2),
      {
        ...c.payment(4),
        providerEventId: held.providerEventId,
        amountCents: malformed ? -1 : 10000,
      },
      { ...c.payment(4, "paymentFailed"), providerEventId: c.contract(1).providerEventId },
    ];
    // Entregar o lote bruto na ordem indicada, sem a ordenação prévia do simulador.
    const source = a.service({
      ...a.gateway,
      reconcile: async () => (reverse ? batch.reverse() : batch),
    });
    expect(await source.reconcileAccount(a.tenantId)).toMatchObject({ lastSequence: 2 });
    const restarted = a.service();
    expect(await restarted.reconcileAccount(a.tenantId)).toMatchObject({ lastSequence: 2 });
    const invoices = async () =>
      (
        await q(
          "select id, status, amount_cents from subscription_invoices where tenant_id=$1",
          a.tenantId,
        )
      ).rows;
    const rows = await invoices();
    expect(rows).toEqual([{ id: expect.any(String), status: "open", amount_cents: "10000" }]);
    expect(await restarted.applyBillingEvent(held)).toBe("conflict");
    const failed = c.payment(3, "paymentFailed");
    a.script.push(failed, failed);
    expect(await a.service().reconcileAccount(a.tenantId)).toMatchObject({ lastSequence: 3 });
    expect(await restarted.applyBillingEvent(held)).toBe("conflict");
    expect(await restarted.applyBillingEvent(c.payment(4))).toBe("conflict");
    expect(await invoices()).toEqual(rows);
    a.script.push(c.payment(4));
    expect(await a.service().reconcileAccount(a.tenantId)).toMatchObject({ lastSequence: 4 });
    expect(await restarted.applyBillingEvent(failed)).toBe("duplicate");
    expect(await invoices()).toEqual([{ ...rows[0], status: "paid" }]);
  },
);

// A dívida atravessa a reversão (RF37.Obs5), então a quitação dela também atravessa (RF37.R3).
it.each(["cobrança original", "regularização pedida antes do cancelamento"] as const)(
  "pagamento confirmado depois da reversão quita a fatura anterior e reabre: %s",
  async (source) => {
    const a = await scenario(),
      c = await confirmed(a, 1),
      generation = uuidv7();
    const apply = a.processor.applyBillingEvent;
    const invoices = async () =>
      (await q("select status from subscription_invoices where tenant_id=$1", a.tenantId)).rows;
    expect(await apply(c.invoice(2))).toBe("applied");
    let commandId = c.commandId;
    if (source !== "cobrança original") {
      const [invoice] = (
        await q("select id from subscription_invoices where tenant_id=$1", a.tenantId)
      ).rows;
      commandId = await billingCommand(a, "regularize", { invoiceId: invoice.id });
    }
    await cancellationCommand(a, "cancel", generation);
    a.advance("2026-02-02T12:00:00Z");
    const reverse = await cancellationCommand(a, "reverse", generation);
    expect(
      await apply({
        ...c.base(3),
        kind: "reverseConfirmed",
        commandId: reverse,
        cancellationId: generation,
      }),
    ).toBe("applied");
    expect(await a.state()).toMatchObject({ status: "read_only", restriction_reason: "overdue" });
    expect(await apply({ ...c.payment(4), commandId, amountCents: 1 })).toBe("conflict");
    expect(await apply({ ...c.payment(4), commandId })).toBe("applied");
    expect(await apply({ ...c.payment(4), commandId })).toBe("duplicate");
    expect(await invoices()).toEqual([{ status: "paid" }]);
    expect(await a.state()).toMatchObject({ status: "active", last_sequence: 4 });
  },
);

/** Catálogo publicado depois da contratação, com outro preço. */
const repriced = (): PlanCatalog => {
  const prices = { monthly: { firstUnitCents: 15000, additionalUnitCents: 9000 } };
  return {
    ...catalog,
    version: "synthetic-2",
    plans: {
      ...catalog.plans,
      essential: { ...terms, prices },
      professional: { ...terms, rank: 2, queriesPerMonth: 1000, prices },
    },
  };
};
it("catálogo novo não recusa a renovação nem o pagamento de quem já contratou", async () => {
  const a = await scenario(),
    c = await confirmed(a, 1);
  a.advance("2026-02-19T12:00:00Z");
  const { applyBillingEvent: apply } = a.service(a.gateway, repriced());
  const renewal = {
    ...c.invoice(2),
    invoiceRef: "renew",
    issuedOn: "2026-02-19",
    dueOn: "2026-02-20",
    nextBillingOn: "2026-03-19",
  };
  // O valor é o aceito na contratação, não o do catálogo de hoje.
  expect(await apply({ ...renewal, amountCents: 15000 })).toBe("conflict");
  expect(await apply(renewal)).toBe("applied");
  a.advance("2026-02-28T12:00:00Z");
  await a.service(a.gateway, repriced()).reconcileAccount(a.tenantId);
  expect((await a.state()).status).toBe("read_only");
  expect(await apply({ ...c.payment(3), invoiceRef: "renew" })).toBe("applied");
  expect(await a.state()).toMatchObject({ status: "active", next_billing_on: "2026-03-19" });
});
it("catálogo novo entre o pedido e a confirmação mantém a contratação aceita, sem aceitar pedido novo", async () => {
  const a = await scenario();
  const c = await a.change();
  const current = a.service(a.gateway, repriced());
  await current.dispatchEffects(a.tenantId);
  expect(await current.applyBillingEvent(c.contract(1))).toBe("applied");
  expect(await a.state()).toMatchObject({ status: "active", plan: "essential" });
  // Um pedido novo com a cotação do catálogo antigo continua recusado.
  const upgrade = await a.change("professional", undefined, current).catch((e: Error) => e.message);
  expect(upgrade).toBe("invalid_quote");
});
it.each([
  ["cabe", "essential"],
  ["não cabe mais", "professional"],
] as const)(
  "redução agendada antes do catálogo novo é decidida na virada: %s",
  async (fit, plan) => {
    const a = await scenario();
    await confirmed(a, 1, "professional");
    await confirmed(a, 2, "essential", true);
    if (fit !== "cabe")
      await q("insert into units(id,tenant_id,name) values($1,$2,'Loja')", uuidv7(), a.tenantId);
    a.advance("2026-02-19T12:00:00Z");
    await a.service(a.gateway, repriced()).reconcileAccount(a.tenantId);
    expect(await a.state()).toMatchObject({ plan, scheduled_change: null });
  },
);
// A renovação pode ser emitida entre o pedido e a confirmação da redução. O ciclo já cobrado
// continua com os direitos dele, e a redução espera a próxima virada (RF37, Alteração).
it.each([
  ["antes da virada", "2026-02-10T12:00:00Z", catalog],
  ["no dia da virada", "2026-02-19T12:00:00Z", catalog],
  ["no dia da virada, com catálogo novo", "2026-02-19T12:00:00Z", repriced()],
  ["depois da virada atrasada", "2026-02-22T12:00:00Z", catalog],
] as const)(
  "redução pedida %s e confirmada depois da renovação vale no ciclo seguinte",
  async (_when, askedAt, published) => {
    const a = await scenario(),
      p = await confirmed(a, 1, "professional");
    a.advance(askedAt);
    const reduction = await a.change("essential", "2026-02-19");
    a.advance("2026-02-22T13:00:00Z");
    const { applyBillingEvent: apply, reconcileAccount } = a.service(a.gateway, published);
    expect(
      await apply({
        ...p.invoice(2),
        occurredAt: a.clock.now().toISOString(),
        issuedOn: "2026-02-19",
        dueOn: "2026-02-25",
        nextBillingOn: "2026-03-19",
      }),
    ).toBe("applied");
    const confirmation = {
      ...reduction.contract(3, "2026-03-19"),
      occurredAt: a.clock.now().toISOString(),
    };
    expect(await apply(confirmation)).toBe("applied");
    expect(await apply(confirmation)).toBe("duplicate");
    expect(await a.state()).toMatchObject({
      plan: "professional",
      next_billing_on: "2026-03-19",
      scheduled_change: { effectiveOn: "2026-03-19" },
    });
    a.advance("2026-03-18T12:00:00Z");
    await reconcileAccount(a.tenantId);
    expect((await a.state()).plan).toBe("professional");
    a.advance("2026-03-19T12:00:00Z");
    await reconcileAccount(a.tenantId);
    expect(await a.state()).toMatchObject({ plan: "essential", scheduled_change: null });
    // A primeira cobrança do plano reduzido abre o ciclo dele.
    expect(
      await apply({
        ...reduction.invoice(4),
        occurredAt: a.clock.now().toISOString(),
        invoiceRef: "reduced",
        issuedOn: "2026-03-19",
        dueOn: "2026-03-25",
        nextBillingOn: "2026-04-19",
      }),
    ).toBe("applied");
    expect((await a.state()).next_billing_on).toBe("2026-04-19");
  },
);
it.each([
  ["com a renovação no meio", true],
  ["sem renovação", false],
] as const)("elevação pedida no dia da virada continua imediata: %s", async (_when, renewed) => {
  const a = await scenario(),
    c = await confirmed(a, 1);
  a.advance("2026-02-19T12:00:00Z");
  const upgrade = await a.change("professional");
  const apply = a.processor.applyBillingEvent;
  if (renewed)
    expect(
      await apply({
        ...c.invoice(2),
        occurredAt: a.clock.now().toISOString(),
        issuedOn: "2026-02-19",
        dueOn: "2026-02-25",
        nextBillingOn: "2026-03-19",
      }),
    ).toBe("applied");
  expect(await apply(upgrade.contract(renewed ? 3 : 2, "2026-03-19"))).toBe("applied");
  expect(await a.state()).toMatchObject({
    plan: "professional",
    next_billing_on: "2026-03-19",
    scheduled_change: null,
  });
});
it("quem perde a elegibilidade de fundador depois de contratar continua sendo cobrado", async () => {
  const a = await scenario();
  const founder: PlanCatalog = {
    ...catalog,
    plans: { ...catalog.plans, founder: terms },
  };
  await q("update subscriptions set founder_eligible=true where tenant_id=$1", a.tenantId);
  const service = a.service(a.gateway, founder);
  const c = await a.change("founder", undefined, service);
  expect(await service.applyBillingEvent(c.contract(1))).toBe("applied");
  await q("update subscriptions set founder_eligible=false where tenant_id=$1", a.tenantId);
  expect(await service.applyBillingEvent(c.invoice(2))).toBe("applied");
});

it("o comando do dono acorda a fila depois do commit, mesmo com a empresa em processamento", async () => {
  const { startSubscriptionWorker } = await import("../src/infra/subscription-worker");
  const a = await scenario();
  // Vencida no relógio do teste, para a varredura da partida alcançar a empresa.
  await q("update subscriptions set reconcile_at='2026-01-02' where tenant_id=$1", a.tenantId);
  const onError = (error: Error) => {
    throw error;
  };
  const logger = createLogger("silent");
  const queue = await createPgBossQueue(db.urls.admin, onError);
  const wake = createWakeBilling({ queue, logger });
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const runs: string[] = [];
  const submitted: string[] = [];
  const service = a.service({
    ...a.gateway,
    submit: async (command) => {
      submitted.push(command.commandId);
      return a.gateway.submit(command);
    },
  });
  const worker = await startSubscriptionWorker({
    connectionString: db.urls.admin,
    logger,
    clock: a.clock,
    onError,
    pollingIntervalSeconds: 0.5,
    ...idlePackages,
    processAccount: async (id) => {
      if (id !== a.tenantId) return;
      runs.push(id);
      // A varredura da partida pega a empresa antes do comando e ainda não terminou.
      if (runs.length === 1) return held;
      await service.reconcileAccount(id);
      await service.dispatchEffects(id);
    },
  });
  try {
    await expect.poll(() => runs.length, { timeout: 15000 }).toBe(1);
    const c = await a.change();
    await wake(a.tenantId, c.commandId);
    release();
    await expect.poll(() => submitted, { timeout: 15000 }).toEqual([c.commandId]);
  } finally {
    release();
    await worker.stop();
    await queue.stop();
  }
});
it("fila fora do ar não derruba o comando já gravado: avisa, e a varredura retoma", async () => {
  const lines: string[] = [];
  const wake = createWakeBilling({
    queue: {
      enqueue: async () => {
        throw new Error("conteúdo-privado");
      },
    },
    logger: createLogger("warn", { write: (line) => lines.push(line) }),
  });
  await expect(wake(uuidv7(), uuidv7())).resolves.toBeUndefined();
  expect(lines.join("")).toContain("subscription_wake_failed");
  expect(lines.join("")).not.toContain("conteúdo-privado");
});
