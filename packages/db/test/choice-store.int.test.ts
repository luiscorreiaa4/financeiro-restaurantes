import { buildChoice } from "@app/core";
import type { PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createChoiceStore } from "../src/choice-store";
import { createDatabase } from "../src/client";
import { createSenderDirectory } from "../src/sender-directory";
import { createTenantConversationRepo } from "../src/tenant-conversation-repo";
import { uuidv7 } from "../src/uuid";
import { startTestDatabase, type TestDatabase } from "./database";
import { createTenant, type TenantFixture } from "./fixtures";

let db: TestDatabase;
let a: TenantFixture;
let b: TenantFixture;
/** Segunda unidade do restaurante A. */
let praiaId: string;

beforeAll(async () => {
  db = await startTestDatabase();
  a = await createTenant(db.admin, "Restaurante A");
  b = await createTenant(db.admin, "Restaurante B");
  praiaId = uuidv7();
  await db.admin.query("insert into units (id, tenant_id, name) values ($1, $2, 'Praia')", [
    praiaId,
    a.tenantId,
  ]);
  // O dono de A também trabalha em B.
  await db.admin.query(
    "insert into memberships (id, tenant_id, user_id, role, all_units) values ($1, $2, $3, 'owner', true)",
    [uuidv7(), b.tenantId, a.userId],
  );
});

afterAll(async () => {
  await db?.stop();
});

const store = () => createChoiceStore(createDatabase(db.app));
const FUTURE = new Date("2099-01-01T00:00:00Z");
const NOW = new Date("2026-11-09T12:00:00Z");
const texts = {
  chosen: "Pronto!",
  scoped: "Pronto! Em A.",
  superseded: "Mudou depois.",
  saved: "Registrada.",
  fallback: "De novo.",
};
const apply = (
  input: Omit<Parameters<ReturnType<typeof store>["apply"]>[0], "receipt">,
  inboundMessageId = a.inboundMessageId,
) =>
  store().apply({
    ...input,
    receipt: { inboundMessageId, label: "Praia", texts },
  });

async function openChoice(target: "unit" | "tenant", userId = a.userId) {
  const id = uuidv7();
  const { draft, text } = buildChoice(target, [
    { id: a.unitId, label: "Matriz" },
    { id: praiaId, label: "Praia" },
  ]);
  await store().open({
    tenantId: a.tenantId,
    userId,
    inboundMessageId: a.inboundMessageId,
    id,
    draft,
    question: text,
    expiresAt: FUTURE,
  });
  return id;
}

const questionStatus = async (id: string) =>
  (await db.admin.query("select status, kind from pending_questions where id = $1", [id]))
    .rows[0] as { status: string; kind: string };

const membership = async (tenantId: string, userId: string) =>
  (
    await db.admin.query(
      "select default_unit_id, preferred_at from memberships where tenant_id = $1 and user_id = $2",
      [tenantId, userId],
    )
  ).rows[0] as { default_unit_id: string | null; preferred_at: Date | null };

const setDefault = (unitId: string) =>
  db.admin.query(
    "update memberships set default_unit_id = $3 where tenant_id = $1 and user_id = $2",
    [a.tenantId, a.userId, unitId],
  );
