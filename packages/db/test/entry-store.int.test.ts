import {
  createEntry,
  type EntryChange,
  type EntryDraft,
  editEntry,
  money,
  restoreEntry,
  softDeleteEntry,
} from "@app/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase } from "../src/client";
import { createEntryStore } from "../src/entry-store";
import { createOutboundMessageRepo } from "../src/outbound-message-repo";
import { isUniqueViolation } from "../src/panel-entry-writer";
import { createTenantConversationRepo } from "../src/tenant-conversation-repo";
import { uuidv7 } from "../src/uuid";
import { startTestDatabase, type TestDatabase } from "./database";
import { createTenant, type TenantFixture } from "./fixtures";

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

const store = () => createEntryStore(createDatabase(db.app));
const m = (cents: number) => {
  const result = money(cents);
  if (!result.ok) throw new Error("centavos inválidos");
  return result.value;
};

/** Mensagem recebida já atribuída ao tenant, como o worker a deixa. */
async function inbound(f: TenantFixture, text = "gás 80"): Promise<string> {
  const id = uuidv7();
  await db.admin.query(
    `insert into inbound_messages (id, tenant_id, user_id, wa_message_id, type, text, raw, status)
     values ($1, $2, $3, $4, 'text', $5, '{}', 'processing')`,
    [id, f.tenantId, f.userId, `wamid.${uuidv7()}`, text],
  );
  return id;
}

function newEntry(
  f: TenantFixture,
  inboundMessageId: string,
  overrides: Partial<EntryDraft> = {},
  at = new Date(),
): EntryChange {
  const created = createEntry(
    {
      unitId: f.unitId,
      type: "expense",
      occurredOn: "2026-10-30",
      description: "Gás",
      quantity: null,
      quantityUnit: null,
      amountCents: m(8000),
      feePercentBp: 0,
      feeFixedCents: 0,
      categoryId: f.categoryId,
      supplierId: null,
      paymentMethodId: null,
      salesChannelId: null,
      inboundMessageId,
      flags: ["category_to_review"],
      ...overrides,
    },
    { id: uuidv7(), tenantId: f.tenantId, actorId: f.userId, channel: "whatsapp", at },
  );
  if (!created.ok) throw new Error(`core recusou: ${created.error.code}`);
  return created.value;
}

const usage = {
  provider: "anthropic",
  model: "claude-haiku-5-5",
  inputTokens: 50,
  outputTokens: 400,
  cacheReadTokens: 2760,
  cacheWriteTokens: 0,
  audioSeconds: 0,
  costUsdMicros: 56,
};

describe("EntryStore: registrar lançamentos", () => {
  it("grava lançamentos, versão, fornecedor novo e uso de IA na mesma transação", async () => {
    const inboundId = await inbound(a);
    const supplierId = uuidv7();
    const first = newEntry(a, inboundId, { supplierId });
    const second = newEntry(a, inboundId, { description: "Óleo", amountCents: m(18000) });

    await store().register({
      tenantId: a.tenantId,
      userId: a.userId,
      inboundMessageId: inboundId,
      entries: [
        { position: 0, change: first },
        { position: 1, change: second },
      ],
      newSuppliers: [{ id: supplierId, name: "Ceasa" }],
      usage: [usage],
    });

    const stored = await store().findEntriesByInbound(a.tenantId, inboundId);
    expect(stored.map((entry) => entry.description)).toEqual(["Gás", "Óleo"]);
    expect(stored[0]).toMatchObject({
      amountCents: 8000,
      netCents: 8000,
      flags: ["category_to_review"],
      supplierId,
      version: 1,
    });

    const versions = await db.admin.query(
      "select action, channel from entry_versions where entry_id = any($1)",
      [[first.entry.id, second.entry.id]],
    );
    expect(versions.rows).toEqual([
      { action: "create", channel: "whatsapp" },
      { action: "create", channel: "whatsapp" },
    ]);
    const supplier = await db.admin.query("select name from suppliers where id = $1", [supplierId]);
    expect(supplier.rows[0]?.name).toBe("Ceasa");
    const ai = await db.admin.query(
      "select cache_read_tokens, cost_usd_micros from ai_usage where inbound_message_id = $1",
      [inboundId],
    );
    expect(ai.rows).toEqual([{ cache_read_tokens: 2760, cost_usd_micros: "56" }]);
  });

  it("erro no meio não deixa lançamento pela metade (CA06)", async () => {
    const inboundId = await inbound(a);
    const ok = newEntry(a, inboundId);
    const duplicatePosition = newEntry(a, inboundId, { description: "Outro" });

    await expect(
      store().register({
        tenantId: a.tenantId,
        userId: a.userId,
        inboundMessageId: inboundId,
        entries: [
          { position: 0, change: ok },
          { position: 0, change: duplicatePosition },
        ],
        newSuppliers: [],
        usage: [usage],
      }),
    ).rejects.toThrow();

    expect(await store().findEntriesByInbound(a.tenantId, inboundId)).toEqual([]);
    const ai = await db.admin.query("select 1 from ai_usage where inbound_message_id = $1", [
      inboundId,
    ]);
    expect(ai.rows).toHaveLength(0);
  });

  it("reprocessar a mesma mensagem não duplica lançamento", async () => {
    const inboundId = await inbound(a);
    const registration = {
      tenantId: a.tenantId,
      userId: a.userId,
      inboundMessageId: inboundId,
      newSuppliers: [],
      usage: [],
    };
    await store().register({
      ...registration,
      entries: [{ position: 0, change: newEntry(a, inboundId) }],
    });
    await expect(
      store().register({
        ...registration,
        entries: [{ position: 0, change: newEntry(a, inboundId) }],
      }),
    ).rejects.toThrow();
    expect(await store().findEntriesByInbound(a.tenantId, inboundId)).toHaveLength(1);
  });

  it("não enxerga lançamentos de outro tenant", async () => {
    const inboundId = await inbound(a);
    await store().register({
      tenantId: a.tenantId,
      userId: a.userId,
      inboundMessageId: inboundId,
      entries: [{ position: 0, change: newEntry(a, inboundId) }],
      newSuppliers: [],
      usage: [],
    });
    expect(await store().findEntriesByInbound(b.tenantId, inboundId)).toEqual([]);
    const recent = await store().findRecentEntries(b.tenantId, new Date(0));
    expect(recent.every((row) => row.inboundMessageId !== inboundId)).toBe(true);
  });
});

