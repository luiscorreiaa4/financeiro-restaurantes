import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CLOSURE_TABLES,
  closeAccount,
  closureRecords,
  createFileGate,
  pendingPurge,
  reapplyClosure,
  recordPurge,
} from "../src/account-closure";
import { createDatabase, type Database, withTenant } from "../src/client";
import { deliveriesSettled, lockAccount } from "../src/subscription-repo";
import { uuidv7 } from "../src/uuid";
import { asTenant, attempt, startTestDatabase, type TestDatabase } from "./database";
import { createTenant, insertsFor, TABLES, type TenantFixture } from "./fixtures";
import { runBlockedBy } from "./lock";

/** 23h30 de 01/01 em São Paulo: D0 é o dia civil. */
const CANCELED_AT = "2026-01-02T02:30:00Z";
/** 00:05 de 26/03 em São Paulo (D84) e sete dias depois, já em D91. */
const NOTIFIED = "2026-03-26T03:05:00Z";
const WINDOW_END = "2026-04-02T03:05:00Z";
const END_OF_D90 = new Date("2026-04-02T02:59:59Z");
const D91 = new Date("2026-04-02T03:05:00Z");
const D92 = new Date("2026-04-03T03:00:00Z");
const STAFF = "equipe@produto.com";
const staffEmails = new Set([STAFF]);

let db: TestDatabase;
let adminDb: Database;
let appDb: Database;
const q = async (text: string, ...args: unknown[]) => (await db.admin.query(text, args)).rows;

beforeAll(async () => {
  db = await startTestDatabase();
  adminDb = createDatabase(db.admin);
  appDb = createDatabase(db.app);
});
afterAll(async () => {
  await db?.stop();
});

let sequence = 0;
interface World {
  a: TenantFixture;
  b: TenantFixture;
  /** Dono das duas empresas. */
  shared: string;
  staff: string;
  manager: string;
  generation: string;
  /** Textos que só existem por causa de Orion. */
  marks: string[];
  /** Mensagem sem empresa de quem só participa de Orion. */
  loose: string;
  /** Mensagem sem empresa, de telefone parecido, sem vínculo comprovado. */
  lookalike: string;
}

