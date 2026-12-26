import {
  effectiveAccount,
  type NewCompany,
  normalizeBrazilianPhone,
  resolveSender,
  validateSignupInput,
} from "@app/core";
import { afterAll, beforeAll, expect, it } from "vitest";
import { assertWritableIn } from "../src/account-write";
import { createDatabase, withTenant } from "../src/client";
import { createInboundIngestRepo } from "../src/inbound-ingest-repo";
import { loadPanelMemberships } from "../src/panel-access-store";
import { createSignupRepo } from "../src/signup-repo";
import { lockAccount, readAccountAt, readAccountForInbound } from "../src/subscription-repo";
import { uuidv7 } from "../src/uuid";
import { asTenant, attempt, startTestDatabase, type TestDatabase } from "./database";
import { createTenant } from "./fixtures";
import { migrateAll, migrateUpTo } from "./staged-migrations";

let db: TestDatabase;
beforeAll(async () => {
  db = await startTestDatabase();
});
afterAll(async () => db?.stop());

it("o ingresso não espera uma troca de telefone sem commit e fixa o titular ainda visível", async () => {
  const f = await writer();
  const holder = await db.admin.connect();
  try {
    await holder.query("begin");
    await holder.query("update users set phone_e164=null where id=$1", [f.userId]);
    let done = false;
    const pending = receive(f.phone).finally(() => {
      done = true;
    });
    await expect
      .poll(
        async () =>
          done ||
          (
            await holder.query(
              "select 1 from pg_stat_activity where pg_backend_pid()=any(pg_blocking_pids(pid))",
            )
          ).rowCount !== 0,
        { timeout: 10_000 },
      )
      .toBe(true);
    const beforeCommit = done;
    await holder.query("commit");
    const message = await pending;
    expect(beforeCommit).toBe(true);
    expect(await routesAt(f.userId, message)).toMatchObject([{ tenant_id: f.tenantId }]);
  } finally {
    await holder.query("rollback");
    holder.release();
  }
});

async function receive(waId: string | null, waMessageId = uuidv7()) {
  const [stored] = await createInboundIngestRepo(createDatabase(db.ingest)).saveMessages([
    { waMessageId, waId, waUserId: null, type: "text", text: "Pedido", raw: {} },
  ]);
  if (!stored) throw new Error("mensagem ausente");
  return stored.id;
}

const routesAt = async (userId: string, messageId: string) =>
  (await db.ingest.query("select * from subscription_routes_at($1,$2)", [userId, messageId])).rows;

it("o titular e o snapshot usam a mesma visão mesmo com commit durante o INSERT", async () => {
  const f = await writer();
  const holder = await db.admin.connect();
  // A barreira de teste roda depois da avaliação dos valores e antes de preserve_inbound_route.
  await db.admin.query(`
    create function pause_ingress() returns trigger language plpgsql as $$
    begin
      perform pg_advisory_xact_lock(4199);
      return new;
    end $$;
    create trigger pause_ingress before insert on inbound_messages
      for each row execute function pause_ingress();
  `);
  try {
    await holder.query("begin");
    const {
      rows: [change],
    } = await holder.query("select pg_current_xact_id()::text as xid, pg_advisory_xact_lock(4199)");
    await holder.query("update users set phone_e164=null where id=$1", [f.userId]);
    await holder.query("update memberships set preferred_at=now() where id=$1", [
      f.actor.membershipId,
    ]);
    const pending = receive(f.phone);
    await expect
      .poll(
        async () =>
          (
            await holder.query(
              "select 1 from pg_locks where locktype='advisory' and objid=4199 and not granted",
            )
          ).rowCount,
        { timeout: 10_000 },
      )
      .toBe(1);
    await holder.query("commit");
    const id = await pending;
    const evidence = await db.admin.query(
      `select arrival_user_id, pg_visible_in_snapshot($2::xid8,arrival_snapshot::pg_snapshot) as visible
       from inbound_messages where id=$1`,
      [id, change.xid],
    );
    expect(evidence.rows).toEqual([{ arrival_user_id: f.userId, visible: false }]);
    expect(await routesAt(f.userId, id)).toMatchObject([{ snapshot: { preferredAt: null } }]);
  } finally {
    await holder.query("rollback");
    holder.release();
    await db.admin.query(
      "drop trigger pause_ingress on inbound_messages; drop function pause_ingress()",
    );
  }
});