describe("EntryStore: catálogo e duplicidade", () => {
  it("carrega o catálogo do tenant com as categorias do sistema e sem as de outro tenant", async () => {
    const catalog = await store().loadCatalog(a.tenantId);
    expect(catalog.categories.map((category) => category.id)).toContain(a.categoryId);
    expect(catalog.categories.map((category) => category.id)).not.toContain(b.categoryId);
    // O painel valida a edição com estes dois campos (RF12.R4, RF23).
    expect(catalog.categories.find((category) => category.id === a.categoryId)).toMatchObject({
      requiresQuantity: false,
      status: "active",
      isSensitive: false,
    });
    expect(catalog.units).toEqual([
      {
        id: a.unitId,
        name: "Matriz",
        aliases: [],
        status: "active",
        defaultSalesChannelId: null,
        cnpj: null,
        timezone: "America/Sao_Paulo",
      },
    ]);
    expect(catalog.paymentMethods.map((method) => method.name)).toContain("Pix");
    expect(catalog.paymentMethods.find((method) => method.name === "Pix")).toMatchObject({
      type: "other",
      aliases: [],
      status: "active",
      isDefaultCard: false,
    });
    expect(catalog.salesChannels.find((channel) => channel.name === "Salão")).toMatchObject({
      type: "other",
      aliases: [],
      status: "active",
    });
  });

  it("devolve as unidades em ordem fixa (por nome), para a escolha de unidade não depender do banco", async () => {
    const t = await createTenant(db.admin, "Ordem");
    for (const name of ["Zeta", "Alfa"]) {
      await db.admin.query("insert into units (id, tenant_id, name) values ($1, $2, $3)", [
        uuidv7(),
        t.tenantId,
        name,
      ]);
    }
    const catalog = await store().loadCatalog(t.tenantId);
    expect(catalog.units.map((unit) => unit.name)).toEqual(["Alfa", "Matriz", "Zeta"]);
  });

  it("lista os lançamentos ativos recentes e ignora os da lixeira", async () => {
    const inboundId = await inbound(a, "repetido");
    const entry = newEntry(a, inboundId, { description: "Repetido" });
    await store().register({
      tenantId: a.tenantId,
      userId: a.userId,
      inboundMessageId: inboundId,
      entries: [{ position: 0, change: entry }],
      newSuppliers: [],
      usage: [],
    });
    const since = new Date(Date.now() - 60_000);
    expect(
      (await store().findRecentEntries(a.tenantId, since)).map((r) => r.description),
    ).toContain("Repetido");

    const deleted = softDeleteEntry(entry.entry, {
      actorId: a.userId,
      channel: "whatsapp",
      at: new Date(),
    });
    if (!deleted.ok) throw new Error("exclusão falhou");
    await store().applyChanges(a.tenantId, [deleted.value]);
    expect(
      (await store().findRecentEntries(a.tenantId, since)).map((r) => r.description),
    ).not.toContain("Repetido");
  });
});