/** Orion cancelada, com tudo que R6 exige, e Cedro ativa, com um dono em comum. */
async function world(): Promise<World> {
  const n = ++sequence;
  const mark = `orion${n}x`;
  const a = await createTenant(db.admin, `${mark} Restaurante`);
  const b = await createTenant(db.admin, `Cedro ${n}`);
  await q("delete from subscription_purges where tenant_id = any($1)", [a.tenantId, b.tenantId]);

  const staff = uuidv7();
  await q(
    "insert into users(id,name,email) values ($1,'Equipe',$2) on conflict do nothing",
    staff,
    `equipe${n}@produto.com`,
  );
  // Na fixture a própria dona faz o papel da equipe; aqui cada um é um.
  for (const f of [a, b]) {
    await q("update internal_audit set actor_user_id=$2 where tenant_id=$1", f.tenantId, staff);
    await q(
      "update support_access_views set staff_user_id=$2 where tenant_id=$1",
      f.tenantId,
      staff,
    );
    await q(
      "update tenant_limit_overrides set updated_by=$2 where tenant_id=$1",
      f.tenantId,
      staff,
    );
    await q("update owner_email_changes set requested_by=$2 where tenant_id=$1", f.tenantId, staff);
  }
  await q(
    "update internal_audit set target=$2,metadata=jsonb_build_object('nota',$2::text) where tenant_id=$1",
    a.tenantId,
    mark,
  );

  // A dona de Orion só participa dela; `shared` é dono das duas.
  await q(
    "update users set name=$2,email=$3,accounting_office=$2,crc='CRC',image=$2,last_login_at=now() where id=$1",
    a.userId,
    `${mark} Dona`,
    `${mark}@orion.com`,
  );
  await q(
    "insert into auth_audit(id,email_hash,event,ip) values ($1,$2,'login_failed',$3)",
    uuidv7(),
    createHash("sha256").update(`${mark}@orion.com`).digest("hex"),
    mark,
  );
  await q(
    "insert into signup_verifications(id,email,kind,expires_at) values ($1,$2,'notice',now())",
    uuidv7(),
    `${mark}@orion.com`,
  );
  for (const [identifier, value] of [
    [`sign-in-otp-${mark}@orion.com`, "h"],
    [`reset-password:${n}`, a.userId],
  ])
    await q(
      "insert into verifications(id,identifier,value,expires_at) values ($1,$2,$3,now())",
      uuidv7(),
      identifier,
      value,
    );
  const shared = uuidv7();
  await q(
    "insert into users(id,name,email,phone_e164) values ($1,'Dono comum',$2,$3)",
    shared,
    `comum${n}@exemplo.com`,
    `+5531${900000000 + n}`,
  );
  await q(
    "insert into sessions(id,user_id,token,expires_at) values ($1,$2,$3,now()+interval '1 day')",
    uuidv7(),
    shared,
    uuidv7(),
  );
  await q(
    "insert into accounts(id,account_id,provider_id,user_id,password) values ($1,'x','credential',$2,'h')",
    uuidv7(),
    shared,
  );
  for (const f of [a, b])
    await q(
      "insert into memberships(id,tenant_id,user_id,role,all_units) values ($1,$2,$3,'owner',true)",
      uuidv7(),
      f.tenantId,
      shared,
    );
  const [managerRow] = await q(
    "select user_id from memberships where tenant_id=$1 and role='manager'",
    a.tenantId,
  );

  // Unidade inativa, lixeira e versões.
  const closedUnit = uuidv7();
  await q(
    "insert into units(id,tenant_id,name,status) values ($1,$2,$3,'inactive')",
    closedUnit,
    a.tenantId,
    `${mark} Quiosque`,
  );
  const trashed = uuidv7();
  await q(
    `insert into entries(id,tenant_id,unit_id,type,occurred_on,paid_on,description,amount_cents,net_cents,created_by,deleted_at,deleted_by,import_id)
     values ($1,$2,$3,'expense','2025-12-01','2025-12-01',$4,100,100,$5,now(),$5,$6)`,
    trashed,
    a.tenantId,
    closedUnit,
    `${mark} lixeira`,
    a.userId,
    a.importId,
  );
  for (const v of [1, 2])
    await q(
      `insert into entry_versions(id,tenant_id,entry_id,version,action,after,changed_by,channel)
       values ($1,$2,$3,$4,'update',jsonb_build_object('description',$5::text),$6,'web')`,
      uuidv7(),
      a.tenantId,
      trashed,
      v,
      mark,
      a.userId,
    );
  await q("update import_rows set match_entry_id=$2 where tenant_id=$1", a.tenantId, a.entryId);

  // Mensagens ainda sem empresa: uma da dona de Orion, com resposta e status, e uma de telefone parecido.
  const loose = uuidv7();
  await q(
    "insert into inbound_messages(id,wa_message_id,wa_id,type,text,raw,arrival_user_id) values ($1,$2,$3,'text',$4,'{}',$5)",
    loose,
    `wamid.${loose}`,
    a.phone.slice(1),
    `${mark} solta`,
    a.userId,
  );
  const reply = `dev.out.${uuidv7()}`;
  await q(
    "insert into outbound_messages(id,inbound_message_id,wa_message_id,to_wa_id,purpose,text) values ($1,$2,$3,$4,'notice',$5)",
    uuidv7(),
    loose,
    reply,
    a.phone.slice(1),
    mark,
  );
  await q(
    "insert into whatsapp_status_events(id,wa_message_id,status,recipient_id,raw) values ($1,$2,'read',$3,'{}')",
    uuidv7(),
    reply,
    mark,
  );
  const lookalike = uuidv7();
  await q(
    "insert into inbound_messages(id,wa_message_id,wa_id,type,text,raw) values ($1,$2,$3,'text','sem vínculo','{}')",
    lookalike,
    `wamid.${lookalike}`,
    a.phone.slice(1),
  );

  const generation = uuidv7();
  await q(
    `update subscriptions set cancellation_id=$2,canceled_at=$3,canceled_by=$4,cancellation_reason='other',cancellation_text=$5
      where tenant_id=$1`,
    a.tenantId,
    generation,
    CANCELED_AT,
    a.userId,
    mark,
  );
  await q(
    `update tenants set status='canceled',legal_name=$2,cnpj=$3,terms_accepted_by=$4,terms_accepted_at=now(),
            terms_version='1',segment='bar' where id=$1`,
    a.tenantId,
    `${mark} Ltda`,
    `${String(n).padStart(12, "0")}00`,
    a.userId,
  );
  for (const owner of [a.userId, shared]) await deliver(a.tenantId, owner, generation);
  return {
    a,
    b,
    shared,
    staff,
    generation,
    loose,
    lookalike,
    manager: managerRow?.user_id,
    marks: [mark, a.phone, a.phone.slice(1)],
  };
}
async function deliver(
  tenantId: string,
  userId: string,
  generation: string,
  notified = NOTIFIED,
  until = WINDOW_END,
) {
  const id = uuidv7();
  await q(
    `insert into subscription_packages(id,tenant_id,user_id,generation,status,selection,notified_at,delivery_until)
     values ($1,$2,$3,$4,'ready','{"parts":[]}',$5,$6)`,
    id,
    tenantId,
    userId,
    generation,
    notified,
    until,
  );
  await q(
    "insert into subscription_parts(id,tenant_id,package_id,position,row_count,expires_at) values ($1,$2,$3,0,0,$4)",
    uuidv7(),
    tenantId,
    id,
    until,
  );
}
const close = (w: World, now = D91, generation = w.generation) =>
  closeAccount(adminDb, { tenantId: w.a.tenantId, generation, now, staffEmails });