const unitChoice = (questionId: string) => ({
  tenantId: a.tenantId,
  userId: a.userId,
  questionId,
  target: "unit" as const,
  chosenId: praiaId,
  now: NOW,
});
/** Prova que a gravação está mesmo esperando a outra transação. */
async function untilBlocked() {
  for (let i = 0; i < 100; i++) {
    const { rows } = await db.admin.query(
      "select 1 from pg_stat_activity where usename = 'app' and wait_event_type = 'Lock'",
    );
    if (rows.length > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("a gravação não esperou a transação concorrente");
}

describe("ChoiceStore.open", () => {
  it("abre a pergunta de escolha e cancela a pergunta anterior em aberto", async () => {
    // O fixture já deixa uma pergunta de esclarecimento aberta para o dono.
    const { rows } = await db.admin.query(
      "select id from pending_questions where tenant_id = $1 and user_id = $2 and status = 'open'",
      [a.tenantId, a.userId],
    );
    const old = (rows[0] as { id: string }).id;
    expect(await questionStatus(old)).toEqual({ status: "open", kind: "clarify" });
    const id = await openChoice("unit");
    // Nunca saiu: vence em vez de cancelar, para a retomada dela avisar (RF19.R4).
    expect(await questionStatus(old)).toEqual({ status: "expired", kind: "clarify" });
    expect(await questionStatus(id)).toEqual({ status: "open", kind: "choice" });
  });

  it("a pergunta aberta aparece com o tipo choice para o roteador", async () => {
    const id = await openChoice("tenant");
    const found = await createTenantConversationRepo(createDatabase(db.app)).hasPendingQuestion({
      tenantId: a.tenantId,
      userId: a.userId,
      messageId: a.inboundMessageId,
      now: NOW,
    });
    expect(found).toBe(true);
    expect((await questionStatus(id)).kind).toBe("choice");
  });
});

describe("ChoiceStore.apply", () => {
  it("trocar unidade grava a unidade padrão e o recibo; a pergunta espera o envio (DE-26)", async () => {
    const id = await openChoice("unit");
    const done = await apply({
      tenantId: a.tenantId,
      userId: a.userId,
      questionId: id,
      target: "unit",
      chosenId: praiaId,
      now: NOW,
    });
    expect(done).toBe(true);
    expect((await membership(a.tenantId, a.userId)).default_unit_id).toBe(praiaId);
    expect((await questionStatus(id)).status).toBe("open");
    const { rows } = await db.admin.query(
      "select question, draft->'choice'->>'chosenId' as chosen from pending_questions where draft->>'kind' = 'correction_delivery'",
    );
    expect(rows).toEqual([{ question: "Pronto!", chosen: praiaId }]);
    const close = {
      tenantId: a.tenantId,
      userId: a.userId,
      questionId: id,
      messageId: a.inboundMessageId,
    };
    await createTenantConversationRepo(createDatabase(db.app)).closeAnsweredChoice(close);
    expect((await questionStatus(id)).status).toBe("answered");
  });

  it("falha ao gravar o recibo desfaz a preferência e mantém a pergunta aberta", async () => {
    await setDefault(a.unitId);
    const id = await openChoice("unit");
    // Mensagem inexistente: a chave estrangeira do recibo recusa.
    await expect(apply(unitChoice(id), uuidv7())).rejects.toThrow();
    expect((await membership(a.tenantId, a.userId)).default_unit_id).toBe(a.unitId);
    const company = await openChoice("tenant");
    const input = { ...unitChoice(company), target: "tenant" as const, chosenId: b.tenantId };
    await expect(apply(input, uuidv7())).rejects.toThrow();
    expect((await membership(b.tenantId, a.userId)).preferred_at).toBeNull();
    expect((await questionStatus(company)).status).toBe("open");
  });

  it.each([
    ["papel virou contador", "unit", "update memberships set role='accountant' where id=$1"],
    ["papel virou contador", "tenant", "update memberships set role='accountant' where id=$1"],
    ["vínculo desativado", "tenant", "update memberships set status='deactivated' where id=$1"],
    ["unidade inativada", "unit", "update units set status='inactive' where id=$1"],
  ] as const)("espera a mudança concorrente e não grava: %s (%s)", async (change, target, sql) => {
    await setDefault(a.unitId);
    const id = await openChoice(target);
    const linkTenant = target === "unit" ? a.tenantId : b.tenantId;
    const link = await db.admin.query<{ id: string; role: string }>(
      "select id, role from memberships where tenant_id = $1 and user_id = $2",
      [linkTenant, a.userId],
    );
    const { id: linkId, role } = link.rows[0] as { id: string; role: string };
    const other = await db.admin.connect();
    try {
      await other.query("begin");
      await other.query(sql, [change === "unidade inativada" ? praiaId : linkId]);
      const chosenId = target === "unit" ? praiaId : b.tenantId;
      const pending = apply({ ...unitChoice(id), target, chosenId });
      await untilBlocked();
      await other.query("commit");
      expect(await pending).toBe(false);
      expect((await membership(a.tenantId, a.userId)).default_unit_id).toBe(a.unitId);
      expect((await membership(b.tenantId, a.userId)).preferred_at).toBeNull();
      expect((await questionStatus(id)).status).toBe("open");
    } finally {
      await other.query("rollback");
      other.release();
      await db.admin.query("update memberships set role = $2, status = 'active' where id = $1", [
        linkId,
        role,
      ]);
      await db.admin.query("update units set status = 'active' where id = $1", [praiaId]);
    }
  });

  it("não grava a preferência por empresa cancelada", async () => {
    const id = await openChoice("tenant");
    await db.admin.query("update tenants set status = 'canceled' where id = $1", [b.tenantId]);
    try {
      const input = { ...unitChoice(id), target: "tenant" as const, chosenId: b.tenantId };
      expect(await apply(input)).toBe(false);
      expect((await membership(b.tenantId, a.userId)).preferred_at).toBeNull();
    } finally {
      await db.admin.query("update tenants set status = 'active' where id = $1", [b.tenantId]);
    }
  });

  it("a mesma resposta em paralelo grava uma escolha e um recibo", async () => {
    const id = await openChoice("unit");
    const done = await Promise.all([apply(unitChoice(id)), apply(unitChoice(id))]);
    expect(done).toEqual([true, true]);
    const { rows } = await db.admin.query(
      "select id from pending_questions where draft->'choice'->>'questionId' = $1",
      [id],
    );
    expect(rows).toHaveLength(1);
  });

  it("resposta mais antiga não passa por cima da mais nova à mesma lista", async () => {
    const id = await openChoice("unit");
    const newer = uuidv7();
    await db.admin.query(
      `insert into inbound_messages (id, tenant_id, user_id, wa_message_id, type, raw, received_at)
       select $2::uuid, tenant_id, user_id, 'mais-nova', type, raw, received_at + interval '1 minute'
       from inbound_messages where id = $1`,
      [a.inboundMessageId, newer],
    );
    expect(await apply({ ...unitChoice(id), chosenId: a.unitId }, newer)).toBe(true);
    expect(await apply(unitChoice(id))).toBe(false);
    expect((await membership(a.tenantId, a.userId)).default_unit_id).toBe(a.unitId);
  });

  it("repetir a resposta não reaplica a escolha já gravada", async () => {
    const id = await openChoice("unit");
    const input = {
      tenantId: a.tenantId,
      userId: a.userId,
      questionId: id,
      target: "unit" as const,
      chosenId: praiaId,
      now: NOW,
    };
    expect(await apply(input)).toBe(true);
    await db.admin.query(
      "update memberships set default_unit_id = $3 where tenant_id = $1 and user_id = $2",
      [a.tenantId, a.userId, a.unitId],
    );
    // O recibo já existe: a repetição só tem o que entregar.
    expect(await apply(input)).toBe(true);
    expect((await membership(a.tenantId, a.userId)).default_unit_id).toBe(a.unitId);
  });

  it("não grava unidade inativa", async () => {
    const inactiveId = uuidv7();
    await db.admin.query(
      "insert into units (id, tenant_id, name, status) values ($1, $2, 'Fechada', 'inactive')",
      [inactiveId, a.tenantId],
    );
    await db.admin.query(
      "update memberships set default_unit_id = $3 where tenant_id = $1 and user_id = $2",
      [a.tenantId, a.userId, a.unitId],
    );
    const id = await openChoice("unit");
    const done = await apply({
      tenantId: a.tenantId,
      userId: a.userId,
      questionId: id,
      target: "unit",
      chosenId: inactiveId,
      now: NOW,
    });
    expect(done).toBe(false);
    expect((await membership(a.tenantId, a.userId)).default_unit_id).toBe(a.unitId);
  });

  it("não grava unidade fora das unidades de acesso do vínculo", async () => {
    const userId = uuidv7();
    const membershipId = uuidv7();
    await db.admin.query("insert into users (id, name, phone_e164) values ($1, 'Staff', $2)", [
      userId,
      "+5511955550001",
    ]);
    await db.admin.query(
      "insert into memberships (id, tenant_id, user_id, role, default_unit_id) values ($1, $2, $3, 'staff', $4)",
      [membershipId, a.tenantId, userId, a.unitId],
    );
    await db.admin.query(
      "insert into membership_units (id, tenant_id, membership_id, unit_id) values ($1, $2, $3, $4)",
      [uuidv7(), a.tenantId, membershipId, a.unitId],
    );
    const id = await openChoice("unit", userId);
    const done = await apply({
      tenantId: a.tenantId,
      userId,
      questionId: id,
      target: "unit",
      chosenId: praiaId,
      now: NOW,
    });
    expect(done).toBe(false);
    expect((await membership(a.tenantId, userId)).default_unit_id).toBe(a.unitId);
    expect((await questionStatus(id)).status).toBe("open");
  });

  it("não aceita unidade de outro restaurante", async () => {
    const id = await openChoice("unit");
    const done = await apply({
      tenantId: a.tenantId,
      userId: a.userId,
      questionId: id,
      target: "unit",
      chosenId: b.unitId,
      now: NOW,
    });
    expect(done).toBe(false);
    expect((await questionStatus(id)).status).toBe("open");
  });

  it("trocar empresa marca só o vínculo escolhido", async () => {
    const id = await openChoice("tenant");
    const done = await apply({
      tenantId: a.tenantId,
      userId: a.userId,
      questionId: id,
      target: "tenant",
      chosenId: b.tenantId,
      now: NOW,
    });
    expect(done).toBe(true);
    expect((await membership(b.tenantId, a.userId)).preferred_at).toEqual(NOW);
    expect((await membership(a.tenantId, a.userId)).preferred_at).toBeNull();
  });

  it("a escolha passa a valer no SenderDirectory", async () => {
    const found = await createSenderDirectory(createDatabase(db.ingest)).findMemberships([a.phone]);
    const chosen = found.find((m) => m.tenantId === b.tenantId);
    expect(chosen?.preferredAt).toEqual(NOW);
    expect(found.find((m) => m.tenantId === a.tenantId)?.preferredAt).toBeNull();
  });

  it("não grava empresa em que a pessoa não tem vínculo ativo", async () => {
    const c = await createTenant(db.admin, "Restaurante C");
    const id = await openChoice("tenant");
    const done = await apply({
      tenantId: a.tenantId,
      userId: a.userId,
      questionId: id,
      target: "tenant",
      chosenId: c.tenantId,
      now: NOW,
    });
    expect(done).toBe(false);
    expect((await questionStatus(id)).status).toBe("open");
    expect((await membership(c.tenantId, c.userId)).preferred_at).toBeNull();
  });

  it("pergunta que já foi fechada não grava nada", async () => {
    const id = await openChoice("unit");
    await db.admin.query("update pending_questions set status = 'cancelled' where id = $1", [id]);
    await db.admin.query(
      "update memberships set default_unit_id = $3 where tenant_id = $1 and user_id = $2",
      [a.tenantId, a.userId, a.unitId],
    );
    const done = await apply({
      tenantId: a.tenantId,
      userId: a.userId,
      questionId: id,
      target: "unit",
      chosenId: praiaId,
      now: NOW,
    });
    expect(done).toBe(false);
    expect((await membership(a.tenantId, a.userId)).default_unit_id).toBe(a.unitId);
  });

  it("nunca mexe no vínculo de outra pessoa", async () => {
    const other = await membership(a.tenantId, uuidv7());
    expect(other).toBeUndefined();
    const manager = (
      await db.admin.query(
        "select default_unit_id from memberships where tenant_id = $1 and role = 'manager'",
        [a.tenantId],
      )
    ).rows[0] as { default_unit_id: string };
    expect(manager.default_unit_id).toBe(a.unitId);
  });
});

describe("colunas novas", () => {
  it("pending_questions.kind recusa valor fora da lista", async () => {
    await expect(
      db.admin.query(
        `insert into pending_questions (id, tenant_id, user_id, inbound_message_id, draft, question, expires_at, kind)
         values ($1, $2, $3, $4, '{}', 'q', $5, 'outro')`,
        [uuidv7(), b.tenantId, b.userId, b.inboundMessageId, FUTURE],
      ),
    ).rejects.toThrow(/pending_questions_kind_check/);
  });
});

describe("fechamento da lista com mais de uma resposta (DE-26)", () => {
  /** Resposta posterior à mensagem do fixture, do mesmo colaborador. */
  async function laterMessage() {
    const id = uuidv7();
    await db.admin.query(
      `insert into inbound_messages (id, tenant_id, user_id, wa_message_id, type, raw, received_at)
       select $1, tenant_id, $3, $2, 'text', '{}'::jsonb, received_at + interval '1 second'
       from inbound_messages where id = $4`,
      [id, `later-${id}`, a.userId, a.inboundMessageId],
    );
    return id;
  }
  const close = (questionId: string, messageId: string) =>
    createTenantConversationRepo(createDatabase(db.app)).closeAnsweredChoice({
      tenantId: a.tenantId,
      userId: a.userId,
      questionId,
      messageId,
    });

  it("a confirmação antiga não fecha em nome da resposta mais nova; a nova fecha", async () => {
    const id = await openChoice("unit");
    const later = await laterMessage();
    expect(await apply(unitChoice(id))).toBe(true);
    expect(await apply(unitChoice(id), later)).toBe(true);
    await close(id, a.inboundMessageId);
    expect(await questionStatus(id)).toMatchObject({ status: "open" });
    await close(id, later);
    expect(await questionStatus(id)).toMatchObject({ status: "answered" });
  });

  it("fechamento que espera a trava enxerga a resposta gravada nela", async () => {
    const id = await openChoice("unit");
    const later = await laterMessage();
    expect(await apply(unitChoice(id))).toBe(true);
    const writer = await db.admin.connect();
    try {
      await writer.query("begin");
      await writer.query("select 1 from pending_questions where id = $1 for update", [id]);
      const closing = close(id, a.inboundMessageId);
      await untilBlocked();
      await writer.query(
        `insert into pending_questions
           (id, tenant_id, user_id, inbound_message_id, draft, question, status, expires_at)
         values ($1, $2, $3, $4, $5::jsonb, 'x', 'answered', now())`,
        [
          uuidv7(),
          a.tenantId,
          a.userId,
          later,
          JSON.stringify({ kind: "correction_delivery", choice: { questionId: id } }),
        ],
      );
      await writer.query("commit");
      await closing;
    } finally {
      writer.release();
    }
    expect(await questionStatus(id)).toMatchObject({ status: "open" });
  });

  it("origem desativada antes da gravação: só o vínculo do destino muda", async () => {
    const id = await openChoice("tenant");
    const before = await membership(a.tenantId, a.userId);
    await db.admin.query(
      "update memberships set status='deactivated', deactivated_at=now() where tenant_id=$1 and user_id=$2",
      [a.tenantId, a.userId],
    );
    try {
      expect(await apply({ ...unitChoice(id), target: "tenant", chosenId: b.tenantId })).toBe(true);
      expect((await membership(b.tenantId, a.userId)).preferred_at).not.toBeNull();
      expect(await membership(a.tenantId, a.userId)).toEqual(before);
    } finally {
      await db.admin.query(
        "update memberships set status='active', deactivated_at=null where tenant_id=$1 and user_id=$2",
        [a.tenantId, a.userId],
      );
    }
  });
});

it("R16 Q1 troca antiga não passa por cima da pergunta aberta entre a leitura e a gravação", async () => {
  const add = async (ago: string) => {
    const id = uuidv7();
    await db.admin.query(
      `insert into inbound_messages (id, tenant_id, user_id, wa_message_id, type, raw, received_at)
       values ($1, $2, $3, $4, 'text', '{}', now() - $5::interval)`,
      [id, a.tenantId, a.userId, `wamid.${id}`, ago],
    );
    return id;
  };
  const insert = `insert into pending_questions
    (id, tenant_id, user_id, inbound_message_id, draft, question, kind, expires_at)
    values ($1, $2, $3, $4, '{}', $5, 'clarify', now() + interval '1 day')`;
  await db.admin.query("delete from pending_questions where user_id=$1", [a.userId]);
  const [oldest, switching, newest] = [
    await add("3 minutes"),
    await add("2 minutes"),
    await add("1 minute"),
  ];
  const [previous, newer] = [uuidv7(), uuidv7()];
  await db.admin.query(insert, [previous, a.tenantId, a.userId, oldest, "antiga"]);

  // A outra transação segura a linha antiga: a troca passa da leitura e para na atualização.
  const other = await db.admin.connect();
  try {
    await other.query("begin");
    const holder = (await other.query("select pg_backend_pid() as pid")).rows[0].pid;
    await other.query("update pending_questions set status='cancelled' where id=$1", [previous]);
    await other.query(insert, [newer, a.tenantId, a.userId, newest, "nova"]);
    const { draft, text } = buildChoice("unit", [
      { id: a.unitId, label: "Matriz" },
      { id: praiaId, label: "Praia" },
    ]);
    const opening = store().open({
      tenantId: a.tenantId,
      userId: a.userId,
      inboundMessageId: switching,
      id: uuidv7(),
      draft,
      question: text,
      expiresAt: FUTURE,
    });
    // Se a barreira falhar, o rollback solta a troca e o erro dela não fica sem dono.
    opening.catch(() => undefined);
    // Alguém parado por causa desta transação, e não uma espera qualquer do banco.
    await expect
      .poll(
        async () =>
          (
            await db.admin.query(
              "select count(*)::int as n from pg_stat_activity where $1 = any(pg_blocking_pids(pid))",
              [holder],
            )
          ).rows[0].n,
      )
      .toBeGreaterThan(0);
    await other.query("commit");
    expect(await opening).toBe(false);
  } finally {
    await other.query("rollback");
    other.release();
  }
  expect((await questionStatus(newer)).status).toBe("open");
});

describe("R18 F3 a troca não substitui a pergunta que ainda vale", () => {
  const clear = () => db.admin.query("delete from pending_questions where user_id=$1", [a.userId]);
  /** Mensagem do dono de A que chegou há `minutes` minutos. */
  async function message(status: string, minutes: number) {
    const id = uuidv7();
    await db.admin.query(
      `insert into inbound_messages (id, tenant_id, user_id, wa_message_id, type, raw, status, received_at)
       values ($1, $2, $3, $4, 'text', '{}', $5, now() - make_interval(mins => $6))`,
      [id, a.tenantId, a.userId, `wamid.${id}`, status, minutes],
    );
    return id;
  }
  async function question(origin: string, kind = "clarify", expires = "1 day") {
    const id = uuidv7();
    await db.admin.query(
      `insert into pending_questions
         (id, tenant_id, user_id, inbound_message_id, draft, question, kind, expires_at)
       values ($1, $2, $3, $4, '{}', 'Qual foi o valor?', $5, now() + $6::interval)`,
      [id, a.tenantId, a.userId, origin, kind, expires],
    );
    return id;
  }
  /** A pergunta saiu há `minutes` minutos. */
  const deliver = (origin: string, minutes = 0) =>
    db.admin.query(
      `insert into outbound_messages
         (id, tenant_id, inbound_message_id, wa_message_id, to_wa_id, text, purpose, created_at)
       values ($1, $2, $3, $4, '5511900000000', 'Qual foi o valor?', 'question',
         now() - make_interval(mins => $5))`,
      [uuidv7(), a.tenantId, origin, `out.${uuidv7()}`, minutes],
    );
  const openFrom = (inboundMessageId: string, id = uuidv7()) => {
    const { draft, text } = buildChoice("unit", [
      { id: a.unitId, label: "Matriz" },
      { id: praiaId, label: "Praia" },
    ]);
    return store().open({
      tenantId: a.tenantId,
      userId: a.userId,
      inboundMessageId,
      id,
      draft,
      question: text,
      expiresAt: FUTURE,
    });
  };
  const openRows = async () =>
    (
      await db.admin.query(
        "select id from pending_questions where user_id=$1 and status='open' order by id",
        [a.userId],
      )
    ).rows.map((row) => row.id as string);
  const pidOf = async (client: PoolClient) =>
    (await client.query("select pg_backend_pid() as pid")).rows[0]?.pid as number;
  /** Conexões paradas por causa de `pid`. */
  const waitingFor = async (pid: number) =>
    (
      await db.admin.query(
        "select pid from pg_stat_activity where wait_event_type='Lock' and $1 = any(pg_blocking_pids(pid))",
        [pid],
      )
    ).rows.map((row) => row.pid as number);
  const untilWaiting = (pid: number) =>
    expect.poll(async () => (await waitingFor(pid)).length).toBeGreaterThan(0);
  /** Outra conexão, com transação aberta, que sempre é devolvida. */
  async function holding(run: (other: PoolClient, pid: number) => Promise<void>) {
    const other = await db.admin.connect();
    try {
      await other.query("begin");
      await run(other, await pidOf(other));
    } finally {
      await other.query("rollback");
      other.release();
    }
  }
  /** O erro só interessa a quem espera a promessa; se a barreira falhar antes, não vaza. */
  const started = <T>(promise: Promise<T>) => {
    promise.catch(() => undefined);
    return promise;
  };

  it.each([
    ["não entregue, origem recebida", "received", "clarify", false, "1 day", false, "open"],
    ["não entregue, origem em curso", "processing", "clarify", false, "1 day", false, "open"],
    ["entregue, origem concluída", "processed", "clarify", true, "1 day", false, "open"],
    ["não entregue, origem falhou", "failed", "clarify", false, "1 day", true, "expired"],
    ["não entregue, origem encerrada", "processed", "clarify", false, "1 day", true, "expired"],
    ["entregue e vencida", "processed", "clarify", true, "-1 minute", true, "cancelled"],
    ["não entregue e vencida", "processing", "clarify", false, "-1 minute", true, "expired"],
    ["lista anterior", "processing", "choice", false, "1 day", true, "cancelled"],
  ] as const)("R18 F3 pergunta %s", async (_, origin, kind, delivered, expires, opened, status) => {
    await clear();
    const asked = await message(origin, 3);
    const old = await question(asked, kind, expires);
    if (delivered) await deliver(asked, 2);
    const id = uuidv7();
    expect(await openFrom(await message("processing", 1), id)).toBe(opened);
    expect((await questionStatus(old)).status).toBe(status);
    expect(await openRows()).toEqual([opened ? id : old]);
  });

  it("R18 F3 origem retomada pela equipe enquanto a troca abre: a pergunta fica", async () => {
    await clear();
    const origin = await message("failed", 3);
    const old = await question(origin);
    const switching = await message("processing", 1);
    await holding(async (other, pid) => {
      await other.query("update inbound_messages set status='received' where id=$1", [origin]);
      const opening = started(openFrom(switching));
      await untilWaiting(pid);
      await other.query("commit");
      expect(await opening).toBe(false);
    });
    expect(await openRows()).toEqual([old]);
  });

  it.each(["clarify", "choice"])(
    "R18 F3 pergunta (%s) entregue enquanto a troca espera a trava dela: fica",
    async (kind) => {
      await clear();
      const origin = await message("failed", 3);
      const old = await question(origin, kind);
      const switching = await message("processing", 1);
      await holding(async (other, pid) => {
        await other.query("select 1 from pending_questions where id=$1 for update", [old]);
        const opening = started(openFrom(switching));
        await untilWaiting(pid);
        await deliver(origin);
        // A linha da pergunta não muda: só outra tabela conta que ela saiu.
        await other.query("commit");
        expect(await opening).toBe(false);
      });
      expect(await openRows()).toEqual([old]);
    },
  );

  it("R18 F3 com a troca gravada, a origem só é retomada depois e já vê o desfecho", async () => {
    await clear();
    const origin = await message("failed", 3);
    const old = await question(origin);
    const switching = await message("processing", 1);
    const id = uuidv7();
    const requeue = await db.admin.connect();
    try {
      const requeuePid = await pidOf(requeue);
      await holding(async (other, pid) => {
        // Para a troca no fim, na chave estrangeira da lista: a pergunta antiga já foi encerrada.
        await other.query("select 1 from inbound_messages where id=$1 for update", [switching]);
        const opening = started(openFrom(switching, id));
        await untilWaiting(pid);
        const [openPid] = await waitingFor(pid);
        const resumed = started(
          requeue.query("update inbound_messages set status='received' where id=$1", [origin]),
        );
        await expect.poll(() => waitingFor(openPid as number)).toEqual([requeuePid]);
        await other.query("commit");
        expect(await opening).toBe(true);
        await resumed;
      });
    } finally {
      requeue.release();
    }
    expect((await questionStatus(old)).status).toBe("expired");
    expect(await openRows()).toEqual([id]);
  });

  it("R18 F3 mesma ordem de travas de quem processa a origem: sem impasse", async () => {
    await clear();
    const origin = await message("processing", 3);
    const old = await question(origin);
    const switching = await message("processing", 1);
    const id = uuidv7();
    await holding(async (other, pid) => {
      await other.query("select 1 from inbound_messages where id=$1 for update", [origin]);
      const opening = started(openFrom(switching, id));
      await untilWaiting(pid);
      await other.query("update pending_questions set status='cancelled' where id=$1", [old]);
      await other.query("commit");
      expect(await opening).toBe(true);
    });
    expect((await questionStatus(old)).status).toBe("cancelled");
    expect(await openRows()).toEqual([id]);
  });

  it("R18 F3 duas trocas abrindo ao mesmo tempo: uma lista só", async () => {
    await clear();
    const [first, second] = [await message("processing", 2), await message("processing", 1)];
    const [one, two] = [uuidv7(), uuidv7()];
    await holding(async (other, pid) => {
      await other.query("select 1 from inbound_messages where id=$1 for update", [first]);
      const opening = started(openFrom(first, one));
      await untilWaiting(pid);
      const [openPid] = await waitingFor(pid);
      const rival = started(openFrom(second, two));
      await untilWaiting(openPid as number);
      await other.query("commit");
      expect(await Promise.all([opening, rival])).toEqual([true, false]);
    });
    expect(await openRows()).toEqual([one]);
  });

  it("R18 F3 lançamento e troca abrindo ao mesmo tempo: fica a pergunta do lançamento", async () => {
    await clear();
    const [asking, switching] = [await message("processing", 2), await message("processing", 1)];
    const asked = uuidv7();
    await holding(async (other, pid) => {
      await other.query(
        `insert into pending_questions
           (id, tenant_id, user_id, inbound_message_id, draft, question, kind, expires_at)
         values ($1, $2, $3, $4, '{}', 'Qual foi o valor?', 'clarify', now() + interval '1 day')`,
        [asked, a.tenantId, a.userId, asking],
      );
      const opening = started(openFrom(switching));
      await untilWaiting(pid);
      await other.query("commit");
      expect(await opening).toBe(false);
    });
    expect(await openRows()).toEqual([asked]);
  });
});
