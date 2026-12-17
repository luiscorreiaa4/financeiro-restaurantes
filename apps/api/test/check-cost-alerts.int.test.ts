import type { EmailSender } from "@app/core";
import {
  createDatabase,
  createInboundProcessingRepo,
  createInboundSenderRepo,
  createInternalAlertStore,
  createMonthCostStore,
  createPool,
  createTenantLimitsStore,
  seedDevData,
  seedSystemCategories,
  uuidv7,
} from "@app/db";
import { startTestDatabase, type TestDatabase } from "@app/db/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createMemoryEmailSender } from "../src/infra/email/memory-email-sender";
import { createLogger } from "../src/infra/logger";
import { createProcessInbound } from "../src/modules/inbound/process-inbound";
import {
  createCheckCostAlerts,
  createCostAlertHook,
  createTenantName,
} from "../src/modules/internal/check-cost-alerts";
import { createLimitsFor } from "../src/modules/internal/effective-limits-for";

/** Alerta de custo de IA para a equipe (F10a, RF21.R4, RNF08.CA03): banco e papéis reais. */
let db: TestDatabase;
let appPool: ReturnType<typeof createPool>;
let ingestPool: ReturnType<typeof createPool>;

const DEMO = "0190a000-0000-7000-8000-000000000001";
const NOW = new Date("2026-03-15T12:00:00Z");
const IN_MONTH = "2026-03-10T12:00:00Z";
const STAFF = ["equipe@produto.com.br", "outra@produto.com.br"];
const SECRET_TEXT = "paguei 350 reais pro seu Zé do peixe";

beforeAll(async () => {
  db = await startTestDatabase();
  await seedSystemCategories(createDatabase(db.admin));
  await seedDevData(createDatabase(db.admin), "test");
  appPool = createPool(db.urls.app);
  ingestPool = createPool(db.urls.ingest);
});

afterAll(async () => {
  await Promise.all([appPool?.end(), ingestPool?.end()]);
  await db?.stop();
});

beforeEach(async () => {
  await db.admin.query(
    "truncate internal_alerts, ai_usage, inbound_messages, tenant_limit_overrides cascade",
  );
});

const spend = (costUsdMicros: number) =>
  db.admin.query(
    `insert into ai_usage (id, tenant_id, provider, model, cost_usd_micros, created_at)
     values ($1, $2, 'anthropic', 'modelo', $3, $4)`,
    [uuidv7(), DEMO, costUsdMicros, IN_MONTH],
  );

async function insertMessage(tenantId: string | null, status = "received"): Promise<string> {
  const id = uuidv7();
  await db.admin.query(
    `insert into inbound_messages (id, tenant_id, wa_message_id, wa_id, type, text, raw, status, received_at)
     values ($1, $2, $3, '551187654321', 'text', $4, '{}', $5, $6)`,
    [id, tenantId, `wamid.${id}`, SECRET_TEXT, status, IN_MONTH],
  );
  return id;
}

const alertRows = async () =>
  (
    await db.admin.query<{
      tenant_id: string;
      kind: string;
      month: string;
      value_usd_micros: string;
      threshold_usd_micros: string;
    }>(
      `select tenant_id, kind, month::text, value_usd_micros, threshold_usd_micros
       from internal_alerts order by kind`,
    )
  ).rows;

const demoName = async () =>
  (await db.admin.query<{ name: string }>("select name from tenants where id = $1", [DEMO])).rows[0]
    ?.name;

function setup(options: { staff?: string[]; email?: EmailSender } = {}) {
  const appDb = createDatabase(appPool);
  const memory = createMemoryEmailSender();
  const check = createCheckCostAlerts({
    monthCost: createMonthCostStore(appDb),
    alerts: createInternalAlertStore(appDb),
    email: options.email ?? memory,
    staffEmails: new Set(options.staff ?? STAFF),
    tenantName: createTenantName(appDb),
    limitsFor: createLimitsFor(createTenantLimitsStore(appDb)),
    now: () => NOW,
  });
  const hook = createCostAlertHook({ ingestDb: createDatabase(ingestPool), check });
  return { memory, check, hook };
}