const statusOf = async (tenantId: string) =>
  (await q("select status from tenants where id=$1", tenantId))[0]?.status;

/** Conteúdo de todas as tabelas que atende ao filtro, linha a linha. */
async function rowsWhere(filter: string, ...args: unknown[]) {
  const found: Record<string, string[]> = {};
  for (const table of TABLES) {
    const rows = await q(
      `select to_jsonb(t)::text as line from ${table} t where ${filter} order by 1`,
      ...args,
    );
    if (rows.length) found[table] = rows.map((row) => row.line as string);
  }
  return found;
}
const holding = (texts: string[]) =>
  rowsWhere(
    "to_jsonb(t)::text ilike any($1)",
    texts.map((text) => `%${text}%`),
  );
const company = (tenantId: string) => holding([tenantId]);

describe("quando a conta pode fechar (RF37.R6)", () => {
  it("fim de D90 não fecha; início de D91 com tudo cumprido fecha", async () => {
    const w = await world();
    const before = await company(w.a.tenantId);
    expect(await close(w, END_OF_D90)).toEqual({ status: "waiting", reason: "not_due" });
    expect(await company(w.a.tenantId)).toEqual(before);
    expect(await close(w)).toEqual({ status: "closed" });
    expect(await statusOf(w.a.tenantId)).toBe("closed");
    expect(await close(w)).toEqual({ status: "stale" });
  });

  it("entrega tardia: suspende até o fim da última janela e então fecha", async () => {
    const w = await world();
    await q("delete from subscription_parts where tenant_id=$1", w.a.tenantId);
    await q("delete from subscription_packages where tenant_id=$1", w.a.tenantId);
    await deliver(w.a.tenantId, w.a.userId, w.generation);
    await deliver(
      w.a.tenantId,
      w.shared,
      w.generation,
      "2026-04-10T12:00:00Z",
      "2026-04-17T12:00:00Z",
    );
    expect(await close(w, new Date("2026-04-11T12:00:00Z"))).toEqual({
      status: "suspended",
      reason: "delivery_window",
    });
    expect(await close(w, new Date("2026-04-17T11:59:59Z"))).toMatchObject({
      reason: "delivery_window",
    });
    expect(await close(w, new Date("2026-04-17T12:00:00Z"))).toEqual({ status: "closed" });
  });

  it("janela que termina ainda em D91 é o caminho normal: espera, sem suspensão", async () => {
    const w = await world();
    expect(await close(w, new Date("2026-04-02T03:00:00Z"))).toEqual({
      status: "waiting",
      reason: "delivery_window",
    });
  });

  it.each([
    ["owner_missing", "update memberships set role='manager' where tenant_id=$1"],
    [
      "notice_missing",
      "update subscription_packages set notified_at=null,delivery_until=null where tenant_id=$1 and generation is not null",
    ],
    ["notice_missing", "update subscription_packages set status='failed' where tenant_id=$1"],
    ["part_missing", "delete from subscription_parts where tenant_id=$1"],
    [
      "part_missing",
      "update subscription_parts set expires_at=expires_at-interval '1 hour' where tenant_id=$1",
    ],
    ["inconsistent", "update subscriptions set canceled_at='2030-01-01' where tenant_id=$1"],
    // Provedor: sem a confirmação do cancelamento, o cliente poderia continuar sendo cobrado.
    [
      "billing_unconfirmed",
      "update subscriptions set subscription_ref='ref-'||tenant_id where tenant_id=$1",
    ],
    ["billing_unconfirmed", "update subscription_effects set completed_at=null where tenant_id=$1"],
    ["billing_unconfirmed", "update subscription_commands set status='pending' where tenant_id=$1"],
  ])("%s: não fecha, não muda nada e a reversão continua possível", async (reason, change) => {
    const w = await world();
    await q(change, w.a.tenantId);
    const before = await company(w.a.tenantId);
    expect(await close(w, D92)).toEqual({ status: "suspended", reason });
    expect(await company(w.a.tenantId)).toEqual(before);
    expect(await statusOf(w.a.tenantId)).toBe("canceled");
  });

  it("cancelamento confirmado no provedor libera o fechamento", async () => {
    const w = await world();
    await q(
      "update subscriptions set subscription_ref='ref-'||tenant_id where tenant_id=$1",
      w.a.tenantId,
    );
    await q(
      `insert into subscription_commands(id,tenant_id,user_id,client_request_id,action,expected_version,cancellation_id,status)
       values ($1,$2,$3,$4,'cancel',1,$5,'applied')`,
      uuidv7(),
      w.a.tenantId,
      w.a.userId,
      uuidv7(),
      w.generation,
    );
    expect(await close(w)).toEqual({ status: "closed" });
  });
});