describe("EntryStore: desfazer e corrigir", () => {
  it("devolve só a mensagem mais recente do usuário com lançamentos ativos, na janela", async () => {
    const f = await createTenant(db.admin, "Restaurante C");
    const older = await inbound(f, "antigo");
    const newer = await inbound(f, "novo");
    const t0 = Date.now();
    await store().register({
      tenantId: f.tenantId,
      userId: f.userId,
      inboundMessageId: older,
      entries: [
        { position: 0, change: newEntry(f, older, { description: "Antigo" }, new Date(t0 + 1000)) },
      ],
      newSuppliers: [],
      usage: [],
    });
    await store().register({
      tenantId: f.tenantId,
      userId: f.userId,
      inboundMessageId: newer,
      entries: [
        { position: 0, change: newEntry(f, newer, { description: "Novo A" }, new Date(t0 + 2000)) },
        {
          position: 1,
          change: newEntry(f, newer, { description: "Novo B" }, new Date(t0 + 2000)),
        },
      ],
      newSuppliers: [],
      usage: [],
    });

    const since = new Date(t0 - 24 * 3600_000);
    // O createTenant já cria o lançamento "Mercado" (agora); os do teste são um pouco depois.
    const batch = await store().findLatestActiveBatch({
      tenantId: f.tenantId,
      userId: f.userId,
      since,
    });
    expect(batch.map((entry) => entry.description)).toEqual(["Novo A", "Novo B"]);

    const deletions = batch.map((entry) => {
      const result = softDeleteEntry(entry, {
        actorId: f.userId,
        channel: "whatsapp",
        at: new Date(),
      });
      if (!result.ok) throw new Error("exclusão falhou");
      return result.value;
    });
    expect(await store().applyChanges(f.tenantId, deletions)).toBe(true);

    const next = await store().findLatestActiveBatch({
      tenantId: f.tenantId,
      userId: f.userId,
      since,
    });
    expect(next.map((entry) => entry.description)).toEqual(["Antigo"]);

    const outsideWindow = await store().findLatestActiveBatch({
      tenantId: f.tenantId,
      userId: f.userId,
      since: new Date(t0 + 60_000),
    });
    expect(outsideWindow).toEqual([]);
  });

  it("fornecedor novo entra na mesma transação da edição e some junto se o lançamento mudou no meio (RF23)", async () => {
    const inboundId = await inbound(a);
    const original = newEntry(a, inboundId);
    await store().register({
      tenantId: a.tenantId,
      userId: a.userId,
      inboundMessageId: inboundId,
      entries: [{ position: 0, change: original }],
      newSuppliers: [],
      usage: [],
    });
    const context = { actorId: a.userId, channel: "web" as const, at: new Date() };
    const supplierId = uuidv7();
    const edited = editEntry(original.entry, { supplierId }, context);
    if (!edited.ok) throw new Error("edição falhou");
    const ok = await store().applyChanges(a.tenantId, [edited.value], {
      newSuppliers: [{ id: supplierId, name: "Padaria Nova" }],
    });
    expect(ok).toBe(true);
    const created = await db.admin.query("select name, tenant_id from suppliers where id = $1", [
      supplierId,
    ]);
    expect(created.rows).toEqual([{ name: "Padaria Nova", tenant_id: a.tenantId }]);

    // Mesma base antiga: recusada, e o fornecedor desta tentativa não fica no banco.
    const lostId = uuidv7();
    const stale = editEntry(original.entry, { supplierId: lostId }, context);
    if (!stale.ok) throw new Error("edição falhou");
    const refused = await store().applyChanges(a.tenantId, [stale.value], {
      newSuppliers: [{ id: lostId, name: "Fornecedor Perdido" }],
    });
    expect(refused).toBe(false);
    const lost = await db.admin.query("select 1 from suppliers where id = $1", [lostId]);
    expect(lost.rows).toHaveLength(0);
  });

  it("recusa a alteração quando o lançamento mudou no meio e não grava versão", async () => {
    const inboundId = await inbound(a);
    const original = newEntry(a, inboundId);
    await store().register({
      tenantId: a.tenantId,
      userId: a.userId,
      inboundMessageId: inboundId,
      entries: [{ position: 0, change: original }],
      newSuppliers: [],
      usage: [],
    });
    const context = { actorId: a.userId, channel: "whatsapp" as const, at: new Date() };
    const edited = editEntry(original.entry, { amountCents: m(9000) }, context);
    if (!edited.ok) throw new Error("edição falhou");
    expect(await store().applyChanges(a.tenantId, [edited.value])).toBe(true);

    // Segunda alteração calculada sobre a versão antiga: deve ser recusada.
    const stale = editEntry(original.entry, { amountCents: m(9500) }, context);
    if (!stale.ok) throw new Error("edição falhou");
    expect(await store().applyChanges(a.tenantId, [stale.value])).toBe(false);

    const [current] = await store().findEntriesByInbound(a.tenantId, inboundId);
    expect(current).toMatchObject({ amountCents: 9000, version: 2 });
    const versions = await db.admin.query(
      "select version from entry_versions where entry_id = $1",
      [original.entry.id],
    );
    expect(versions.rows).toHaveLength(2);
  });

  it("guarda o id da confirmação nos lançamentos da mensagem", async () => {
    const inboundId = await inbound(a);
    await store().register({
      tenantId: a.tenantId,
      userId: a.userId,
      inboundMessageId: inboundId,
      entries: [{ position: 0, change: newEntry(a, inboundId) }],
      newSuppliers: [],
      usage: [],
    });
    await store().setConfirmation(a.tenantId, inboundId, "dev.out.confirmacao-1");
    const [entry] = await store().findEntriesByInbound(a.tenantId, inboundId);
    expect(entry?.confirmationWaMessageId).toBe("dev.out.confirmacao-1");
  });
});