it.each([
  ["ativação", "nome"],
  ["ativação", "vínculo"],
  ["inclusão", "nome"],
  ["inclusão", "vínculo"],
] as const)(
  "recompõe a citação na %s concorrente ao renome, com commit de %s primeiro",
  async (mode, first) => {
    const a = await writer();
    const b = await writer();
    await db.admin.query("update memberships set preferred_at=now() where id=$1", [
      a.actor.membershipId,
    ]);
    const membershipId = uuidv7();
    const add = `insert into memberships(id,tenant_id,user_id,role,status,all_units)
   values ($1,$2,$3,'manager',$4,true)`;
    if (mode === "ativação")
      await db.admin.query(add, [membershipId, b.tenantId, a.userId, "deactivated"]);
    const rename = await db.admin.connect();
    const activate = await db.admin.connect();
    try {
      await rename.query("begin");
      await activate.query("begin");
      await rename.query("update units set name='Jangada' where id=$1", [b.unitId]);
      if (mode === "ativação")
        await activate.query("update memberships set status='active' where id=$1", [membershipId]);
      else await activate.query(add, [membershipId, b.tenantId, a.userId, "active"]);
      const before = await receive(a.phone);
      await (first === "nome" ? rename : activate).query("commit");
      const middle = await receive(a.phone);
      await (first === "nome" ? activate : rename).query("commit");
      const after = await receive(a.phone);
      for (const [messageId, expected] of [
        [before, a.tenantId],
        [middle, a.tenantId],
        [after, b.tenantId],
      ] as const) {
        const rows = await routesAt(a.userId, messageId);
        const candidates = rows.map(({ tenant_id, membership_id, snapshot: s }) => ({
          ...s,
          tenantId: tenant_id,
          membershipId: membership_id,
          userId: a.userId,
          tenantUnitIds: s.unitIds,
          preferredAt: s.preferredAt ? new Date(s.preferredAt) : null,
          createdAt: new Date(s.createdAt),
        }));
        expect(resolveSender(candidates, { text: "Compra na Jangada" })).toMatchObject({
          kind: "known",
          sender: { tenantId: expected },
        });
        if (messageId === middle) {
          const bRow = rows.find((r) => r.tenant_id === b.tenantId);
          if (first === "nome" && mode === "inclusão") expect(bRow).toBeUndefined();
          else
            expect(bRow.snapshot).toMatchObject({
              status: first === "nome" ? "deactivated" : "active",
              tenantUnits: [{ name: first === "nome" ? "Jangada" : "Matriz" }],
            });
        }
      }
    } finally {
      await rename.query("rollback");
      await activate.query("rollback");
      rename.release();
      activate.release();
    }
  },
);

async function managerOf(tenantId: string) {
  return (
    await db.admin.query(
      "select m.id,m.user_id,u.phone_e164 from memberships m join users u on u.id=m.user_id where m.tenant_id=$1 and m.role='manager'",
      [tenantId],
    )
  ).rows[0];
}

it("após troca de titular, registra a recusa sem redirecionar nem liberar a mensagem", async () => {
  const f = await writer();
  const replacement = await writer();
  const manager = await managerOf(f.tenantId);
  const routed = await receive(manager.phone_e164);
  const pending = await receive(manager.phone_e164);
  const assign = (id: string, userId: string) =>
    db.ingest.query(
      "update inbound_messages set tenant_id=$2,user_id=$3,routed_membership_id=$4 where id=$1",
      [id, f.tenantId, userId, manager.id],
    );
  expect((await assign(routed, manager.user_id)).rowCount).toBe(1);
  await db.admin.query("update memberships set user_id=$2 where id=$1", [
    manager.id,
    replacement.userId,
  ]);
  // Uma nova atribuição exige tanto a prova da chegada quanto a titularidade atual.
  for (const userId of [manager.user_id, replacement.userId]) {
    await expect(assign(pending, userId)).rejects.toMatchObject({ code: "23514" });
  }
  await db.ingest.query("update inbound_messages set write_blocked=true where id=$1", [routed]);
  const finished = await db.ingest.query(
    `update inbound_messages set status='processed' where id=$1
     returning tenant_id,user_id,routed_membership_id,write_blocked,status`,
    [routed],
  );
  expect(finished.rows).toEqual([
    {
      tenant_id: f.tenantId,
      user_id: manager.user_id,
      routed_membership_id: manager.id,
      write_blocked: true,
      status: "processed",
    },
  ]);
  await expect(assign(routed, replacement.userId)).rejects.toMatchObject({ code: "23514" });
  await expect(
    db.ingest.query("update inbound_messages set write_blocked=false where id=$1", [routed]),
  ).rejects.toMatchObject({ code: "23514" });
});