describe("o que não segura o fechamento", () => {
  it("aviso aberto de quem deixou de ser dono", async () => {
    const w = await world();
    await q(
      `insert into subscription_effects(id,tenant_id,generation,action,milestone,recipient_id,due_at)
       values ($1,$2,$3,'delivery_notice','export_ready_1',$4,now())`,
      uuidv7(),
      w.a.tenantId,
      w.generation,
      w.manager,
    );
    expect(await close(w)).toEqual({ status: "closed" });
  });

  it("pacote sob demanda ainda no prazo ou em geração (padrão provisório)", async () => {
    const w = await world();
    for (const status of ["ready", "generating"]) {
      const id = uuidv7();
      await q(
        "insert into subscription_packages(id,tenant_id,user_id,client_request_id,status,selection) values ($1,$2,$3,$4,$5,'{}')",
        id,
        w.a.tenantId,
        w.a.userId,
        uuidv7(),
        status,
      );
      await q(
        "insert into subscription_parts(id,tenant_id,package_id,position,row_count,expires_at) values ($1,$2,$3,0,0,'2026-12-31')",
        uuidv7(),
        w.a.tenantId,
        id,
      );
    }
    expect(await close(w)).toEqual({ status: "closed" });
  });
});

describe("geração e reversão", () => {
  const reverseSql = `update subscriptions set cancellation_id=null,canceled_at=null,canceled_by=null,
    cancellation_reason=null,cancellation_text=null where tenant_id=$1`;

  it("reverter e cancelar de novo: o fechamento da geração antiga não tem efeito", async () => {
    const w = await world();
    await q(reverseSql, w.a.tenantId);
    await q("update tenants set status='active' where id=$1", w.a.tenantId);
    let before = await company(w.a.tenantId);
    expect(await close(w)).toEqual({ status: "stale" });
    expect(await company(w.a.tenantId)).toEqual(before);

    await q(
      "update subscriptions set cancellation_id=$2,canceled_at=$3,canceled_by=$4,cancellation_reason='price' where tenant_id=$1",
      w.a.tenantId,
      uuidv7(),
      CANCELED_AT,
      w.a.userId,
    );
    await q("update tenants set status='canceled' where id=$1", w.a.tenantId);
    before = await company(w.a.tenantId);
    expect(await close(w)).toEqual({ status: "stale" });
    expect(await company(w.a.tenantId)).toEqual(before);
  });

  it("a reversão que chegou primeiro vence: o fechamento espera a trava e desiste", async () => {
    const w = await world();
    const outcome = await runBlockedBy(
      db.admin,
      (client) =>
        client.query("select 1 from subscriptions where tenant_id=$1 for update", [w.a.tenantId]),
      () => close(w),
      async (client) => {
        await client.query(reverseSql, [w.a.tenantId]);
        await client.query("update tenants set status='active' where id=$1", [w.a.tenantId]);
      },
    );
    expect(outcome).toEqual({ status: "stale" });
    expect(await statusOf(w.a.tenantId)).toBe("active");
    expect(await q("select id from entries where tenant_id=$1", w.a.tenantId)).toHaveLength(2);
  });

  it("o fechamento que chegou primeiro vence: a reversão espera e encontra a conta encerrada", async () => {
    const w = await world();
    let reversal: Promise<string> | undefined;
    const outcome = await runBlockedBy(
      db.admin,
      // Segura o fechamento no meio, já com a trava da assinatura.
      (client) =>
        client.query("select 1 from suppliers where tenant_id=$1 for update", [w.a.tenantId]),
      () => close(w),
      async () => {
        reversal = withTenant(
          appDb,
          w.a.tenantId,
          async (tx) => (await lockAccount(tx, w.a.tenantId)).status,
        );
        await new Promise((resolve) => setTimeout(resolve, 200));
      },
    );
    expect(outcome).toEqual({ status: "closed" });
    expect(await reversal).toBe("closed");
  });
});