describe("EntryStore: pergunta pendente", () => {
  it("só pode haver uma pergunta aberta por colaborador (RF15.R8)", async () => {
    const f = await createTenant(db.admin, "Restaurante D");
    const open = (id: string) => ({
      id,
      draft: { pending: [] },
      question: "Qual foi o valor?",
      expiresAt: new Date(Date.now() + 3600_000),
    });
    const first = await inbound(f);
    const second = await inbound(f);
    const base = {
      tenantId: f.tenantId,
      userId: f.userId,
      entries: [],
      newSuppliers: [],
      usage: [],
    };

    // O createTenant já deixa uma pergunta aberta: fecha antes.
    const existing = await store().findOpenPendingQuestion({
      tenantId: f.tenantId,
      userId: f.userId,
      now: new Date(),
    });
    if (existing) await store().closePendingQuestion(f.tenantId, existing.id, "cancelled");

    await store().register({
      ...base,
      inboundMessageId: first,
      openPendingQuestion: open(uuidv7()),
    });
    await expect(
      store().register({
        ...base,
        inboundMessageId: second,
        openPendingQuestion: open(uuidv7()),
      }),
    ).rejects.toThrow();
  });

  it("fechar a pergunta ao responder a tira da lista de abertas e grava os lançamentos juntos", async () => {
    const f = await createTenant(db.admin, "Restaurante E");
    const existing = await store().findOpenPendingQuestion({
      tenantId: f.tenantId,
      userId: f.userId,
      now: new Date(),
    });
    if (existing) await store().closePendingQuestion(f.tenantId, existing.id, "cancelled");

    const first = await inbound(f, "camarão");
    const questionId = uuidv7();
    await store().register({
      tenantId: f.tenantId,
      userId: f.userId,
      inboundMessageId: first,
      entries: [],
      newSuppliers: [],
      usage: [],
      openPendingQuestion: {
        id: questionId,
        draft: { description: "camarão" },
        question: "Qual foi o valor?",
        expiresAt: new Date(Date.now() + 3600_000),
      },
    });
    const open = await store().findOpenPendingQuestion({
      tenantId: f.tenantId,
      userId: f.userId,
      now: new Date(),
    });
    expect(open).toMatchObject({ id: questionId, question: "Qual foi o valor?" });
    expect(await store().loadInboundText(f.tenantId, first)).toBe("camarão");

    const answer = await inbound(f, "450");
    await store().register({
      tenantId: f.tenantId,
      userId: f.userId,
      inboundMessageId: answer,
      entries: [{ position: 0, change: newEntry(f, answer, { description: "Camarão" }) }],
      newSuppliers: [],
      usage: [],
      closePendingQuestion: { id: questionId, status: "answered" },
    });
    expect(
      await store().findOpenPendingQuestion({
        tenantId: f.tenantId,
        userId: f.userId,
        now: new Date(),
      }),
    ).toBeNull();
    const conversation = createTenantConversationRepo(createDatabase(db.app));
    expect(
      await conversation.hasPendingQuestion({
        tenantId: f.tenantId,
        userId: f.userId,
        now: new Date(),
      }),
    ).toBe(false);
  });

  it("pergunta expirada não conta como aberta", async () => {
    const f = await createTenant(db.admin, "Restaurante F");
    await db.admin.query(
      "update pending_questions set expires_at = now() - interval '1 minute' where tenant_id = $1",
      [f.tenantId],
    );
    expect(
      await store().findOpenPendingQuestion({
        tenantId: f.tenantId,
        userId: f.userId,
        now: new Date(),
      }),
    ).toBeNull();
  });
});