it("mudança de titular preserva somente a rota do titular histórico", async () => {
  const f = await writer();
  const replacement = await writer();
  const manager = await managerOf(f.tenantId);
  const oldMessage = await receive(manager.phone_e164);
  const earlier = await receive(replacement.phone);
  await db.admin.query("update memberships set user_id=$2 where id=$1", [
    manager.id,
    replacement.userId,
  ]);
  expect(await routesAt(manager.user_id, oldMessage)).toMatchObject([
    { membership_id: manager.id },
  ]);
  expect(await routesAt(replacement.userId, earlier)).toHaveLength(1);
  expect(await routesAt(manager.user_id, await receive(manager.phone_e164))).toEqual([]);
  expect(await routesAt(replacement.userId, await receive(replacement.phone))).toHaveLength(2);
});

it("trocar a chave do par remove o acesso antigo e inclui o novo até o DELETE", async () => {
  const f = await writer();
  const g = await managerOf(f.tenantId);
  const unitId = uuidv7();
  await db.admin.query("insert into units (id,tenant_id,name) values($1,$2,'Extra')", [
    unitId,
    f.tenantId,
  ]);
  const before = await receive(g.phone_e164);
  await db.admin.query("update membership_units set unit_id=$2 where membership_id=$1", [
    g.id,
    unitId,
  ]);
  const changed = await receive(g.phone_e164);
  await db.admin.query("delete from membership_units where membership_id=$1", [g.id]);
  const after = await receive(g.phone_e164);
  for (const [message, ids] of [
    [before, [f.unitId]],
    [changed, [unitId]],
    [after, []],
  ] as const) {
    expect((await routesAt(g.user_id, message))[0].snapshot.unitIds).toEqual(ids);
  }
});

it("preserva empresa, nome da unidade e apelido citáveis na chegada, mesmo após renomeação", async () => {
  const f = await writer();
  await db.admin.query("update tenants set name='Maré' where id=$1", [f.tenantId]);
  await db.admin.query("update units set name='Lagoa',aliases='{orla}' where id=$1", [f.unitId]);
  const message = await receive(f.phone);
  await db.admin.query("update tenants set name='Sol' where id=$1", [f.tenantId]);
  const between = await receive(f.phone);
  await db.admin.query("update units set name='Praia' where id=$1", [f.unitId]);
  const renamed = await receive(f.phone);
  await db.admin.query("update units set aliases='{areia}' where id=$1", [f.unitId]);
  for (const [id, tenantName, name, alias] of [
    [message, "Maré", "Lagoa", "orla"],
    [between, "Sol", "Lagoa", "orla"],
    [renamed, "Sol", "Praia", "orla"],
    [await receive(f.phone), "Sol", "Praia", "areia"],
  ] as const) {
    expect(await routesAt(f.userId, id)).toMatchObject([
      {
        tenant_id: f.tenantId,
        snapshot: {
          tenantName,
          tenantUnits: [{ id: f.unitId, name, aliases: [alias], status: "active" }],
        },
      },
    ]);
  }
});

it("não transfere uma mensagem nem reentrega a um novo titular do número", async () => {
  const a = await writer(),
    b = await writer();
  const waMessageId = uuidv7();
  const received = await receive(a.phone, waMessageId);
  await db.admin.query("update users set phone_e164=null where id=$1", [a.userId]);
  await db.admin.query("update users set phone_e164=$2 where id=$1", [b.userId, a.phone]);
  expect(await receive(a.phone, waMessageId)).toBe(received);
  expect(await routesAt(b.userId, received)).toEqual([]);
  expect(await routesAt(b.userId, await receive(a.phone))).toMatchObject([
    { tenant_id: b.tenantId },
  ]);
});

it("a ambiguidade com e sem nono dígito e a ausência de titular não se resolvem retroativamente", async () => {
  const a = await writer(),
    b = await writer();
  const number = "551187654321";
  const unknown = await receive(number);
  await db.admin.query("update users set phone_e164='+5511987654321' where id=$1", [a.userId]);
  const unambiguous = await receive(number);
  await db.admin.query("update users set phone_e164='+551187654321' where id=$1", [b.userId]);
  const ambiguous = await receive(number);
  await db.admin.query("update users set phone_e164=null where id=$1", [b.userId]);
  expect(await routesAt(a.userId, unambiguous)).toMatchObject([{ tenant_id: a.tenantId }]);
  for (const id of [unknown, ambiguous, await receive(null), await receive("invalido")]) {
    expect(await routesAt(a.userId, id)).toEqual([]);
  }
});