describe("o que é eliminado (RF37.CA02)", () => {
  it("nada de Orion sobra, Cedro e o dono comum ficam idênticos e a prova não tem dado pessoal", async () => {
    const w = await world();
    const untouched = async () => ({
      cedro: await company(w.b.tenantId),
      comum: await rowsWhere(
        "to_jsonb(t)::text like '%'||$1||'%' and to_jsonb(t)::text not like '%'||$2||'%'",
        w.shared,
        w.a.tenantId,
      ),
      equipe: await q("select * from users where id=$1", w.staff),
      parecida: await q("select * from inbound_messages where id=$1", w.lookalike),
      sistema: await q("select * from tax_rules order by id"),
    });
    const before = await untouched();
    expect(before.comum).toHaveProperty("sessions");
    expect(Object.keys(await holding(w.marks)).length).toBeGreaterThan(10);

    expect(await close(w)).toEqual({ status: "closed" });

    expect(await untouched()).toEqual(before);
    // O telefone só sobra na mensagem sem associação comprovada, que não é atribuída a Orion.
    const leftovers = await holding(w.marks);
    expect(Object.keys(leftovers)).toEqual(["inbound_messages"]);
    expect(leftovers.inbound_messages).toHaveLength(1);
    expect(leftovers.inbound_messages?.[0]).toContain(w.lookalike);

    // Só a lápide, a guarda de cobrança, a trilha da equipe sem alvo e a prova citam a empresa.
    expect(Object.keys(await company(w.a.tenantId)).sort()).toEqual([
      "internal_audit",
      "subscription_invoices",
      "subscription_purges",
      "subscriptions",
      "tenants",
    ]);
    for (const [table, action] of Object.entries(CLOSURE_TABLES)) {
      const [row] = await q(
        `select count(*)::int as n from ${table} where tenant_id=$1`,
        w.a.tenantId,
      );
      if (action === "eliminate") expect(row?.n, table).toBe(0);
    }
    expect((await q("select * from tenants where id=$1", w.a.tenantId))[0]).toMatchObject({
      name: "Empresa encerrada",
      status: "closed",
      legal_name: null,
      cnpj: null,
      segment: null,
      revenue_range: null,
      trial_started_at: null,
      trial_ends_at: null,
      terms_accepted_at: null,
      terms_accepted_by: null,
      referral_code_id: null,
    });
    expect(
      (await q("select * from subscriptions where tenant_id=$1", w.a.tenantId))[0],
    ).toMatchObject({
      cancellation_id: null,
      canceled_by: null,
      cancellation_text: null,
      payment_method_label: null,
    });
    expect(
      await q(
        "select target,metadata,actor_user_id from internal_audit where tenant_id=$1",
        w.a.tenantId,
      ),
    ).toEqual([{ target: null, metadata: {}, actor_user_id: w.staff }]);
    for (const person of [w.a.userId, w.manager]) {
      expect((await q("select * from users where id=$1", person))[0]).toMatchObject({
        name: "Pessoa removida",
        email: null,
        phone_e164: null,
        email_verified: false,
        two_factor_enabled: false,
        image: null,
        last_login_at: null,
        accounting_office: null,
        crc: null,
      });
      for (const table of ["sessions", "accounts", "two_factors", "auth_audit"])
        expect(await q(`select 1 from ${table} where user_id=$1`, person), table).toEqual([]);
      expect(await q("select 1 from verifications where value=$1", person)).toEqual([]);
    }

    const [proof] = await q("select * from subscription_purges where tenant_id=$1", w.a.tenantId);
    expect(proof).toMatchObject({ generation: w.generation, verified_at: null, created_at: D91 });
    expect(proof?.counts).toMatchObject({
      entries: 2,
      entry_versions: 3,
      users: 2,
      memberships: 3,
    });
    expect(Object.values(proof?.counts as object).every(Number.isInteger)).toBe(true);
  });

  it("pessoa da equipe interna, pelo e-mail ou pela trilha, fica intacta mesmo sendo dona só de Orion", async () => {
    for (const how of ["email", "trilha"]) {
      const w = await world();
      if (how === "email") await q("update users set email=$2 where id=$1", w.a.userId, STAFF);
      else
        await q(
          "insert into internal_audit(id,actor_user_id,action) values ($1,$2,'teste')",
          uuidv7(),
          w.a.userId,
        );
      const before = await q("select * from users where id=$1", w.a.userId);
      expect(await close(w)).toEqual({ status: "closed" });
      expect(await q("select * from users where id=$1", w.a.userId)).toEqual(before);
      expect(await q("select 1 from sessions where user_id=$1", w.a.userId)).toHaveLength(1);
      await q("update users set email=null where id=$1", w.a.userId);
    }
  });

  it("vínculo desativado em outra empresa também preserva a pessoa", async () => {
    const w = await world();
    await q(
      "insert into memberships(id,tenant_id,user_id,role,status,deactivated_at) values ($1,$2,$3,'staff','deactivated',now())",
      uuidv7(),
      w.b.tenantId,
      w.a.userId,
    );
    const before = await q("select * from users where id=$1", w.a.userId);
    expect(await close(w)).toEqual({ status: "closed" });
    expect(await q("select * from users where id=$1", w.a.userId)).toEqual(before);
    expect(await q("select 1 from inbound_messages where id=$1", w.loose)).toHaveLength(1);
  });

  it.each([
    "subscription_parts",
    "entries",
    "inbound_messages",
    "membership_units",
    "units",
    "sessions",
  ])("falha ao apagar %s desfaz tudo", async (table) => {
    const w = await world();
    const before = [await company(w.a.tenantId), await holding(w.marks)];
    await q(
      "create function falha_injetada() returns trigger language plpgsql as $$ begin raise exception 'injetada'; end $$",
    );
    await q(
      `create trigger falha before delete on ${table} for each statement execute function falha_injetada()`,
    );
    try {
      await expect(close(w)).rejects.toThrow();
    } finally {
      await q("drop function falha_injetada() cascade");
    }
    expect([await company(w.a.tenantId), await holding(w.marks)]).toEqual(before);
    expect(await close(w)).toEqual({ status: "closed" });
  });

  it.each(["update tenants", "update users", "insert into subscription_purges"])(
    "falha em %s desfaz tudo",
    async (statement) => {
      const w = await world();
      const before = await company(w.a.tenantId);
      const [event, table] = [statement.split(" ")[0], statement.split(" ").at(-1)];
      await q(
        "create function falha_injetada() returns trigger language plpgsql as $$ begin raise exception 'injetada'; end $$",
      );
      await q(
        `create trigger falha before ${event} on ${table} for each statement execute function falha_injetada()`,
      );
      try {
        await expect(close(w)).rejects.toThrow();
      } finally {
        await q("drop function falha_injetada() cascade");
      }
      expect(await company(w.a.tenantId)).toEqual(before);
    },
  );
});