/** O worker inteiro, com um roteamento que só atribui o remetente (como o real faz). */
function processing(hook: ReturnType<typeof setup>["hook"]) {
  const ingestDb = createDatabase(ingestPool);
  const lines: string[] = [];
  const senderRepo = createInboundSenderRepo(ingestDb);
  const processInbound = createProcessInbound({
    repo: createInboundProcessingRepo(ingestDb),
    route: async (message) => {
      const { rows } = await db.admin.query<{ user_id: string }>(
        "select user_id from memberships where tenant_id = $1 limit 1",
        [DEMO],
      );
      await senderRepo.assignSender(message.id, {
        tenantId: DEMO,
        userId: rows[0]?.user_id ?? "",
      });
    },
    logger: createLogger("info", { write: (line) => lines.push(line) }),
    afterProcessed: hook,
  });
  const run = (id: string) =>
    processInbound(
      { inboundMessageId: id, waMessageId: `wamid.${id}` },
      { retryCount: 0, retryLimit: 5 },
    );
  return { run, lines };
}

/** Limites próprios da empresa (F10b, C11), como a equipe grava; `null` usa o padrão. */
async function setOverrides(
  tenantId: string,
  o: { monthly?: number | null; perMessage?: number | null; queries?: number | null },
) {
  const { rows } = await db.admin.query<{ user_id: string }>(
    "select user_id from memberships where tenant_id = $1 limit 1",
    [tenantId],
  );
  await db.admin.query(
    `insert into tenant_limit_overrides
       (id, tenant_id, ai_cost_limit_usd_micros, cost_per_message_ref_usd_micros,
        whatsapp_queries_per_month, updated_by)
     values ($1, $2, $3, $4, $5, $6)`,
    [
      uuidv7(),
      tenantId,
      o.monthly ?? null,
      o.perMessage ?? null,
      o.queries ?? null,
      rows[0]?.user_id,
    ],
  );
}

describe("limites próprios no alerta (F10b, C11)", () => {
  it("limite próprio de US$ 2 dispara o alerta com US$ 3 de custo, com o limite da empresa no aviso", async () => {
    await setOverrides(DEMO, { monthly: 2_000_000 });
    await spend(3_000_000);
    const { memory, hook } = setup();

    await hook({ id: await insertMessage(DEMO, "processed") });

    expect(await alertRows()).toEqual([
      {
        tenant_id: DEMO,
        kind: "monthly_cost",
        month: "2026-03-01",
        value_usd_micros: "3000000",
        threshold_usd_micros: "2000000",
      },
    ]);
    expect(memory.sentInternalAlerts).toHaveLength(1);
  });

  it("os mesmos US$ 3 sem limite próprio não disparam (padrão de US$ 5)", async () => {
    await spend(3_000_000);
    const { memory, check } = setup();

    await check(DEMO);

    expect(await alertRows()).toEqual([]);
    expect(memory.sentInternalAlerts).toEqual([]);
  });

  it("limite próprio maior que o padrão evita o alerta que o padrão dispararia", async () => {
    await setOverrides(DEMO, { monthly: 10_000_000 });
    await spend(6_000_000);
    const { check } = setup();

    await check(DEMO);

    expect(await alertRows()).toEqual([]);
  });

  it("referência própria por mensagem vale (mínimo de 30 mensagens segue o padrão)", async () => {
    await setOverrides(DEMO, { perMessage: 10_000 });
    await spend(360_000); // 30 mensagens × US$ 0,012: abaixo do padrão, acima do próprio
    for (let i = 0; i < 29; i += 1) await insertMessage(DEMO, "processed");
    const { hook } = setup();

    await hook({ id: await insertMessage(DEMO, "processed") });

    expect(await alertRows()).toMatchObject([
      { kind: "cost_per_message", value_usd_micros: "12000", threshold_usd_micros: "10000" },
    ]);
  });

  it("o limite de uma empresa não vale para a outra", async () => {
    const other = (
      await db.admin.query<{ id: string }>("select id from tenants where id <> $1 limit 1", [DEMO])
    ).rows[0]?.id;
    if (other === undefined) throw new Error("o seed precisa de uma segunda empresa");
    await setOverrides(other, { monthly: 1 });
    await spend(3_000_000);
    const { check } = setup();

    await check(DEMO);

    expect(await alertRows()).toEqual([]);
  });
});

