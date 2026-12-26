import {
  internalAccountDetailSchema,
  internalAccountListSchema,
  internalAlertListSchema,
  internalHealthSchema,
  internalUsageSchema,
} from "@app/core/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase } from "../src/client";
import { InvalidCursorError } from "../src/entry-reader";
import { createInternalAuditStore } from "../src/internal-audit-store";
import { createInternalReader, INTERNAL_HEALTH_FAILURES_MAX } from "../src/internal-reader";
import { uuidv7 } from "../src/uuid";
import { startTestDatabase, type TestDatabase } from "./database";
import { createTenant, type TenantFixture } from "./fixtures";

/** Mês corrente para o marcador de alerta. */
const NOW = new Date("2026-03-15T12:00:00Z");

let db: TestDatabase;
let reader: ReturnType<typeof createInternalReader>;
/** Cantina: dono com final 1234, com custo, mensagens e alerta em março. */
let a: TenantFixture;
let b: TenantFixture;
/** Empresa sem unidade, pessoa, mensagem nem lançamento. */
const emptyId = uuidv7();

const run = (sql: string, params: unknown[] = []) => db.admin.query(sql, params);

async function addMessage(
  f: TenantFixture | null,
  m: { status: string; receivedAt: string; updatedAt?: string; error?: string; type?: string },
): Promise<string> {
  const id = uuidv7();
  await run(
    `insert into inbound_messages
       (id, tenant_id, wa_message_id, type, text, raw, status, error, received_at, updated_at)
     values ($1, $2, $3, $4, 'texto secreto do cliente', '{}', $5, $6, $7, $8)`,
    [
      id,
      f?.tenantId ?? null,
      `wamid.${id}`,
      m.type ?? "text",
      m.status,
      m.error ?? null,
      m.receivedAt,
      m.updatedAt ?? m.receivedAt,
    ],
  );
  return id;
}

async function addUsage(f: TenantFixture, provider: string, micros: number, at: string) {
  await run(
    `insert into ai_usage (id, tenant_id, provider, model, cost_usd_micros, created_at)
     values ($1, $2, $3, 'modelo', $4, $5)`,
    [uuidv7(), f.tenantId, provider, micros, at],
  );
}

async function addQuery(f: TenantFixture, at: string) {
  const messageId = await addMessage(f, { status: "received", receivedAt: "2025-01-10T12:00:00Z" });
  await run("update inbound_messages set status = 'processed' where id = $1", [messageId]);
  await run(
    `insert into whatsapp_queries (id, tenant_id, user_id, inbound_message_id, query_kind, created_at)
     values ($1, $2, $3, $4, 'summary', $5)`,
    [uuidv7(), f.tenantId, f.userId, messageId, at],
  );
}

beforeAll(async () => {
  db = await startTestDatabase();
  a = await createTenant(db.admin, "Cantina da Praça");
  await run("update tenants set trial_started_at=null,trial_ends_at=null where id=$1", [
    a.tenantId,
  ]);
  b = await createTenant(db.admin, "Bar 100% Brasa");
  await run("insert into tenants (id, name, created_at) values ($1, 'Vazia', '2020-01-01')", [
    emptyId,
  ]);
  await run("update users set phone_e164 = '+5511999991234' where id = $1", [a.userId]);
  await run("update users set phone_e164 = '+5511999990000' where id = $1", [b.userId]);
  // O gerente não é dono: o final do celular dele não acha a empresa.
  await run(
    `update users set phone_e164 = '+5521999995678'
      where id = (select user_id from memberships where tenant_id = $1 and role = 'manager')`,
    [a.tenantId],
  );
  await run("update tenants set cnpj = '11222333000181' where id = $1", [a.tenantId]);
  await run(
    `insert into internal_alerts (id, tenant_id, kind, month, value_usd_micros, threshold_usd_micros, created_at)
     values ($1, $2, 'monthly_cost', '2026-03-01', 6000000, 5000000, '2026-03-10T15:00:00Z')`,
    [uuidv7(), a.tenantId],
  );
  reader = createInternalReader(createDatabase(db.internal), { now: () => NOW });
});