describe("EntryStore: uso de IA e envio idempotente", () => {
  it("soma o custo de IA das mensagens do usuário", async () => {
    const f = await createTenant(db.admin, "Restaurante G");
    const inboundId = await inbound(f);
    await store().recordAiUsage({
      tenantId: f.tenantId,
      inboundMessageId: inboundId,
      usage: [usage, { ...usage, costUsdMicros: 200 }],
    });
    const total = await store().sumAiUsageForUser({ tenantId: f.tenantId, userId: f.userId });
    // O createTenant grava 1 linha de uso (custo 0) na mensagem dele.
    expect(total.costUsdMicros).toBe(256);
    expect(total.calls).toBe(3);
  });

  it("recusa uma segunda confirmação para a mesma mensagem de origem (RF16.Obs1)", async () => {
    const f = await createTenant(db.admin, "Restaurante H");
    const inboundId = await inbound(f);
    const outbound = createOutboundMessageRepo(createDatabase(db.ingest));
    const message = (waMessageId: string, purpose: "confirmation" | "notice") => ({
      waMessageId,
      toWaId: "5511900000000",
      text: "x",
      purpose,
      tenantId: f.tenantId,
      inboundMessageId: inboundId,
      repliedToWaMessageId: null,
    });
    await outbound.save(message("dev.out.1", "confirmation"));
    await expect(outbound.save(message("dev.out.2", "confirmation"))).rejects.toThrow();
    // Avisos continuam livres: uma mensagem pode gerar mais de um aviso.
    await outbound.save(message("dev.out.3", "notice"));
    await outbound.save(message("dev.out.4", "notice"));
  });
});

describe("EntryStore: lixeira com rastro e restauração (RF24, RF25.R4)", () => {
  it("excluir e restaurar gera duas versões novas e preserva os dados do lançamento", async () => {
    const f = await createTenant(db.admin, "Restaurante Lixeira");
    const inboundId = await inbound(f, "lixeira");
    const created = newEntry(f, inboundId, { description: "Para a lixeira" });
    await store().register({
      tenantId: f.tenantId,
      userId: f.userId,
      inboundMessageId: inboundId,
      entries: [{ position: 0, change: created }],
      newSuppliers: [],
      usage: [],
    });

    const at = new Date("2026-11-06T15:00:00Z");
    const deleted = softDeleteEntry(
      created.entry,
      { actorId: f.userId, channel: "web", at },
      { reason: "lançado em duplicidade" },
    );
    if (!deleted.ok) throw new Error("exclusão falhou");
    await store().applyChanges(f.tenantId, [deleted.value]);

    const inTrash = await db.admin.query(
      `select deleted_by, delete_reason, to_char(restorable_until, 'YYYY-MM-DD') as until
         from entries where id = $1`,
      [created.entry.id],
    );
    expect(inTrash.rows[0]).toEqual({
      deleted_by: f.userId,
      delete_reason: "lançado em duplicidade",
      until: "2026-12-06",
    });

    const restored = restoreEntry(deleted.value.entry, { actorId: f.userId, channel: "web", at });
    if (!restored.ok) throw new Error("restauração falhou");
    await store().applyChanges(f.tenantId, [restored.value]);

    const back = await db.admin.query(
      `select description, amount_cents, deleted_at, deleted_by, delete_reason, restorable_until, version
         from entries where id = $1`,
      [created.entry.id],
    );
    expect(back.rows[0]).toEqual({
      description: "Para a lixeira",
      amount_cents: String(created.entry.amountCents),
      deleted_at: null,
      deleted_by: null,
      delete_reason: null,
      restorable_until: null,
      version: 3,
    });
    const versions = await db.admin.query(
      "select version, action from entry_versions where entry_id = $1 order by version",
      [created.entry.id],
    );
    expect(versions.rows).toEqual([
      { version: 1, action: "create" },
      { version: 2, action: "delete" },
      { version: 3, action: "restore" },
    ]);
  });
});