describe("classificação das tabelas", () => {
  it("toda tabela com tenant_id está classificada como eliminar, anonimizar ou reter", async () => {
    // Tabela nova (ex.: report_pdfs, ask_history e ask_attempts da F11) entra em account-closure.ts.
    const rows = await q(
      `select c.table_name from information_schema.columns c
        join information_schema.tables t using (table_schema,table_name)
       where c.table_schema='public' and c.column_name='tenant_id' and t.table_type='BASE TABLE' order by 1`,
    );
    expect(Object.keys(CLOSURE_TABLES).sort()).toEqual(rows.map((row) => row.table_name));
  });

  it("toda tabela eliminada recusa gravação nova de empresa encerrada", async () => {
    const rows = await q(
      "select tgrelid::regclass::text as name from pg_trigger where tgname='refuse_closed_company' order by 1",
    );
    const written = Object.entries(CLOSURE_TABLES).filter(([, action]) => action === "eliminate");
    // Históricos escritos só pelos gatilhos das próprias tabelas de origem.
    const derived = ["subscription_intervals", "subscription_routing"];
    const expected = written.map(([table]) => table).filter((table) => !derived.includes(table));
    expect(rows.map((row) => row.name).sort()).toEqual(
      [...expected, "subscription_invoices"].sort(),
    );
  });
});

describe("depois do fechamento", () => {
  it("nenhum papel recria dado da empresa, em inserção nova ou por atribuição", async () => {
    const w = await world();
    const inserts = insertsFor(w.a);
    await close(w);
    const before = await company(w.a.tenantId);
    for (const table of [
      "ai_usage",
      "audit_log",
      "categories",
      "suppliers",
      "units",
      "outbound_messages",
      "internal_alerts",
    ]) {
      const statement = inserts[table];
      if (!statement) throw new Error(table);
      await asTenant(db.app, w.a.tenantId, async (client) => {
        expect(await attempt(client, statement.sql, statement.params), table).toEqual({
          error: "23514",
        });
      });
    }
    await expect(
      db.ingest.query("update inbound_messages set tenant_id=$2 where id=$1", [
        w.lookalike,
        w.a.tenantId,
      ]),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      db.auth.query("insert into units(id,tenant_id,name) values ($1,$2,'X')", [
        uuidv7(),
        w.a.tenantId,
      ]),
    ).rejects.toMatchObject({ code: "23514" });
    expect(await company(w.a.tenantId)).toEqual(before);
  });

  it("gravação em curso termina antes e também é eliminada; a que chega durante é recusada", async () => {
    const w = await world();
    const insert = (id: string) =>
      [
        "insert into audit_log(id,tenant_id,action) values ($1,$2,'tardia')",
        [id, w.a.tenantId],
      ] as const;
    const outcome = await runBlockedBy(
      db.admin,
      (client) => client.query(insert(uuidv7())[0], [...insert(uuidv7())[1]]),
      () => close(w),
      async () => undefined,
    );
    expect(outcome).toEqual({ status: "closed" });
    expect(await q("select 1 from audit_log where tenant_id=$1", w.a.tenantId)).toEqual([]);

    const other = await world();
    let late: Promise<unknown> | undefined;
    await runBlockedBy(
      db.admin,
      (client) =>
        client.query("select 1 from suppliers where tenant_id=$1 for update", [other.a.tenantId]),
      () => close(other),
      async () => {
        late = db.admin
          .query("insert into audit_log(id,tenant_id,action) values ($1,$2,'tardia')", [
            uuidv7(),
            other.a.tenantId,
          ])
          .then(
            () => "gravou",
            (error: { code?: string }) => error.code,
          );
        await new Promise((resolve) => setTimeout(resolve, 200));
      },
    );
    expect(await late).toBe("23514");
    expect(await q("select 1 from audit_log where tenant_id=$1", other.a.tenantId)).toEqual([]);
  });

  it("o papel app continua sem DELETE no histórico e sem marcar a conta como encerrada", async () => {
    const w = await world();
    await asTenant(db.app, w.a.tenantId, async (client) => {
      for (const statement of [
        "delete from entries",
        "delete from entry_versions",
        "delete from audit_log",
        "delete from subscription_events",
        "delete from subscription_purges",
        "delete from tenants",
        "insert into subscription_purges(id,tenant_id,generation,counts) values (gen_random_uuid(),$1,gen_random_uuid(),'{}')",
      ])
        expect(
          await attempt(client, statement, statement.includes("$1") ? [w.a.tenantId] : []),
          statement,
        ).toEqual({ error: "42501" });
      expect(
        await attempt(client, "update tenants set status='closed' where id=$1", [w.a.tenantId]),
      ).toEqual({
        error: "42501",
      });
    });
    await expect(
      closeAccount(appDb, {
        tenantId: w.a.tenantId,
        generation: w.generation,
        now: D91,
        staffEmails,
      }),
    ).rejects.toThrow();
    expect(await statusOf(w.a.tenantId)).toBe("canceled");
    const functions = await q(
      `select p.proname, r.rolname from pg_proc p cross join pg_roles r
        where p.proname like 'refuse_closed%' and r.rolname in ('app','app_ingest','app_auth','app_internal')
          and has_function_privilege(r.oid,p.oid,'execute')`,
    );
    expect(functions).toEqual([]);
  });
});