it("com instantes iguais, vence o último retrato em cada histórico mesmo com UUID menor", async () => {
  const f = await writer();
  const at = new Date("2020-01-01T12:00:00Z");
  await db.admin.query("delete from subscription_routing where tenant_id=$1 and membership_id=$2", [
    f.tenantId,
    f.actor.membershipId,
  ]);
  for (const [id, status] of [
    ["01909999-0000-7000-8000-000000000000", "active"],
    ["01901111-0000-7000-8000-000000000000", "read_only"],
  ]) {
    const snapshot = JSON.stringify({
      status,
      restrictionReason: null,
      canceledAt: null,
      billing: { kind: "unresolved" },
    });
    await db.admin.query(
      "insert into subscription_intervals(id,tenant_id,valid_from,snapshot) values($1,$2,$3,$4)",
      [id, f.tenantId, at, snapshot],
    );
    await db.admin.query(
      "insert into subscription_routing(id,tenant_id,membership_id,user_id,valid_from,snapshot) values($1,$2,$3,$4,$5,$6)",
      [
        id,
        f.tenantId,
        f.actor.membershipId,
        f.userId,
        at,
        JSON.stringify({ status: status === "active" ? "active" : "deactivated", allUnits: true }),
      ],
    );
  }
  const message = await receive(f.phone);
  const history = await withTenant(createDatabase(db.app), f.tenantId, (tx) =>
    readAccountAt(tx, f.tenantId, at),
  );
  expect(history?.status).toBe("read_only");
  expect(await routesAt(f.userId, message)).toMatchObject([
    { snapshot: { status: "deactivated" } },
  ]);
});

it("app_auth não pode sondar vencimentos fornecendo um relógio arbitrário", async () => {
  const f = await writer();
  await expect(
    db.auth.query("select panel_account_access($1,$2,now())", [f.actor.membershipId, f.userId]),
  ).rejects.toMatchObject({ code: "42883" });
});

it("em D91 mantém as unidades reais e só tolera entrega, reversão e suporte para o dono", async () => {
  const f = await writer();
  await db.admin.query("update tenants set status='canceled' where id=$1", [f.tenantId]);
  await db.admin.query(
    "update subscriptions set canceled_at='2026-01-01T12:00Z',cancellation_id=$2,canceled_by=$3,cancellation_reason='other' where tenant_id=$1",
    [f.tenantId, uuidv7(), f.userId],
  );
  const auth = createDatabase(db.auth);
  const now = () => new Date("2026-04-02T03:00:00Z");
  const ordinary = await loadPanelMemberships(auth, f.userId, {
    now: () => new Date("2026-04-02T02:59:59Z"),
  });
  expect(ordinary[0]?.limitedAccess).toBeUndefined();
  expect(await loadPanelMemberships(auth, f.userId, { now })).toMatchObject([
    { limitedAccess: true, unitIds: [f.unitId], accountStatus: "canceled" },
  ]);
  const invoke = (intent: Parameters<typeof assertWritableIn>[3]) =>
    withTenant(createDatabase(db.app), f.tenantId, (tx) =>
      assertWritableIn(tx, f.tenantId, f.actor, intent, { now }),
    );
  for (const action of ["read", "business_write", "full_export"] as const)
    await expect(invoke(action)).rejects.toMatchObject({ reason: "canceled" });
  for (const action of ["delivery", "reverse", "support_revoke"] as const)
    await expect(invoke(action)).resolves.toBeUndefined();
  await db.admin.query("update tenants set status='closed' where id=$1", [f.tenantId]);
  await expect(invoke("reverse")).rejects.toMatchObject({ reason: "closed" });
  expect(
    (await db.internal.query("select lock_trial_subscription($1) as eligible", [f.tenantId])).rows,
  ).toEqual([{ eligible: false }]);
  await asTenant(db.app, f.tenantId, async (c) => {
    expect(
      (await c.query("update tenants set status='active' where id=$1", [f.tenantId])).rowCount,
    ).toBe(0);
  });
});