describe("EntryStore: guarda dentro do UPDATE (F3b-3, DD-39)", () => {
  async function registered(f: TenantFixture) {
    const inboundId = await inbound(f);
    const original = newEntry(f, inboundId);
    await store().register({
      tenantId: f.tenantId,
      userId: f.userId,
      inboundMessageId: inboundId,
      entries: [{ position: 0, change: original }],
      newSuppliers: [],
      usage: [],
    });
    return original;
  }
  const context = (at = new Date()) => ({ actorId: "", channel: "web" as const, at });
  const markSensitive = (categoryId: string) =>
    db.admin.query("update categories set is_sensitive = true where id = $1", [categoryId]);

  it("categoria que virou sensível depois da leitura recusa a edição de quem não vê folha", async () => {
    const f = await createTenant(db.admin, "Corrida de sensível");
    const original = await registered(f);
    const edited = editEntry(
      original.entry,
      { description: "Tentativa" },
      { ...context(), actorId: f.userId },
    );
    if (!edited.ok) throw new Error("edição falhou");
    await markSensitive(f.categoryId);

    expect(await store().applyChanges(f.tenantId, [edited.value], { forbidSensitive: true })).toBe(
      false,
    );
    const row = await db.admin.query("select description, version from entries where id = $1", [
      original.entry.id,
    ]);
    expect(row.rows[0]).toEqual({ description: "Gás", version: 1 });
    // Sem a guarda (canal e quem vê folha) a gravação segue como antes.
    expect(await store().applyChanges(f.tenantId, [edited.value])).toBe(true);
  });

  it("mover para uma categoria que é sensível no momento da gravação também é recusado", async () => {
    const f = await createTenant(db.admin, "Corrida de destino");
    const original = await registered(f);
    const payroll = uuidv7();
    await db.admin.query(
      `insert into categories (id, tenant_id, name, kind, dre_group, is_sensitive)
       values ($1, $2, 'Folha', 'expense', 'outras', true)`,
      [payroll, f.tenantId],
    );
    const edited = editEntry(
      original.entry,
      { categoryId: payroll },
      { ...context(), actorId: f.userId },
    );
    if (!edited.ok) throw new Error("edição falhou");
    expect(await store().applyChanges(f.tenantId, [edited.value], { forbidSensitive: true })).toBe(
      false,
    );
  });

  it("restauração depois do prazo da lixeira é recusada na gravação", async () => {
    const f = await createTenant(db.admin, "Corrida do prazo");
    const original = await registered(f);
    const at = new Date("2026-10-01T15:00:00Z");
    const deleted = softDeleteEntry(original.entry, { actorId: f.userId, channel: "web", at });
    if (!deleted.ok) throw new Error("exclusão falhou");
    expect(await store().applyChanges(f.tenantId, [deleted.value])).toBe(true);
    const restored = restoreEntry(deleted.value.entry, { actorId: f.userId, channel: "web", at });
    if (!restored.ok) throw new Error("restauração falhou");

    // Prazo até 31/10: no dia 01/11 já venceu; no 31/10 ainda vale.
    expect(
      await store().applyChanges(f.tenantId, [restored.value], { restorableOn: "2026-11-01" }),
    ).toBe(false);
    expect(
      await store().applyChanges(f.tenantId, [restored.value], { restorableOn: "2026-10-31" }),
    ).toBe(true);
  });
});