afterAll(async () => {
  await db.stop();
});

const list = async (p: { q?: string; cursor?: string; limit?: number } = {}) =>
  internalAccountListSchema.parse(await reader.listAccounts({ limit: 50, ...p }));

const names = async (q: string) => (await list({ q })).items.map((item) => item.name);

describe("listAccounts", () => {
  it("traz os metadados da conta, com o marcador do alerta do mês corrente", async () => {
    const { items } = await list();
    const entry = await run("select created_at from entries where tenant_id = $1", [a.tenantId]);

    expect(items.find((item) => item.id === a.tenantId)).toEqual({
      id: a.tenantId,
      name: "Cantina da Praça",
      plan: "trial",
      status: "active",
      createdAt: expect.any(String),
      unitCount: 1,
      activeUserCount: 2,
      lastEntryAt: expect.any(String),
      hasAlert: true,
    });
    const listed = items.find((item) => item.id === a.tenantId)?.lastEntryAt ?? "";
    expect(new Date(listed).getTime()).toBe((entry.rows[0].created_at as Date).getTime());
    expect(items.find((item) => item.id === b.tenantId)?.hasAlert).toBe(false);
  });

  it("empresa sem unidade, usuário nem lançamento aparece zerada", async () => {
    const { items } = await list();

    expect(items.find((item) => item.id === emptyId)).toMatchObject({
      unitCount: 0,
      activeUserCount: 0,
      lastEntryAt: null,
      hasAlert: false,
    });
  });

  it("pagina da mais nova para a mais antiga, sem repetir nem pular", async () => {
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await list({ limit: 1, ...(cursor === undefined ? {} : { cursor }) });
      seen.push(...page.items.map((item) => item.id));
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);

    expect(seen).toEqual([b.tenantId, a.tenantId, emptyId]);
  });

  it("recusa cursor adulterado", async () => {
    const forged = (payload: unknown) =>
      Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
    for (const cursor of [
      "lixo",
      forged(null),
      forged({ s: "trash", v: "2026-01-01T00:00:00.000000Z", id: a.tenantId }),
      forged({ s: "accounts", v: "2026-02-30T00:00:00.000000Z", id: a.tenantId }),
      forged({ s: "accounts", v: "2026-01-01T00:00:00.000000Z", id: "1" }),
    ]) {
      await expect(reader.listAccounts({ limit: 1, cursor })).rejects.toThrow(InvalidCursorError);
    }
  });

  it("busca pelo nome sem diferenciar maiúsculas, com % como texto", async () => {
    expect(await names("cantina")).toEqual(["Cantina da Praça"]);
    expect(await names("100%")).toEqual(["Bar 100% Brasa"]);
    expect(await names("%")).toEqual(["Bar 100% Brasa"]);
  });

  it("busca pelo CNPJ, com ou sem pontuação", async () => {
    expect(await names("11222333000181")).toEqual(["Cantina da Praça"]);
    expect(await names("11.222.333/0001-81")).toEqual(["Cantina da Praça"]);
  });

  it("busca pelo final do celular do dono, só com 4 dígitos ou mais", async () => {
    expect(await names("1234")).toEqual(["Cantina da Praça"]);
    expect(await names("99999-1234")).toEqual(["Cantina da Praça"]);
    expect(await names("234")).toEqual([]);
    expect(await names("5678")).toEqual([]);
  });
});