it("só o vínculo ativo da própria empresa sem unidade pode usar a autoridade restrita", async () => {
  const f = await writer();
  const restricted = {
    kind: "owner_no_unit" as const,
    membershipId: f.actor.membershipId,
    userId: f.userId,
  };
  const invoke = (intent: Parameters<typeof assertWritableIn>[3]) =>
    withTenant(createDatabase(db.app), f.tenantId, (tx) =>
      assertWritableIn(tx, f.tenantId, restricted, intent, { now: () => new Date() }),
    );
  await expect(invoke("subscription")).rejects.toMatchObject({ reason: "forbidden" });
  await db.admin.query("update units set status='inactive' where tenant_id=$1", [f.tenantId]);
  await expect(invoke("subscription")).resolves.toBeUndefined();
  await expect(invoke("business_write")).rejects.toMatchObject({ reason: "forbidden" });
  await expect(invoke("support_revoke")).rejects.toMatchObject({ reason: "forbidden" });
  await db.admin.query("update memberships set role='manager' where id=$1", [f.actor.membershipId]);
  await expect(invoke("subscription")).rejects.toMatchObject({ reason: "forbidden" });
});

it("empresa sem assinatura não permite escrita e contexto cruzado não ganha trava", async () => {
  const f = await writer();
  const missing = uuidv7();
  await db.admin.query("insert into tenants(id,name) values($1,'Incompleta')", [missing]);
  for (const id of [missing, f.tenantId])
    await expect(
      withTenant(createDatabase(db.app), missing, (tx) => lockAccount(tx, id)),
    ).rejects.toMatchObject({ reason: "inconsistent" });
});

it("uma mensagem recebida antes do commit mantém o bloqueio e a preferência visíveis na chegada", async () => {
  const f = await writer();
  await db.admin.query("update tenants set status='read_only' where id=$1", [f.tenantId]);
  const other = await db.admin.connect();
  let message: string;
  try {
    await other.query("begin");
    await other.query("update tenants set status='active' where id=$1", [f.tenantId]);
    await other.query("update memberships set preferred_at=now() where id=$1", [
      f.actor.membershipId,
    ]);
    message = await receive(f.phone);
    await other.query("commit");
  } finally {
    await other.query("rollback");
    other.release();
  }
  await db.ingest.query(
    "update inbound_messages set tenant_id=$2,user_id=$3,routed_membership_id=$4,write_blocked=true where id=$1",
    [message, f.tenantId, f.userId, f.actor.membershipId],
  );
  const routes = await db.ingest.query("select * from subscription_routes_at($1::uuid,$2::uuid)", [
    f.userId,
    message,
  ]);
  expect(routes.rows).toMatchObject([{ tenant_id: f.tenantId, snapshot: { preferredAt: null } }]);
  await expect(
    db.ingest.query(
      "insert into inbound_messages(id,tenant_id,user_id,routed_membership_id,wa_message_id,type,raw) values($1,$2,$3,$4,$5,'text','{}')",
      [
        uuidv7(),
        f.tenantId,
        (
          await db.admin.query(
            "select user_id from memberships where tenant_id=$1 and role='manager'",
            [f.tenantId],
          )
        ).rows[0].user_id,
        f.actor.membershipId,
        uuidv7(),
      ],
    ),
  ).rejects.toMatchObject({ code: "23514" });
  const account = await withTenant(createDatabase(db.app), f.tenantId, (tx) =>
    readAccountForInbound(tx, f.tenantId, message),
  );
  expect(account?.status).toBe("read_only");
  for (const column of [
    "arrival_user_id=null",
    "arrival_snapshot=null",
    "received_at=clock_timestamp()",
    "routed_membership_id=null",
  ]) {
    await expect(
      db.ingest.query(`update inbound_messages set ${column} where id=$1`, [message]),
    ).rejects.toMatchObject({ code: "23514" });
  }
  await expect(
    db.ingest.query("update inbound_messages set write_blocked=false where id=$1", [message]),
  ).rejects.toMatchObject({ code: "23514" });
});

it("nega escrita no painel ao vencer o teste mesmo sem reconciliação", async () => {
  const f = await createTenant(db.admin);
  await db.admin.query(
    "update tenants set trial_started_at = '2026-12-01T12:00Z', trial_ends_at = '2026-12-15T12:00Z' where id = $1",
    [f.tenantId],
  );
  expect(
    await loadPanelMemberships(createDatabase(db.auth), f.userId, {
      now: () => new Date("2026-12-15T12:00:00Z"),
    }),
  ).toMatchObject([{ accountStatus: "read_only" }]);
});