describe("EntryStore: NF-e por XML e fornecedor por CNPJ (E14a)", () => {
  const key = () => String(Math.floor(Math.random() * 1e15)).padStart(44, "2");
  const details = (fileKey = "k/nota.xml") => ({
    issuerCnpj: "12345678000190",
    issuedOn: "2026-11-30",
    totalCents: 12345,
    items: [{ description: "Arroz", totalCents: 12345 }],
    installments: [{ dueOn: "2026-12-30", amountCents: 12345 }],
    fileKey,
  });
  async function register(
    f: TenantFixture,
    extra: Record<string, unknown> = {},
    accessKey = key(),
    entryOverrides: Partial<EntryDraft> = {},
  ) {
    const inboundId = await inbound(f);
    await store().register({
      tenantId: f.tenantId,
      userId: f.userId,
      inboundMessageId: inboundId,
      entries: [{ position: 0, change: newEntry(f, inboundId, entryOverrides) }],
      newSuppliers: [],
      usage: [],
      fiscalDocument: {
        id: uuidv7(),
        accessKey,
        source: "nfe_xml",
        needsRecheck: false,
        details: details(),
      },
      ...extra,
    });
    return { inboundId, accessKey };
  }
  const documentOf = async (id: string) =>
    (await db.admin.query("select document, origin from suppliers where id = $1", [id])).rows[0];

  it("grava itens, duplicatas e arquivo do XML no documento fiscal", async () => {
    const { accessKey } = await register(a);
    const row = (
      await db.admin.query(
        `select source, issuer_cnpj, issued_on::text as issued_on, total_cents, items, installments, file_key
         from fiscal_documents where tenant_id = $1 and access_key = $2`,
        [a.tenantId, accessKey],
      )
    ).rows[0];
    expect(row).toEqual({
      source: "nfe_xml",
      issuer_cnpj: "12345678000190",
      issued_on: "2026-11-30",
      total_cents: "12345",
      items: details().items,
      installments: details().installments,
      file_key: "k/nota.xml",
    });
  });

  it("a mesma chave na mesma empresa viola fiscal_documents_tenant_key_unique e desfaz tudo", async () => {
    const { accessKey } = await register(a);
    const supplierId = uuidv7();
    const inboundId = await inbound(a);
    const change = newEntry(a, inboundId, { supplierId });
    const error = await store()
      .register({
        tenantId: a.tenantId,
        userId: a.userId,
        inboundMessageId: inboundId,
        entries: [{ position: 0, change }],
        newSuppliers: [{ id: supplierId, name: "Fornecedor atômico", document: "98765432000110" }],
        usage: [],
        fiscalDocument: {
          id: uuidv7(),
          accessKey,
          source: "nfe_xml",
          needsRecheck: false,
          details: details(),
        },
      })
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(isUniqueViolation(error, "fiscal_documents_tenant_key_unique")).toBe(true);
    expect(await documentOf(supplierId)).toBeUndefined();
    expect(await store().findEntriesByInbound(a.tenantId, inboundId)).toEqual([]);
  });

  it("nome de fornecedor já usado (normalizado) viola suppliers_tenant_name_norm_unique e desfaz tudo", async () => {
    const f = await createTenant(db.admin, "Restaurante nome repetido");
    const taken = (
      await db.admin.query("select name from suppliers where tenant_id = $1", [f.tenantId])
    ).rows[0].name as string;
    const supplierId = uuidv7();
    const inboundId = await inbound(f);
    const error = await store()
      .register({
        tenantId: f.tenantId,
        userId: f.userId,
        inboundMessageId: inboundId,
        entries: [{ position: 0, change: newEntry(f, inboundId, { supplierId }) }],
        newSuppliers: [
          { id: supplierId, name: ` ${taken.toUpperCase()} `, document: "98765432000110" },
        ],
        usage: [],
      })
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(isUniqueViolation(error, "suppliers_tenant_name_norm_unique")).toBe(true);
    expect(await store().findEntriesByInbound(f.tenantId, inboundId)).toEqual([]);
  });

  it("a mesma chave em outra empresa é aceita", async () => {
    const shared = key();
    await register(a, {}, shared);
    await expect(register(b, {}, shared)).resolves.toBeDefined();
  });

  it("fornecedor novo nasce com origem invoice e CNPJ só com dígitos", async () => {
    const supplierId = uuidv7();
    await register(
      a,
      { newSuppliers: [{ id: supplierId, name: "Atacado Novo", document: "11222333000181" }] },
      key(),
      { supplierId },
    );
    expect(await documentOf(supplierId)).toEqual({ document: "11222333000181", origin: "invoice" });
  });

  it("fornecedor novo sem documento segue com origem message", async () => {
    const supplierId = uuidv7();
    await register(a, { newSuppliers: [{ id: supplierId, name: "Só por mensagem" }] }, key(), {
      supplierId,
    });
    expect(await documentOf(supplierId)).toEqual({ document: null, origin: "message" });
  });

  it("grava o CNPJ em fornecedor existente da empresa que ainda não tem documento", async () => {
    const f = await createTenant(db.admin, "Restaurante CNPJ");
    await register(f, {
      supplierDocuments: [{ supplierId: f.supplierId, document: "11.222.333/0001-81" }],
    });
    expect((await documentOf(f.supplierId)).document).toBe("11222333000181");
  });

  it("não sobrescreve o documento que o fornecedor já tem", async () => {
    const f = await createTenant(db.admin, "Restaurante já tem CNPJ");
    await db.admin.query("update suppliers set document = '55666777000188' where id = $1", [
      f.supplierId,
    ]);
    await register(f, {
      supplierDocuments: [{ supplierId: f.supplierId, document: "11222333000181" }],
    });
    expect((await documentOf(f.supplierId)).document).toBe("55666777000188");
  });

  it("não toca fornecedor de outra empresa e não quebra a gravação (filtro de tenant no UPDATE)", async () => {
    const f = await createTenant(db.admin, "Restaurante dono");
    const g = await createTenant(db.admin, "Restaurante intruso");
    await register(g, {
      supplierDocuments: [{ supplierId: f.supplierId, document: "11222333000181" }],
    });
    expect((await documentOf(f.supplierId)).document).toBeNull();
  });

  it("o catálogo traz o CNPJ de fornecedores, unidades e da empresa", async () => {
    const f = await createTenant(db.admin, "Restaurante catálogo");
    await db.admin.query("update suppliers set document = '11222333000181' where id = $1", [
      f.supplierId,
    ]);
    await db.admin.query("update units set cnpj = '11444777000161' where id = $1", [f.unitId]);
    await db.admin.query("update tenants set cnpj = '11444777000161' where id = $1", [f.tenantId]);
    const catalog = await store().loadCatalog(f.tenantId);
    expect(catalog.suppliers.find((s) => s.id === f.supplierId)?.document).toBe("11222333000181");
    expect(catalog.units.find((u) => u.id === f.unitId)?.cnpj).toBe("11444777000161");
    expect(catalog.tenantCnpj).toBe("11444777000161");
  });
});