describe("getAccount", () => {
  it("devolve unidades e membros, sem o celular de ninguém", async () => {
    const detail = internalAccountDetailSchema.parse(await reader.getAccount(a.tenantId));

    expect(detail).toMatchObject({
      id: a.tenantId,
      cnpj: "11222333000181",
      trialStartedAt: null,
      trialEndsAt: null,
      unitCount: 1,
      activeUserCount: 2,
      hasAlert: true,
      units: [{ id: a.unitId, name: "Matriz", status: "active" }],
    });
    expect(detail.members.map((m) => [m.name, m.role, m.status])).toEqual([
      ["Dono", "owner", "active"],
      ["Gerente", "manager", "active"],
    ]);
    expect(JSON.stringify(detail)).not.toContain("999991234");
  });

  it("sem linha de limites: sobreposição vazia e limites efetivos no padrão (C11)", async () => {
    const detail = internalAccountDetailSchema.parse(await reader.getAccount(a.tenantId));

    expect(detail.limits).toEqual({
      overrides: {
        monthlyLimitUsdMicros: null,
        perMessageRefUsdMicros: null,
        queriesPerMonth: null,
      },
      effective: {
        monthlyLimitUsdMicros: 5_000_000,
        perMessageRefUsdMicros: 15_000,
        perMessageMinMessages: 30,
        queriesPerMonth: 300,
      },
    });
  });

  it("devolve nulo para empresa que não existe ou id malformado", async () => {
    expect(await reader.getAccount(uuidv7())).toBeNull();
    expect(await reader.getAccount("abc")).toBeNull();
  });
});

describe("usageByMonth", () => {
  beforeAll(async () => {
    // 00:30 do dia 1 e 23:30 do dia 31 em São Paulo entram; 23:30 de 28/02 e 00:00 de 01/04 não.
    await addUsage(a, "anthropic", 1_000, "2026-03-01T03:30:00Z");
    await addUsage(a, "openai", 500, "2026-03-15T12:00:00Z");
    await addUsage(a, "anthropic", 30, "2026-04-01T02:30:00Z");
    await addUsage(a, "anthropic", 700_000, "2026-03-01T02:30:00Z");
    await addUsage(a, "openai", 900_000, "2026-04-01T03:00:00Z");
    await addUsage(b, "anthropic", 5_000, "2026-03-20T12:00:00Z");
    for (const receivedAt of ["2026-03-01T03:30:00Z", "2026-03-10T12:00:00Z"]) {
      await addMessage(a, { status: "processed", receivedAt });
    }
    await addMessage(a, { status: "failed", receivedAt: "2026-03-11T12:00:00Z" });
    await addMessage(a, { status: "processed", receivedAt: "2026-03-01T02:30:00Z" });
    await addQuery(a, "2026-03-05T12:00:00Z");
    await addQuery(a, "2026-03-01T02:30:00Z");
  });

  const usage = async (month: string) =>
    internalUsageSchema.parse(await reader.usageByMonth(month));

  it("soma cada registro do mês de São Paulo, separando LLM e transcrição (RNF08.CA01)", async () => {
    const report = await usage("2026-03");

    expect(report.month).toBe("2026-03");
    expect(report.items.find((item) => item.tenant.id === a.tenantId)).toEqual({
      tenant: { id: a.tenantId, name: "Cantina da Praça" },
      llmCostUsdMicros: 1_030,
      transcriptionCostUsdMicros: 500,
      totalCostUsdMicros: 1_530,
      processedMessages: 2,
      averageCostPerMessageUsdMicros: 765,
      queriesUsed: 1,
      queriesQuota: 300,
      queriesRatioPermille: 3,
    });
  });

  it("empresa sem mensagem aparece zerada e sem média", async () => {
    const report = await usage("2026-03");

    expect(report.items.find((item) => item.tenant.id === emptyId)).toMatchObject({
      totalCostUsdMicros: 0,
      processedMessages: 0,
      averageCostPerMessageUsdMicros: null,
      queriesUsed: 0,
    });
  });

  it("o total geral é a soma das empresas, da mais cara para a mais barata", async () => {
    const report = await usage("2026-03");

    expect(report.items.map((item) => item.tenant.id)).toEqual([b.tenantId, a.tenantId, emptyId]);
    expect(report.totals).toEqual({
      llmCostUsdMicros: 6_030,
      transcriptionCostUsdMicros: 500,
      totalCostUsdMicros: 6_530,
      processedMessages: 2,
      averageCostPerMessageUsdMicros: 3_265,
    });
  });
});