it("a migração preserva datas, bloqueios e encerramento sem inventar pagamento para legados", async () => {
  const pool = await db.createEmptyDatabase("old_subscriptions");
  await migrateUpTo(pool, "0035_f10_referral");
  for (const [name, plan, status] of [
    ["a", "trial", "active"],
    ["b", "outro", "active"],
    ["c", "trial", "read_only"],
    ["d", "trial", "canceled"],
    ["e", "trial", "closed"],
    ["f", "professional", "active"],
    ["g", "trial", "active"],
  ]) {
    await pool.query(
      `insert into tenants (id,name,plan,status,trial_started_at,trial_ends_at)
      values ($1,$2,$3,$4,'2026-01-01',case when $2='a' then null else '2027-01-01'::timestamptz end)`,
      [uuidv7(), name, plan, status],
    );
  }
  await pool.query(
    "insert into inbound_messages(id,wa_message_id,type,raw) values($1,'legacy','text','{}')",
    [uuidv7()],
  );
  await migrateAll(pool);
  expect(
    (await pool.query("select arrival_snapshot,arrival_user_id from inbound_messages")).rows,
  ).toEqual([{ arrival_snapshot: null, arrival_user_id: null }]);
  expect(
    (
      await pool.query(
        "select * from subscription_routes_at($1,(select id from inbound_messages))",
        [uuidv7()],
      )
    ).rowCount,
  ).toBe(0);
  expect((await pool.query("select to_regclass('public.subscriptions') as name")).rows).toEqual([
    { name: "subscriptions" },
  ]);
  const result =
    await pool.query(`select name, status, billing_kind, restriction_reason, trial_ends_at is null as missing,
     last_sequence from tenants t join subscriptions s on t.id=s.tenant_id order by name`);
  expect(result.rows.map((row) => Object.values(row))).toEqual([
    ["a", "active", "unresolved", "inconsistent", true, 0],
    ["b", "active", "unresolved", "inconsistent", false, 0],
    ["c", "read_only", "trial", "unknown", false, 0],
    ["d", "canceled", "trial", "inconsistent", false, 0],
    ["e", "closed", "unresolved", null, false, 0],
    ["f", "active", "unresolved", "inconsistent", false, 0],
    ["g", "active", "trial", null, false, 0],
  ]);
  expect((await pool.query("select * from subscription_invoices")).rowCount).toBe(0);
});

async function company(): Promise<NewCompany> {
  const userId = uuidv7();
  const phone = "+5511955551234";
  const email = "pessoa@exemplo.test";
  await db.admin.query("insert into users (id,name,phone_e164,email) values ($1,'Pessoa',$2,$3)", [
    userId,
    phone,
    email,
  ]);
  const form = validateSignupInput(
    {
      owner: { phone },
      company: { tradeName: "Cantina Nova", segment: "restaurant" },
      unit: { name: "Matriz", city: "Maceió", uf: "AL" },
      terms: { accepted: true },
    },
    "existing_user",
  );
  const normalized = normalizeBrazilianPhone(phone);
  if (!form.ok || !normalized.ok) throw new Error("cadastro inválido");
  return {
    input: form.value,
    userId,
    phoneE164ToSet: null,
    expectedContact: { email, phones: normalized.value.lookupCandidates },
    ids: { tenantId: uuidv7(), unitId: uuidv7(), membershipId: uuidv7() },
    now: new Date("2026-12-10T12:00Z"),
    trialEndsAt: new Date("2026-12-24T12:00Z"),
    signupDate: "2026-12-10",
    legal: { terms: "1", privacy: "1", dpa: "1" },
    emailHash: "hash",
    ip: undefined,
    userAgent: undefined,
  };
}