describe("EntryStore: origem por importação (E14b, XML pelo painel)", () => {
  const KEY = (n: number) => String(n).padStart(44, "7");

  async function importBatch(f: TenantFixture, status = "importing"): Promise<string> {
    const id = uuidv7();
    await db.admin.query(
      `insert into imports (id, tenant_id, unit_id, kind, status, source, file_key, file_name,
         file_sha256, file_size, created_by)
       values ($1, $2, $3, 'nfe_xml', $4, 'web', 'k', 'nota.xml', 'sha', 1, $5)`,
      [id, f.tenantId, f.unitId, status, f.userId],
    );
    return id;
  }

  function imported(f: TenantFixture, unitId = f.unitId): EntryChange {
    const created = createEntry(
      {
        unitId,
        type: "expense",
        occurredOn: "2026-10-30",
        description: "Item da nota",
        quantity: null,
        quantityUnit: null,
        amountCents: m(1000),
        feePercentBp: 0,
        feeFixedCents: 0,
        categoryId: f.categoryId,
        supplierId: null,
        paymentMethodId: null,
        salesChannelId: null,
        inboundMessageId: null,
        flags: [],
      },
      {
        id: uuidv7(),
        tenantId: f.tenantId,
        actorId: f.userId,
        channel: "import",
        at: new Date(),
      },
    );
    if (!created.ok) throw new Error(`core recusou: ${created.error.code}`);
    return created.value;
  }

  const registration = (importId: string, key: string, change: EntryChange) => ({
    tenantId: a.tenantId,
    userId: a.userId,
    inboundMessageId: null,
    importId,
    entries: [{ position: 0, change }],
    newSuppliers: [],
    usage: [usage],
    fiscalDocument: {
      id: uuidv7(),
      accessKey: key,
      source: "ai_reading" as const,
      needsRecheck: false,
    },
  });

  const count = async (importId: string) =>
    (await db.admin.query("select 1 from entries where import_id = $1", [importId])).rows.length;

  it("grava import_id e posição no lançamento e na nota, e leva o lote à unidade dos lançamentos", async () => {
    const unit2 = uuidv7();
    await db.admin.query("insert into units (id, tenant_id, name) values ($1, $2, 'Filial')", [
      unit2,
      a.tenantId,
    ]);
    const importId = await importBatch(a);
    await store().register(registration(importId, KEY(1), imported(a, unit2)));

    const entry = await db.admin.query(
      "select inbound_message_id, position from entries where import_id = $1",
      [importId],
    );
    expect(entry.rows).toEqual([{ inbound_message_id: null, position: 0 }]);
    const doc = await db.admin.query(
      "select inbound_message_id, import_id from fiscal_documents where access_key = $1",
      [KEY(1)],
    );
    expect(doc.rows).toEqual([{ inbound_message_id: null, import_id: importId }]);
    const batch = await db.admin.query("select unit_id, status from imports where id = $1", [
      importId,
    ]);
    expect(batch.rows).toEqual([{ unit_id: unit2, status: "importing" }]);
  });

  it("as duas origens juntas, ou nenhuma, são recusadas sem gravar", async () => {
    const importId = await importBatch(a);
    const inboundId = await inbound(a);
    const base = registration(importId, KEY(2), imported(a));
    await expect(store().register({ ...base, inboundMessageId: inboundId })).rejects.toThrow();
    await expect(store().register({ ...base, importId: undefined })).rejects.toThrow();
    expect(await count(importId)).toBe(0);
  });

  it("lote fora de `importing` ou que já gravou não recebe lançamento", async () => {
    const failed = await importBatch(a, "failed");
    await expect(store().register(registration(failed, KEY(3), imported(a)))).rejects.toThrow();
    expect(await count(failed)).toBe(0);

    const importId = await importBatch(a);
    await store().register(registration(importId, KEY(4), imported(a)));
    await expect(store().register(registration(importId, KEY(5), imported(a)))).rejects.toThrow();
    expect(await count(importId)).toBe(1);
  });

  it("lote de outra empresa não é alcançado", async () => {
    const importId = await importBatch(b);
    await expect(store().register(registration(importId, KEY(6), imported(a)))).rejects.toThrow();
    expect(await count(importId)).toBe(0);
  });
});