describe("listAlerts", () => {
  it("lista os alertas do mês pedido, com a empresa", async () => {
    const alerts = internalAlertListSchema.parse(await reader.listAlerts("2026-03"));

    expect(alerts).toEqual({
      month: "2026-03",
      items: [
        {
          id: expect.any(String),
          tenant: { id: a.tenantId, name: "Cantina da Praça" },
          kind: "monthly_cost",
          valueUsdMicros: 6_000_000,
          thresholdUsdMicros: 5_000_000,
          createdAt: "2026-03-10T15:00:00.000000Z",
        },
      ],
    });
    expect((await reader.listAlerts("2026-02")).items).toEqual([]);
  });
});

describe("health", () => {
  const now = new Date("2026-06-15T12:00:00Z");
  const failedIds: string[] = [];

  beforeAll(async () => {
    // As linhas das fixtures e dos outros blocos são anteriores ou posteriores à janela.
    await run("update inbound_messages set status = 'processed' where status <> 'processed'");
    await addMessage(a, { status: "received", receivedAt: "2026-06-15T11:00:00Z" });
    await addMessage(null, { status: "processing", receivedAt: "2026-06-15T11:00:00Z" });
    await addMessage(a, {
      status: "processed",
      receivedAt: "2026-06-15T10:00:00Z",
      updatedAt: "2026-06-15T10:00:02Z",
    });
    await addMessage(b, {
      status: "processed",
      receivedAt: "2026-06-15T10:00:00Z",
      updatedAt: "2026-06-15T10:00:04Z",
    });
    // Processada há mais de 24 h: fora da média.
    await addMessage(a, {
      status: "processed",
      receivedAt: "2026-06-13T10:00:00Z",
      updatedAt: "2026-06-13T11:00:00Z",
    });
    failedIds.push(
      await addMessage(a, {
        status: "failed",
        type: "audio",
        receivedAt: "2026-06-15T09:00:00Z",
        error: "DrizzleQueryError:23505",
      }),
      await addMessage(null, {
        status: "failed",
        receivedAt: "2026-06-15T08:00:00Z",
        error: "gastei 100 no mercado do seu Zé",
      }),
      await addMessage(a, { status: "failed", receivedAt: "2026-06-15T07:00:00Z" }),
    );
    const status = (
      tenantId: string | null,
      value: string,
      occurredAt: string | null,
      receivedAt: string,
      title: string | null,
    ) =>
      run(
        `insert into whatsapp_status_events
           (id, tenant_id, wa_message_id, status, recipient_id, error_code, error_title,
            error_detail, occurred_at, raw, received_at)
         values ($1, $2, $3, $4, '5511999991234', 130497, $5, 'detalhe secreto', $6, '{}', $7)`,
        [uuidv7(), tenantId, `wamid.out.${uuidv7()}`, value, title, occurredAt, receivedAt],
      );
    await status(a.tenantId, "failed", "2026-06-15T09:00:00Z", "2026-06-15T09:00:05Z", "Restrito");
    await status(null, "failed", null, "2026-06-15T09:30:00Z", "t".repeat(250));
    await status(a.tenantId, "delivered", "2026-06-15T10:00:00Z", "2026-06-15T10:00:00Z", null);
  });

  const health = async () => internalHealthSchema.parse(await reader.health(now));

  it("conta a fila e tira a média das processadas nas últimas 24 h", async () => {
    const report = await health();

    expect(report.queuedCount).toBe(2);
    expect(report.averageProcessingMs).toBe(3_000);
  });

  it("sem mensagem processada na janela, a média é nula e não zero", async () => {
    const report = await reader.health(new Date("2024-01-01T12:00:00Z"));

    expect(report.averageProcessingMs).toBeNull();
  });

  it("lista as falhas com código, sem texto de cliente nem telefone", async () => {
    const report = await health();

    expect(report.failures).toEqual([
      {
        id: failedIds[0],
        receivedAt: "2026-06-15T09:00:00.000000Z",
        type: "audio",
        tenant: { id: a.tenantId, name: "Cantina da Praça" },
        errorCode: "DrizzleQueryError:23505",
      },
      {
        id: failedIds[1],
        receivedAt: "2026-06-15T08:00:00.000000Z",
        type: "text",
        tenant: null,
        errorCode: "UnknownError",
      },
      {
        id: failedIds[2],
        receivedAt: "2026-06-15T07:00:00.000000Z",
        type: "text",
        tenant: { id: a.tenantId, name: "Cantina da Praça" },
        errorCode: null,
      },
    ]);
    expect(JSON.stringify(report)).not.toMatch(/mercado|secreto|999991234/);
  });

  it("lista as falhas de envio, usando o recebimento quando a Meta não informa o momento", async () => {
    const report = await health();

    expect(report.sendFailures).toEqual([
      {
        occurredAt: "2026-06-15T09:30:00.000000Z",
        tenant: null,
        errorCode: 130497,
        errorTitle: "t".repeat(200),
      },
      {
        occurredAt: "2026-06-15T09:00:00.000000Z",
        tenant: { id: a.tenantId, name: "Cantina da Praça" },
        errorCode: 130497,
        errorTitle: "Restrito",
      },
    ]);
  });

  it("limita a lista de falhas às mais recentes", async () => {
    await run(
      `insert into inbound_messages (id, tenant_id, wa_message_id, type, raw, status, received_at)
       select gen_random_uuid(), null, 'wamid.lote.' || n, 'text', '{}', 'failed',
              '2026-01-01T00:00:00Z'::timestamptz + n * interval '1 second'
         from generate_series(1, $1::int) n`,
      [INTERNAL_HEALTH_FAILURES_MAX + 5],
    );

    const report = await health();

    expect(report.failures).toHaveLength(INTERNAL_HEALTH_FAILURES_MAX);
    expect(report.failures[0]?.receivedAt).toBe("2026-06-15T09:00:00.000000Z");
  });
});