it("cadastro cria a assinatura 1:1 na mesma transação e desfaz tudo se falhar", async () => {
  const input = await company();
  const repo = createSignupRepo(createDatabase(db.auth));
  await expect(
    repo.createCompany({
      ...input,
      expectedContact: { ...input.expectedContact, email: "outro@exemplo.test" },
    }),
  ).resolves.toEqual({ ok: false, error: "contact_changed" });
  expect(
    (await db.admin.query("select id from tenants where id=$1", [input.ids.tenantId])).rowCount,
  ).toBe(0);
  expect((await repo.createCompany(input)).ok).toBe(true);
  expect(await routesAt(input.userId, await receive("+5511955551234"))).toMatchObject([
    {
      tenant_id: input.ids.tenantId,
      snapshot: { tenantName: "Cantina Nova", tenantUnits: [{ name: "Matriz" }] },
    },
  ]);
  expect((await db.admin.query("select to_regclass('public.subscriptions') as name")).rows).toEqual(
    [{ name: "subscriptions" }],
  );
  expect(
    (
      await db.admin.query(
        "select billing_kind,version,last_sequence from subscriptions where tenant_id=$1",
        [input.ids.tenantId],
      )
    ).rows,
  ).toEqual([{ billing_kind: "trial", version: 1, last_sequence: 0 }]);
  await expect(
    db.admin.query("insert into subscriptions(id,tenant_id) values ($1,$2)", [
      uuidv7(),
      input.ids.tenantId,
    ]),
  ).rejects.toMatchObject({ code: "23505" });
});

it("preserva as permissões técnicas e nega mutação do histórico até na própria empresa", async () => {
  const f = await createTenant(db.admin);
  const {
    rows: [member],
  } = await db.admin.query("select id from memberships where tenant_id=$1 and user_id=$2", [
    f.tenantId,
    f.userId,
  ]);
  for (const pool of [db.auth, db.ingest, db.internal]) {
    await expect(
      pool.query("select last_value from subscription_routing_ordinal_seq"),
    ).rejects.toMatchObject({ code: "42501" });
    for (const table of [
      "subscriptions",
      "subscription_invoices",
      "subscription_intervals",
      "subscription_routing",
      "subscription_packages",
    ])
      await expect(pool.query(`select * from ${table}`)).rejects.toMatchObject({ code: "42501" });
  }
  const access = (
    await db.auth.query("select panel_account_access($1,$2) as access", [member.id, f.userId])
  ).rows[0].access;
  expect(Object.keys(access).sort()).toEqual([
    "canceledAt",
    "contractWritable",
    "restrictionReason",
    "status",
    "trialEndsAt",
    "trialStartedAt",
  ]);
  expect(
    (await db.auth.query("select panel_account_access($1,$2) as access", [member.id, uuidv7()]))
      .rows[0].access,
  ).toBeNull();
  await expect(
    db.auth.query("insert into subscriptions(id,tenant_id,billing_kind) values ($1,$2,'trial')", [
      uuidv7(),
      f.tenantId,
    ]),
  ).rejects.toMatchObject({ code: "42501" });
  await asTenant(db.app, f.tenantId, async (client) => {
    for (const table of [
      "subscription_events",
      "subscription_quotes",
      "subscription_intervals",
      "subscription_routing",
      "subscription_purges",
    ]) {
      for (const q of [`delete from ${table}`, `update ${table} set id=id`])
        expect(await attempt(client, q)).toEqual({ error: "42501" });
    }
  });
});

it("FK composta impede destinatário e pacote de outra empresa e efeito sem destinatário não duplica", async () => {
  const a = await createTenant(db.admin);
  const b = await createTenant(db.admin);
  await expect(
    db.admin.query(
      "insert into subscription_routing(id,tenant_id,unit_id,valid_from,snapshot) values($1,$2,$3,now(),'{}')",
      [uuidv7(), a.tenantId, b.unitId],
    ),
  ).rejects.toMatchObject({ code: "23503", constraint: "subscription_routing_unit_fk" });
  const part = (
    await db.admin.query("select id from subscription_packages where tenant_id=$1", [b.tenantId])
  ).rows[0];
  await asTenant(db.app, a.tenantId, async (client) => {
    expect(
      await attempt(
        client,
        "insert into subscription_parts(id,tenant_id,package_id,position,row_count) values ($1,$2,$3,5,0)",
        [uuidv7(), a.tenantId, part.id],
      ),
    ).toEqual({ error: "23503" });
    const q =
      "insert into subscription_effects(id,tenant_id,generation,action,milestone,due_at,recipient_id) values($1,$2,$3,'notice','D84',now(),$4)";
    const generation = uuidv7();
    expect(await attempt(client, q, [uuidv7(), a.tenantId, generation, b.userId])).toEqual({
      error: "23503",
    });
    expect(await attempt(client, q, [uuidv7(), a.tenantId, generation, null])).toEqual({ rows: 1 });
    expect(await attempt(client, q, [uuidv7(), a.tenantId, generation, null])).toEqual({
      error: "23505",
    });
  });
});