describe("operações com arquivo em curso", () => {
  const gateFor = () => createFileGate({ connectionString: db.urls.app, appDb });

  it("o fechamento não espera a rede nem segura a reversão: devolve `operations` e tenta depois", async () => {
    const w = await world();
    const gate = gateFor();
    const others = gateFor();
    try {
      const first = await gate.enter(w.a.tenantId);
      const second = await gate.enter(w.a.tenantId);
      const remote = await others.enter(w.a.tenantId);
      const before = await company(w.a.tenantId);
      expect(await close(w)).toEqual({ status: "waiting", reason: "operations" });
      expect(await first.release()).toBe(true);
      expect(await remote.release()).toBe(true);
      expect(await close(w)).toEqual({ status: "waiting", reason: "operations" });
      expect(await company(w.a.tenantId)).toEqual(before);
      // Operação de outra empresa não interfere.
      const cedro = await gate.enter(w.b.tenantId);
      expect(await second.release()).toBe(true);
      expect(await close(w)).toEqual({ status: "closed" });
      expect(await cedro.release()).toBe(true);
      await expect(gate.enter(w.a.tenantId)).rejects.toMatchObject({ reason: "closed" });
    } finally {
      await gate.close();
      await others.close();
    }
  });

  it("muitas operações ao mesmo tempo dividem a conexão sem consultas concorrentes", async () => {
    const w = await world();
    const gate = gateFor();
    const warnings: string[] = [];
    const listen = (warning: Error) => warnings.push(warning.message);
    process.on("warning", listen);
    try {
      const operations = await Promise.all(
        Array.from({ length: 20 }, () => gate.enter(w.a.tenantId)),
      );
      expect(await close(w)).toMatchObject({ reason: "operations" });
      expect(await Promise.all(operations.map((o) => o.release()))).toEqual(
        operations.map(() => true),
      );
      expect(await close(w)).toEqual({ status: "closed" });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(warnings).toEqual([]);
    } finally {
      process.off("warning", listen);
      await gate.close();
    }
  });

  it("quem chega durante o fechamento espera só o SQL e é recusado", async () => {
    const w = await world();
    const gate = gateFor();
    try {
      let late: Promise<unknown> | undefined;
      await runBlockedBy(
        db.admin,
        (client) =>
          client.query("select 1 from suppliers where tenant_id=$1 for update", [w.a.tenantId]),
        () => close(w),
        async () => {
          late = gate.enter(w.a.tenantId).then(
            () => "entrou",
            (error: { reason?: string }) => error.reason,
          );
          await new Promise((resolve) => setTimeout(resolve, 200));
        },
      );
      expect(await late).toBe("closed");
    } finally {
      await gate.close();
    }
  });

  it("processo morto solta o registro; quem perdeu a conexão fica sabendo", async () => {
    const w = await world();
    const gate = gateFor();
    try {
      const operation = await gate.enter(w.a.tenantId);
      expect(await close(w)).toMatchObject({ reason: "operations" });
      const aborted = new Promise((resolve) => operation.signal.addEventListener("abort", resolve));
      await q(
        "select pg_terminate_backend(l.pid) from pg_locks l where l.locktype='advisory' and l.mode='ShareLock'",
      );
      await aborted;
      expect(await operation.release()).toBe(false);
      expect(await close(w)).toEqual({ status: "closed" });
      // A conexão perdida não derruba o registro das próximas.
      expect(await (await gate.enter(w.b.tenantId)).release()).toBe(true);
    } finally {
      await gate.close();
    }
  });
});