describe("trilha interna (RF38.Obs2)", () => {
  it("grava com e sem empresa, alvo e metadados", async () => {
    const store = createInternalAuditStore(createDatabase(db.internal));

    await store.record({ actorUserId: a.userId, action: "account.view", tenantId: a.tenantId });
    await store.record({
      actorUserId: a.userId,
      action: "message.reprocess",
      tenantId: null,
      target: "msg-1",
      metadata: { reason: "teste" },
    });

    const { rows } = await run(
      `select actor_user_id, action, tenant_id, target, metadata from internal_audit
        where action in ('account.view', 'message.reprocess') order by action`,
    );
    expect(rows).toEqual([
      {
        actor_user_id: a.userId,
        action: "account.view",
        tenant_id: a.tenantId,
        target: null,
        metadata: {},
      },
      {
        actor_user_id: a.userId,
        action: "message.reprocess",
        tenant_id: null,
        target: "msg-1",
        metadata: { reason: "teste" },
      },
    ]);
  });
});

describe("limites próprios nas leituras", () => {
  beforeAll(async () => {
    await run(
      `insert into tenant_limit_overrides
         (id, tenant_id, ai_cost_limit_usd_micros, cost_per_message_ref_usd_micros,
          whatsapp_queries_per_month, updated_by)
       values ($1, $2, 2000000, null, 10, $3)`,
      [uuidv7(), emptyId, a.userId],
    );
  });

  afterAll(async () => {
    await run("delete from tenant_limit_overrides where tenant_id = $1", [emptyId]);
  });

  it("o detalhe mostra a sobreposição e o valor efetivo, com o padrão onde ela é nula", async () => {
    const detail = internalAccountDetailSchema.parse(await reader.getAccount(emptyId));

    expect(detail.limits).toEqual({
      overrides: {
        monthlyLimitUsdMicros: 2_000_000,
        perMessageRefUsdMicros: null,
        queriesPerMonth: 10,
      },
      effective: {
        monthlyLimitUsdMicros: 2_000_000,
        perMessageRefUsdMicros: 15_000,
        perMessageMinMessages: 30,
        queriesPerMonth: 10,
      },
    });
  });

  it("o uso do mês mostra a cota efetiva da empresa", async () => {
    const report = internalUsageSchema.parse(await reader.usageByMonth("2026-03"));

    expect(report.items.find((item) => item.tenant.id === emptyId)).toMatchObject({
      queriesQuota: 10,
      queriesRatioPermille: 0,
    });
    expect(report.items.find((item) => item.tenant.id === a.tenantId)?.queriesQuota).toBe(300);
  });
});