async function writer() {
  const f = await createTenant(db.admin);
  const {
    rows: [member],
  } = await db.admin.query("select id from memberships where user_id=$1", [f.userId]);
  return {
    ...f,
    actor: {
      kind: "panel" as const,
      userId: f.userId,
      membershipId: member.id as string,
      unitId: f.unitId,
    },
  };
}

it.each(["prazo", "estado", "vínculo"])(
  "depois da espera real pelo lock, relê %s e impede a escrita",
  async (change) => {
    const f = await writer();
    const blocker = await db.admin.connect();
    const app = createDatabase(db.app);
    const t = f.tenantId;
    let now = new Date();
    const invoke = () =>
      withTenant(app, t, (tx) =>
        assertWritableIn(tx, t, f.actor, "business_write", { now: () => now }),
      );
    try {
      await invoke();
      await blocker.query("begin");
      await blocker.query("select 1 from subscriptions where tenant_id=$1 for update", [t]);
      const result = invoke().then(
        () => "allowed",
        (error) => error,
      );
      await expect
        .poll(
          async () =>
            (
              await db.admin.query(
                "select 1 from pg_stat_activity where wait_event_type='Lock' and datname=current_database() and query like '%subscriptions%'",
              )
            ).rowCount,
        )
        .toBe(1);
      if (change === "estado")
        await blocker.query("update tenants set status='read_only' where id=$1", [t]);
      if (change === "vínculo")
        await blocker.query("update memberships set status='deactivated' where id=$1", [
          f.actor.membershipId,
        ]);
      if (change === "prazo") now = new Date(now.getTime() + 365 * 86_400_000);
      await blocker.query("commit");
      expect(await result).toMatchObject({
        name: "AccountAccessError",
        reason: change === "vínculo" ? "forbidden" : "read_only",
      });
    } finally {
      await blocker.query("rollback");
      blocker.release();
    }
  },
);

it("usa somente a menor fatura exigível do contrato confirmado e conserva o passado sob RLS", async () => {
  const f = await writer();
  const t = f.tenantId;
  await db.admin.query("update tenants set plan='essential' where id=$1", [t]);
  await db.admin.query(
    "update subscriptions set billing_kind='contract',subscription_ref=$2,billing_cycle='monthly',contracted_units=1 where tenant_id=$1",
    [t, uuidv7()],
  );
  for (const [due, status] of [
    ["2026-02-01", "void"],
    ["2026-03-10", "open"],
    ["2026-03-01", "open"],
  ]) {
    await db.admin.query(
      "insert into subscription_invoices(id,tenant_id,invoice_ref,issued_on,due_on,amount_cents,plan,billing_cycle,status) values($1,$2,$3,'2026-01-01',$4,100,'essential','monthly',$5)",
      [uuidv7(), t, uuidv7(), due, status],
    );
  }
  const {
    rows: [at],
  } = await db.admin.query("select date_trunc('milliseconds',clock_timestamp()) as now");
  // O pg arredonda instantes para milissegundos no JS. Separe os intervalos sem depender de sleep.
  await db.admin.query(
    "update subscription_intervals set valid_from=valid_from-interval '1 second' where tenant_id=$1",
    [t],
  );
  await db.admin.query(
    "update subscription_invoices set status='paid',paid_at=now() where tenant_id=$1 and due_on='2026-03-01'",
    [t],
  );
  await withTenant(createDatabase(db.app), t, async (tx) => {
    const past = await readAccountAt(tx, t, at.now);
    expect(past?.billing).toMatchObject({ kind: "contract", oldestOpenDueOn: "2026-03-01" });
    expect(effectiveAccount(await lockAccount(tx, t), new Date("2026-03-09T12:00Z")).status).toBe(
      "active",
    );
    expect(await readAccountAt(tx, t, new Date(0))).toBeNull();
  });
  for (const [days, status] of [
    [7, "active"],
    [8, "read_only"],
  ] as const) {
    await db.admin.query(
      "update subscription_invoices set due_on=(statement_timestamp() at time zone 'America/Sao_Paulo')::date-$2::int where tenant_id=$1 and status='open'",
      [t, days],
    );
    expect(await loadPanelMemberships(createDatabase(db.auth), f.userId)).toMatchObject([
      { accountStatus: status },
    ]);
  }
});