describe("manifesto", () => {
  it("só a geração fechada tem limpeza; a conclusão soma os arquivos e é única", async () => {
    const w = await world();
    const manifest = { tenantId: w.a.tenantId, generation: w.generation };
    expect(await pendingPurge(adminDb, manifest)).toBe(false);
    await close(w);
    expect(await pendingPurge(adminDb, manifest)).toBe(true);
    expect(await pendingPurge(adminDb, { ...manifest, generation: uuidv7() })).toBe(false);
    expect(await pendingPurge(adminDb, { ...manifest, tenantId: w.b.tenantId })).toBe(false);
    await recordPurge(adminDb, manifest, { media: 2 }, null);
    expect(await pendingPurge(adminDb, manifest)).toBe(true);
    await recordPurge(adminDb, manifest, { media: 1, exports: 4 }, D92);
    expect(await pendingPurge(adminDb, manifest)).toBe(false);
    const [proof] = await q(
      "select counts,verified_at from subscription_purges where tenant_id=$1",
      w.a.tenantId,
    );
    expect(proof).toMatchObject({
      verified_at: D92,
      counts: { files_media: 3, files_exports: 4, exports: 1, entries: 2 },
    });
  });

  it("a conclusão exige a conferência SQL: sobra em uma tabela impede", async () => {
    const w = await world();
    const manifest = { tenantId: w.a.tenantId, generation: w.generation };
    await close(w);
    const client = await db.admin.connect();
    try {
      await client.query("begin");
      await client.query("set local session_replication_role='replica'");
      await client.query("insert into audit_log(id,tenant_id,action) values ($1,$2,'sobra')", [
        uuidv7(),
        w.a.tenantId,
      ]);
      await client.query("commit");
    } finally {
      client.release();
    }
    await expect(recordPurge(adminDb, manifest, {}, D92)).rejects.toThrow();
    expect(await pendingPurge(adminDb, manifest)).toBe(true);
  });
});

describe("restauração de cópia anterior", () => {
  it("reaplica a eliminação pelo registro, sem depender das condições de entrega", async () => {
    const w = await world();
    const copy: Record<string, unknown[]> = {};
    for (const table of TABLES)
      copy[table] = (await q(`select to_jsonb(t) as r from ${table} t`)).map((row) => row.r);
    await close(w);
    const [record] = (await closureRecords(adminDb)).filter((r) => r.tenantId === w.a.tenantId);
    expect(record).toEqual({ tenantId: w.a.tenantId, generation: w.generation, closedAt: D91 });
    if (!record) throw new Error("registro ausente");

    // A cópia sintética volta inteira, inclusive sem a prova e antes do cancelamento.
    const client = await db.admin.connect();
    try {
      await client.query("begin");
      await client.query("set local session_replication_role='replica'");
      for (const table of TABLES) {
        await client.query(`delete from ${table}`);
        await client.query(
          `insert into ${table} overriding system value select * from jsonb_populate_recordset(null::${table},$1::jsonb)`,
          [JSON.stringify(copy[table])],
        );
      }
      await client.query("update tenants set status='active' where id=$1", [w.a.tenantId]);
      await client.query(
        "update subscriptions set cancellation_id=null,canceled_at=null,canceled_by=null,cancellation_reason=null,cancellation_text=null where tenant_id=$1",
        [w.a.tenantId],
      );
      await client.query("commit");
    } finally {
      client.release();
    }
    expect(await holding(w.marks)).toHaveProperty("entries");
    const cedro = await company(w.b.tenantId);

    expect(await reapplyClosure(adminDb, record, staffEmails)).toBe(true);
    expect(Object.keys(await holding(w.marks))).toEqual(["inbound_messages"]);
    expect(await statusOf(w.a.tenantId)).toBe("closed");
    expect(await company(w.b.tenantId)).toEqual(cedro);
    // Os arquivos da cópia também precisam sair de novo.
    expect(await pendingPurge(adminDb, record)).toBe(true);
    expect(await reapplyClosure(adminDb, { ...record, tenantId: uuidv7() }, staffEmails)).toBe(
      false,
    );
  });

  it("deliveriesSettled segue sem efeito para a conta encerrada", async () => {
    const w = await world();
    await close(w);
    const settled = await adminDb.transaction(async (tx) => {
      await tx.execute(sql`select 1`);
      return deliveriesSettled(tx, w.a.tenantId, w.generation, D92);
    });
    expect(settled).toBe(false);
  });
});
