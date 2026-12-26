import { randomUUID } from "node:crypto";
import { PLAN_CATALOG } from "@app/core";
import { createDatabase, createPanelAccessStore, exportsRepo, uuidv7, withTenant } from "@app/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { authorizeExport } from "../src/modules/exports/export-authorization";
import { type AuthHarness, startAuthHarness } from "./support/auth-harness";

let h: AuthHarness;
const admin = (sql: string, params: unknown[] = []) => h.db.admin.query(sql, params);
beforeAll(async () => {
  h = await startAuthHarness({
    ...PLAN_CATALOG,
    plans: { ...PLAN_CATALOG.plans, trial: { ...PLAN_CATALOG.plans.trial, maxUsers: 2 } },
  });
}, 120_000);
beforeEach(() => h.reset());
afterAll(async () => {
  await h?.stop();
});

/** No segundo concorrente o PostgreSQL pode mostrar o primeiro como bloqueador. */
async function waitForLock(pid: number, count = 1) {
  for (let i = 0; i < 100; i++) {
    const rows = await admin(
      `with recursive waiting(pid) as (
    select $1::int union select a.pid from pg_stat_activity a join waiting w on w.pid=any(pg_blocking_pids(a.pid))
   ) select pid from waiting where pid<>$1`,
      [pid],
    );
    if (rows.rowCount === count) return true;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  return false;
}

async function compete<T>(target: Company | readonly string[], start: () => Promise<T>) {
  const connection = await h.db.admin.connect();
  try {
    await connection.query("begin");
    const lock =
      "tenantId" in target
        ? await connection.query(
            "select pg_backend_pid() pid from subscriptions where tenant_id=$1 for update",
            [target.tenantId],
          )
        : await connection.query(
            "select pg_backend_pid() pid from memberships where id=any($1) for update",
            [target],
          );
    const pending = start();
    const waiting = await waitForLock(lock.rows[0].pid, 2);
    await connection.query("commit");
    const results = await pending;
    expect(waiting).toBe(true);
    return results;
  } finally {
    await connection.query("rollback");
    connection.release();
  }
}

async function company(name = "Orion") {
  const { email, userId } = await h.createUser();
  const {
    rows: [row],
  } = await admin(
    "select m.id, m.tenant_id, u.id as unit from memberships m join units u on m.tenant_id=u.tenant_id where m.user_id=$1",
    [userId],
  );
  const tenantId: string = row.tenant_id;
  await admin("update tenants set name=$2 where id=$1", [tenantId, name]);
  const entry = uuidv7();
  await admin(
    "insert into entries(id,tenant_id,unit_id,type,occurred_on,paid_on,description,amount_cents,net_cents,created_by) values($1,$2,$3,'expense','2026-11-01','2026-11-01','Gás',500,500,$4)",
    [entry, tenantId, row.unit, userId],
  );
  const session = await h.loginWithCode(email);
  const ctx = `${tenantId}.all`;
  const call = (
    method: "POST" | "PATCH" | "DELETE" | "PUT" | "GET",
    url: string,
    payload?: object,
  ) =>
    h.app.inject({
      method,
      url,
      headers: { cookie: `${session}; __Secure-fr_ctx=${ctx}`, "x-context": ctx, origin: h.origin },
      ...(payload ? { payload } : {}),
    });
  return {
    call,
    session,
    ctx,
    userId,
    tenantId,
    entry,
    memberId: row.id as string,
    unit: row.unit as string,
  };
}
type Company = Awaited<ReturnType<typeof company>>;
const member = (c: Company) => ({
  displayName: "Colaborador Teste",
  phone: "+5511980000001",
  email: null,
  role: "staff",
  allUnits: false,
  unitIds: [c.unit],
  defaultUnitId: c.unit,
  panelAccess: false,
  permissions: [],
});
const members = "/api/settings/members";
const accountants = "/api/settings/accountants";
const support = "/api/settings/support-access";
async function snapshot() {
  return (
    await admin(`select (select count(*) from users) users,(select count(*) from memberships) members,
 (select count(*) from entry_versions) versions,(select count(*) from suppliers) suppliers,
 (select count(*) from audit_log) audits,(select count(*) from support_access_grants) grants`)
  ).rows[0];
}
async function cancel(c: Company, days: number) {
  await admin("update tenants set status='canceled' where id=$1", [c.tenantId]);
  await admin(
    "update subscriptions set canceled_at=$2, cancellation_id=$3,canceled_by=$4,cancellation_reason='other' where tenant_id=$1",
    [c.tenantId, new Date(Date.now() - days * 86400000), uuidv7(), c.userId],
  );
}
describe("RF37 · autorização na transação do painel", () => {
  it("teste vencido barra todas as escritas e conserva prévias e exportação no recorte", async () => {
    const c = await company();
    const other = await company("Cedro");
    await admin("update memberships set role='manager' where id=$1", [other.memberId]);
    await admin("update tenants set trial_started_at=$2,trial_ends_at=$3 where id=$1", [
      c.tenantId,
      new Date(Date.now() - 86400000),
      new Date(),
    ]);
    const before = await snapshot();
    const writes = [
      ["POST", "/api/entries"],
      ["PATCH", `/api/entries/${c.entry}`],
      ["DELETE", `/api/entries/${c.entry}`],
      ["POST", `/api/entries/${c.entry}/restore`],
      ["POST", "/api/entries/batch/delete"],
      ...(["payment-methods", "sales-channels", "categories", "units", "members"] as const).flatMap(
        (resource) =>
          [
            ["POST", `/api/settings/${resource}`],
            ["PATCH", `/api/settings/${resource}/${c.entry}`],
          ] as const,
      ),
      ["PATCH", `/api/settings/suppliers/${c.entry}`],
      ["POST", `/api/settings/suppliers/${c.entry}/merge`],
      ["PUT", "/api/settings/tax"],
      ["POST", "/api/settings/fee-reapplications"],
      ["POST", support],
      ["POST", accountants],
      ["POST", `${accountants}/${c.memberId}/revoke`],
      ["POST", `${accountants}/${c.memberId}/reactivate`],
      ...(["deactivate", "reactivate"] as const).flatMap(
        (action) =>
          [
            ["POST", `${members}/${c.memberId}/${action}`],
            ["POST", `/api/settings/units/${c.unit}/${action}`],
          ] as const,
      ),
    ] as const;
    for (const [method, url] of writes) {
      const result = await c.call(method, url, url === members ? member(c) : {});
      expect(result.statusCode, url).toBe(403);
      expect(result.json()).toEqual({ code: "account_read_only" });
    }
    expect(await snapshot()).toEqual(before);
    expect(
      (await c.call("POST", "/api/entries/batch/preview", { ids: [c.entry] })).statusCode,
    ).toBe(200);
    expect(
      (await c.call("POST", "/api/entries/batch/preview", { ids: [other.entry] })).json(),
    ).toEqual({ code: "not_found" });
    expect(
      (
        await c.call("POST", `/api/settings/suppliers/${other.entry}/merge/preview`, {
          targetId: c.entry,
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await c.call("POST", "/api/settings/fee-reapplications/preview", {
          targetKind: "payment_method",
          targetId: c.entry,
          from: "2026-10-01",
          to: "2026-10-31",
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await c.call("POST", "/api/exports", {
          format: "csv",
          content: "entries",
          filters: { from: "2026-11-01", to: "2026-11-30" },
          clientRequestId: randomUUID(),
        })
      ).statusCode,
    ).toBe(202);
  });
  it.each([0, 90, 91])(
    "D%s preserva a revogação pelo dono e a equipe perde o acesso",
    async (days) => {
      const c = await company();
      const count = async () =>
        (await h.db.internal.query("select id from entries where tenant_id=$1", [c.tenantId]))
          .rowCount;
      expect((await c.call("POST", support)).statusCode).toBe(200);
      await cancel(c, days);
      expect(await count()).toBe(1);
      expect((await c.call("GET", `/api/entries/${c.entry}`)).statusCode).toBe(
        days > 90 ? 403 : 200,
      );
      expect((await c.call("POST", support)).statusCode).toBe(403);
      expect((await c.call("DELETE", support)).statusCode).toBe(200);
      expect(await count()).toBe(0);
    },
  );
  it.each(["status", "papel"])(
    "após a espera pela assinatura relê %s e não cria contato",
    async (kind) => {
      const c = await company();
      const before = await snapshot();
      const connection = await h.db.admin.connect();
      try {
        await connection.query("begin");
        const lock = await connection.query(
          "select pg_backend_pid() pid from subscriptions where tenant_id=$1 for update",
          [c.tenantId],
        );
        const response = Promise.resolve(c.call("POST", members, member(c)));
        const waiting = await waitForLock(lock.rows[0].pid);
        if (kind === "status")
          await connection.query("update tenants set status='read_only' where id=$1", [c.tenantId]);
        else
          await connection.query("update memberships set role='manager' where id=$1", [c.memberId]);
        await connection.query("commit");
        const result = await response;
        expect(waiting).toBe(true);
        expect(result.statusCode).toBe(403);
        expect(result.json()).toEqual({
          code: kind === "status" ? "account_read_only" : "forbidden",
        });
        expect(await snapshot()).toEqual(before);
      } finally {
        await connection.query("rollback");
        connection.release();
      }
    },
  );
  it("duas conexões disputam a última unidade contratada", async () => {
    const c = await company();
    const ids = [uuidv7(), uuidv7()];
    await admin("update tenants set plan='essential' where id=$1", [c.tenantId]);
    await admin(
      "update subscriptions set billing_kind='contract',billing_cycle='monthly',subscription_ref=$2,contracted_units=2 where tenant_id=$1",
      [c.tenantId, uuidv7()],
    );
    await admin(
      "insert into units(id,name,tenant_id,status) values($1,'Sul',$3,'inactive'),($2,'Norte',$3,'inactive')",
      [...ids, c.tenantId],
    );
    const responses = await compete(c, () =>
      Promise.all(ids.map((id) => c.call("POST", `/api/settings/units/${id}/reactivate`))),
    );
    expect(responses.map((r) => r.statusCode).sort()).toEqual([200, 422]);
    expect(responses.find((r) => r.statusCode === 422)?.json()).toEqual({
      code: "plan_limits_exceeded",
      excessUnits: 1,
      excessUsers: 0,
    });
    expect(
      (await admin("select 1 from units where tenant_id=$1 and status='active'", [c.tenantId]))
        .rowCount,
    ).toBe(2);
    expect(
      (
        await admin("select 1 from audit_log where tenant_id=$1 and action='unit.reactivate'", [
          c.tenantId,
        ])
      ).rowCount,
    ).toBe(1);
  });
  it.each([
    [members, "23505", 1, 500],
    [accountants, "23505", 1, 500],
    [members, "40P01", 1, 201],
    [members, "40P01", 2, 500],
  ] as const)(
    "convite em %s com SQLSTATE %s na auditoria por %i tentativa(s) retorna %i",
    async (path, code, failures, status) => {
      const c = await company();
      const before = await snapshot();
      const sent = h.email.sentAccountantInvites.length + h.email.sentInvites.length;
      // A sequência sobrevive ao rollback e distingue a repetição de um segundo envio.
      await admin(`create sequence invite_attempts; grant usage on sequence invite_attempts to app;
  create function fail_invite() returns trigger language plpgsql as $$begin
  if nextval('invite_attempts')<=${failures} then raise sqlstate '${code}' using constraint='audit_log_pkey';end if;
  return new; end$$;
  create trigger fail_invite before insert on audit_log for each row when(new.tenant_id='${c.tenantId}') execute function fail_invite()`);
      try {
        const body =
          path === members
            ? {
                ...member(c),
                phone: "+5511980000013",
                panelAccess: true,
                email: "convidado@orion.com",
              }
            : { name: "Contador Orion", email: "contador@orion.com", acceptedPayrollNotice: true };
        const result = await c.call("POST", path, body);
        expect(result.statusCode, result.body).toBe(status);
        expect((await admin("select last_value::int from invite_attempts")).rows).toEqual([
          { last_value: code === "40P01" ? 2 : 1 },
        ]);
        expect(h.email.sentAccountantInvites.length + h.email.sentInvites.length).toBe(
          sent + (status === 201 ? 1 : 0),
        );
        if (status === 500) expect(await snapshot()).toEqual(before);
      } finally {
        await admin(
          "drop trigger fail_invite on audit_log; drop function fail_invite(); drop sequence invite_attempts",
        );
      }
    },
  );
});

it("desativações cruzadas confirmam uma só e recusam a outra pela sessão revogada", async () => {
  const orion = await company();
  const cedro = await company("Cedro");
  const targets = [
    { owner: orion, manager: cedro, id: uuidv7() },
    { owner: cedro, manager: orion, id: uuidv7() },
  ] as const;
  for (const { owner, manager, id } of targets) {
    await admin(
      "insert into memberships(id,tenant_id,user_id,role,all_units,panel_access,default_unit_id) values($1,$2,$3,'manager',true,true,$4)",
      [id, owner.tenantId, manager.userId, owner.unit],
    );
  }
  const ids = targets.map(({ id }) => id);
  const responses = await compete(ids, () =>
    Promise.all(targets.map(({ owner, id }) => owner.call("POST", `${members}/${id}/deactivate`))),
  );
  expect(responses.map((r) => r.statusCode).sort()).toEqual([200, 401]);
  const winner = responses[0]?.statusCode === 200 ? 0 : 1;
  const { owner, id } = targets[winner];
  expect(responses[winner]?.json()).toMatchObject({ id, status: "deactivated" });
  expect(responses[1 - winner]?.json().code).toBe("UNAUTHORIZED");
  expect(
    (await admin("select id,status from memberships where id=any($1) order by status", [ids])).rows,
  ).toEqual([
    { id: ids[1 - winner], status: "active" },
    { id, status: "deactivated" },
  ]);
  expect(
    (
      await admin("select user_id from sessions where user_id=any($1)", [
        [orion.userId, cedro.userId],
      ])
    ).rows,
  ).toEqual([{ user_id: owner.userId }]);
  expect(
    (
      await admin("select tenant_id,actor_id,target,action from audit_log where target=any($1)", [
        ids,
      ])
    ).rows,
  ).toEqual([
    { tenant_id: owner.tenantId, actor_id: owner.userId, target: id, action: "member.deactivate" },
  ]);
});

it("cadastro e reativação disputam a última vaga e o contador não ocupa vaga", async () => {
  const c = await company();
  const first = await c.call("POST", members, { ...member(c), phone: "+5511980000017" });
  expect(first.statusCode, first.body).toBe(201);
  const id = first.json().member.id;
  expect((await c.call("POST", `${members}/${id}/deactivate`)).statusCode).toBe(200);
  expect(
    (
      await c.call("POST", accountants, {
        name: "Contador Convidado",
        email: "conta@orion.com",
        acceptedPayrollNotice: true,
      })
    ).statusCode,
  ).toBe(201);
  const responses = await compete(c, () =>
    Promise.all([
      c.call("POST", `${members}/${id}/reactivate`),
      c.call("POST", members, { ...member(c), phone: "+5511980000018" }),
    ]),
  );
  expect([
    [200, 422],
    [422, 201],
  ]).toContainEqual(responses.map((r) => r.statusCode));
  expect(responses.filter((r) => r.statusCode === 422).map((r) => r.json())).toEqual([
    { code: "plan_limits_exceeded", excessUnits: 0, excessUsers: 1 },
  ]);
  expect(
    (
      await admin(
        "select id from memberships where tenant_id=$1 and status='invited' and role='staff'",
        [c.tenantId],
      )
    ).rowCount,
  ).toBe(1);
  const before = await snapshot();
  const denied = await c.call("POST", members, { ...member(c), phone: "+5511980000019" });
  expect(denied.statusCode).toBe(422);
  expect(await snapshot()).toEqual(before);
});
it("D91 bloqueia revalidação no worker da exportação comum", async () => {
  const c = await company();
  const db = createDatabase(h.appPool);
  const access = createPanelAccessStore(createDatabase(h.authPool), db);
  const record = await withTenant(db, c.tenantId, (tx) =>
    exportsRepo.insert(tx, {
      id: uuidv7(),
      tenantId: c.tenantId,
      requestedBy: c.userId,
      unitChoice: "all",
      format: "csv",
      content: "entries",
      filters: { from: "2026-11-01", to: "2026-11-30" },
      clientRequestId: randomUUID(),
    }),
  );
  await cancel(c, 90);
  expect((await authorizeExport(access, record)).ok).toBe(true);
  await cancel(c, 91);
  expect(await authorizeExport(access, record)).toEqual({ ok: false, code: "forbidden" });
});
it("download sem X-Context aceita o arquivo pronto em D90 e recusa o mesmo link em D91", async () => {
  const c = await company();
  const id = uuidv7(),
    key = `exports/${c.tenantId}/${id}.csv`;
  const bytes = Buffer.from("Orion,500");
  await h.exports.store.put(key, bytes);
  await admin(
    `insert into exports(id,tenant_id,requested_by,unit_choice,format,content,filters,status,row_count,file_size,file_key,client_request_id,created_at,finished_at) values($1,$2,$3,'all','csv','entries',$4::jsonb,'ready',1,$5,$6,$7,$8,$8)`,
    [
      id,
      c.tenantId,
      c.userId,
      JSON.stringify({ from: "2026-11-01", to: "2026-11-30" }),
      bytes.length,
      key,
      randomUUID(),
      new Date(),
    ],
  );
  await cancel(c, 90);
  const link = await c.call("POST", `/api/exports/${id}/link`);
  expect(link.statusCode).toBe(200);
  const download = () =>
    h.app.inject({
      method: "GET",
      url: link.json().url,
      headers: { cookie: `${c.session}; __Secure-fr_ctx=${c.ctx}` },
    });
  const ok = await download();
  expect(ok.statusCode).toBe(200);
  expect(ok.rawPayload).toEqual(bytes);
  await cancel(c, 91);
  const denied = await download();
  expect(denied.statusCode).toBe(403);
  expect(denied.json()).toEqual({ code: "forbidden" });
});
it("funções de contato recusam empresa sem contexto, ator sem vínculo e alvo de outra empresa", async () => {
  const c = await company();
  const other = await company("Cedro");
  const fn = await admin(
    "select proname,prosecdef,proconfig,has_function_privilege('app',oid,'EXECUTE') as allowed,has_function_privilege('app_ingest',oid,'EXECUTE') as forbidden from pg_proc where proname in ('invite_new_contact','change_member_contact','end_member_sessions','lock_panel_session')",
  );
  expect(fn.rows).toHaveLength(4);
  for (const f of fn.rows)
    expect(f).toMatchObject({
      prosecdef: true,
      allowed: true,
      forbidden: false,
      proconfig: ["search_path=pg_catalog, pg_temp"],
    });
  const connection = await h.appPool.connect();
  const sid = (await admin("select id from sessions where user_id=$1", [c.userId])).rows[0].id;
  try {
    for (const [companyId, actor] of [
      [null, c.userId],
      [c.tenantId, other.userId],
      [c.tenantId, c.userId],
    ]) {
      await connection.query("begin");
      if (companyId)
        await connection.query("select set_config('app.tenant_id',$1,true)", [companyId]);
      const memberId = actor === c.userId && companyId ? other.memberId : c.memberId;
      expect(
        (
          await connection.query("select lock_panel_session($1,$2,$3,$4) as expiry", [
            c.tenantId,
            memberId,
            actor,
            sid,
          ])
        ).rows,
      ).toEqual([{ expiry: null }]);
      await connection.query("rollback");
      for (const operation of ["create", "contact", "sessions"]) {
        if (operation === "create" && companyId === c.tenantId && actor === c.userId) continue;
        await connection.query("begin");
        if (companyId)
          await connection.query("select set_config('app.tenant_id',$1,true)", [companyId]);
        const forbidden =
          operation === "sessions"
            ? connection.query("select end_member_sessions($1,$2,$3)", [
                c.tenantId,
                actor,
                other.memberId,
              ])
            : operation === "create"
              ? connection.query(
                  "select invite_new_contact($1,$2,$3,$4,'Pessoa','nova@orion.com',null,'accountant',true,true,null,'[]',now())",
                  [c.tenantId, actor, uuidv7(), uuidv7()],
                )
              : connection.query(
                  "select change_member_contact($1,$2,$3,$4,null,'novo@orion.com',false)",
                  [c.tenantId, actor, other.memberId, other.userId],
                );
        await expect(forbidden).rejects.toMatchObject({ code: "42501" });
        await connection.query("rollback");
      }
    }
  } finally {
    await connection.query("rollback");
    connection.release();
  }
  expect(
    (await admin("select 1 from users where email in ('novo@orion.com','nova@orion.com')"))
      .rowCount,
  ).toBe(0);
});

it.each(["prazo", "unidade"])(
  "edição bloqueada no commit se há alteração de %s, sem fornecedor ou versão parcial",
  async (kind) => {
    const c = await company();
    const target = uuidv7(),
      category = uuidv7();
    await admin(
      "insert into categories(id,tenant_id,name,kind,dre_group) values($1,$2,'Insumos','expense','outras')",
      [category, c.tenantId],
    );
    await admin("update entries set category_id=$1 where id=$2", [category, c.entry]);
    await admin("insert into units(id,tenant_id,name) values($1,$2,'Filial')", [
      target,
      c.tenantId,
    ]);
    await admin("update tenants set trial_ends_at=$2 where id=$1", [
      c.tenantId,
      new Date(Date.now() + 1000),
    ]);
    const before = await snapshot();
    const connection = await h.db.admin.connect();
    try {
      await connection.query("begin");
      const lock = await connection.query(
        kind === "prazo"
          ? "select pg_backend_pid() pid from entries where id=$1 for update"
          : "select pg_backend_pid() pid from subscriptions where tenant_id=$1 for update",
        [kind === "prazo" ? c.entry : c.tenantId],
      );
      const response = Promise.resolve(
        c.call("PATCH", `/api/entries/${c.entry}`, {
          expectedVersion: 1,
          patch: { unitId: target, supplier: { name: "Fornecedor novo" } },
          markReviewed: false,
        }),
      );
      const waiting = await waitForLock(lock.rows[0].pid);
      if (kind === "prazo") h.clock.advance(1000);
      else await connection.query("update units set status='inactive' where id=$1", [target]);
      await connection.query("commit");
      const result = await response;
      expect(waiting, result.body).toBe(true);
      expect(result.statusCode, result.body).toBe(kind === "prazo" ? 403 : 422);
      expect(result.json()).toMatchObject(
        kind === "prazo"
          ? { code: "account_read_only" }
          : { code: "invalid_entry", reason: "UnknownReference" },
      );
      expect(await snapshot()).toEqual(before);
      expect(
        (await admin("select unit_id,version from entries where id=$1", [c.entry])).rows,
      ).toEqual([{ unit_id: c.unit, version: 1 }]);
    } finally {
      h.clock.reset();
      await connection.query("rollback");
      connection.release();
    }
  },
);
it("convite contado permite ativar e trocar papel sem ocupar outra vaga", async () => {
  const c = await company();
  const email = "convite@orion.com";
  const response = await c.call("POST", members, {
    ...member(c),
    phone: "+5511980000020",
    email,
    panelAccess: true,
  });
  expect(response.statusCode, response.body).toBe(201);
  const id = response.json().member.id;
  const session = await h.loginWithCode(email);
  expect((await h.me(session)).statusCode).toBe(200);
  const promoted = await c.call("PATCH", `${members}/${id}`, { role: "manager" });
  expect(promoted.statusCode, promoted.body).toBe(200);
  expect((await admin("select role,status from memberships where id=$1", [id])).rows).toEqual([
    { role: "manager", status: "active" },
  ]);
});

it.each(["rebaixar", "desativar"])(
  "falha ao encerrar a sessão desfaz a tentativa de %s",
  async (kind) => {
    const c = await company();
    const target = await h.createUser();
    await admin("update users set phone_e164=$2 where id=$1", [
      target.userId,
      kind === "rebaixar" ? "+5511980000031" : "+5511980000032",
    ]);
    const id = uuidv7();
    await admin(
      "insert into memberships(id,tenant_id,user_id,role,all_units,panel_access,default_unit_id) values($1,$2,$3,'manager',true,true,$4)",
      [id, c.tenantId, target.userId, c.unit],
    );
    const session = await h.loginWithCode(target.email);
    const before = await snapshot();
    await admin(`create function fail_session() returns trigger language plpgsql as $$begin raise exception 'falha de sessão';end$$;
 create trigger fail_session before delete on sessions for each row when(old.user_id='${target.userId}') execute function fail_session()`);
    try {
      const url = `${members}/${id}`;
      const response =
        kind === "desativar"
          ? await c.call("POST", `${url}/deactivate`)
          : await c.call("PATCH", url, { role: "staff" });
      expect(response.statusCode, response.body).toBe(500);
      expect(await snapshot()).toEqual(before);
      expect((await admin("select role,status from memberships where id=$1", [id])).rows).toEqual([
        { role: "manager", status: "active" },
      ]);
      expect((await h.me(session)).statusCode).toBe(200);
    } finally {
      await admin("drop trigger fail_session on sessions; drop function fail_session()");
    }
  },
);

it.each(["revogada", "vencida", "restrita"])(
  "sessão %s enquanto a assinatura espera mantém o mesmo papel e recusa a escrita",
  async (kind) => {
    const c = await company();
    if (kind === "restrita")
      await admin("update units set status='inactive' where id=$1", [c.unit]);
    const before = await snapshot();
    const connection = await h.db.admin.connect();
    try {
      await connection.query("begin");
      const lock = await connection.query(
        "select pg_backend_pid() pid from subscriptions where tenant_id=$1 for update",
        [c.tenantId],
      );
      const request = Promise.resolve(
        kind === "restrita"
          ? c.call("POST", `/api/restricted/units/${c.unit}/reactivate`)
          : c.call("POST", members, {
              ...member(c),
              phone: kind === "vencida" ? "+5511980000033" : "+5511980000034",
            }),
      );
      const waiting = await waitForLock(lock.rows[0].pid);
      if (kind === "vencida") h.clock.advance(13 * 3600000);
      else await connection.query("delete from sessions where user_id=$1", [c.userId]);
      await connection.query("commit");
      const response = await request;
      expect(waiting).toBe(true);
      expect(response.statusCode, response.body).toBe(401);
      expect(response.json().code).toBe("UNAUTHORIZED");
      expect(
        (await admin("select role,status from memberships where id=$1", [c.memberId])).rows,
      ).toEqual([{ role: "owner", status: "active" }]);
      expect((await admin("select status from units where id=$1", [c.unit])).rows[0].status).toBe(
        kind === "restrita" ? "inactive" : "active",
      );
      expect(await snapshot()).toEqual(before);
    } finally {
      h.clock.reset();
      await connection.query("rollback");
      connection.release();
    }
  },
);
it.each(["mescla", "taxa"])(
  "PATCH usa catálogo confirmado pela %s enquanto aguarda a trava",
  async (kind) => {
    const c = await company();
    const a = uuidv7(),
      b = uuidv7();
    if (kind === "mescla")
      await admin(
        "insert into suppliers(id,tenant_id,name) values($1,$3,'Fonte'),($2,$3,'Destino')",
        [a, b, c.tenantId],
      );
    else {
      await admin(
        "insert into payment_methods (id,tenant_id,name,fee_percent_bp,fee_fixed_cents,type) values($1,$2,'Crédito',200,0,'credit')",
        [a, c.tenantId],
      );
      await admin("insert into sales_channels(id,tenant_id,name) values($1,$2,'Salão')", [
        b,
        c.tenantId,
      ]);
      await admin("update entries set type='revenue',sales_channel_id=$2 where id=$1", [
        c.entry,
        b,
      ]);
    }
    const connection = await h.db.admin.connect();
    try {
      await connection.query("begin");
      const lock = await connection.query(
        "select pg_backend_pid() pid from subscriptions where tenant_id=$1 for update",
        [c.tenantId],
      );
      const patch = kind === "mescla" ? { supplier: { id: a } } : { paymentMethodId: a };
      const pending = Promise.resolve(
        c.call("PATCH", `/api/entries/${c.entry}`, { expectedVersion: 1, patch }),
      );
      const waiting = await waitForLock(lock.rows[0].pid);
      if (kind === "mescla")
        await connection.query("update suppliers set merged_into_id=$1 where id=$2", [b, a]);
      else await connection.query("update payment_methods set fee_percent_bp=400 where id=$1", [a]);
      await connection.query("commit");
      const response = await pending;
      expect(waiting, response.body).toBe(true);
      if (kind === "mescla") {
        expect(response.statusCode, response.body).toBe(422);
        expect(response.json()).toMatchObject({
          code: "invalid_entry",
          reason: "UnknownReference",
        });
        expect(
          (await admin("select version,supplier_id from entries where id=$1", [c.entry])).rows,
        ).toEqual([{ version: 1, supplier_id: null }]);
      } else {
        expect(response.statusCode, response.body).toBe(200);
        expect(response.json()).toMatchObject({
          version: 2,
          feePercentBp: 400,
          feeCents: 20,
          netCents: 480,
        });
      }
      expect(
        (await admin("select 1 from entry_versions where entry_id=$1", [c.entry])).rowCount,
      ).toBe(kind === "mescla" ? 0 : 1);
    } finally {
      await connection.query("rollback");
      connection.release();
    }
  },
);