describe("alerta de custo de IA", () => {
  it("custo do mês acima de US$ 5 grava o alerta e avisa a equipe uma vez (CA03)", async () => {
    await spend(5_200_000);
    const { memory, hook } = setup();
    const { run } = processing(hook);

    expect(await run(await insertMessage(null))).toBe("processed");

    expect(await alertRows()).toEqual([
      {
        tenant_id: DEMO,
        kind: "monthly_cost",
        month: "2026-03-01",
        value_usd_micros: "5200000",
        threshold_usd_micros: "5000000",
      },
    ]);
    expect(memory.sentInternalAlerts).toEqual([
      {
        to: STAFF,
        alert: {
          tenantName: await demoName(),
          kind: "monthly_cost",
          month: "2026-03",
          valueUsdMicros: 5_200_000,
          thresholdUsdMicros: 5_000_000,
        },
      },
    ]);
    // Nem o texto da mensagem nem o telefone vão no e-mail (RF38.R2).
    const mail = JSON.stringify(memory.sentInternalAlerts);
    expect(mail).not.toContain(SECRET_TEXT);
    expect(mail).not.toContain("551187654321");

    expect(await run(await insertMessage(null))).toBe("processed");
    expect(await alertRows()).toHaveLength(1);
    expect(memory.sentInternalAlerts).toHaveLength(1);
  });

  it("dentro do limite não grava nem avisa", async () => {
    await spend(5_000_000);
    const { memory, check } = setup();

    await check(DEMO);

    expect(await alertRows()).toEqual([]);
    expect(memory.sentInternalAlerts).toEqual([]);
  });

  it("a média por mensagem conta a mensagem que acabou de ser processada", async () => {
    // 30 mensagens × US$ 0,016; antes de marcar a atual seriam 29, abaixo do mínimo.
    await spend(480_000);
    for (let i = 0; i < 29; i += 1) await insertMessage(DEMO, "processed");
    const { memory, hook } = setup();

    expect(await processing(hook).run(await insertMessage(null))).toBe("processed");

    expect(await alertRows()).toMatchObject([
      { kind: "cost_per_message", value_usd_micros: "16000" },
    ]);
    expect(memory.sentInternalAlerts).toHaveLength(1);
  });

  it("dois ganchos ao mesmo tempo gravam uma linha e mandam um e-mail", async () => {
    await spend(5_200_000);
    const first = await insertMessage(DEMO, "processed");
    const second = await insertMessage(DEMO, "processed");
    const { memory, hook } = setup();

    await Promise.all([hook({ id: first }), hook({ id: second })]);

    expect(await alertRows()).toHaveLength(1);
    expect(memory.sentInternalAlerts).toHaveLength(1);
  });

  it("mensagem sem empresa não dispara a verificação", async () => {
    await spend(5_200_000);
    const { memory, hook } = setup();

    await hook({ id: await insertMessage(null, "processed") });

    expect(await alertRows()).toEqual([]);
    expect(memory.sentInternalAlerts).toEqual([]);
  });

  it("sem ninguém na lista da equipe, grava o alerta e não manda e-mail", async () => {
    await spend(5_200_000);
    const { memory, check } = setup({ staff: [] });

    await check(DEMO);

    expect(await alertRows()).toHaveLength(1);
    expect(memory.sentInternalAlerts).toEqual([]);
  });

  it("falha no e-mail mantém o alerta gravado e não falha a mensagem", async () => {
    await spend(5_200_000);
    const memory = createMemoryEmailSender();
    const { hook } = setup({
      email: {
        ...memory,
        sendInternalAlert: async () => {
          throw new Error(`smtp recusou ${STAFF[0]}`);
        },
      },
    });
    const { run, lines } = processing(hook);

    expect(await run(await insertMessage(null))).toBe("processed");

    expect(await alertRows()).toHaveLength(1);
    const log = lines.join("\n");
    expect(log).toContain("alerta de custo falhou");
    expect(log).not.toContain("smtp recusou");
    expect(log).not.toContain(STAFF[0]);
  });
});
