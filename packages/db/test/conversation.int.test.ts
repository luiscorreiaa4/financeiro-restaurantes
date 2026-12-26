import { type DeliveryRequest, normalizeBrazilianPhone } from "@app/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase } from "../src/client";
import { createInboundIngestRepo } from "../src/inbound-ingest-repo";
import { createInboundProcessingRepo } from "../src/inbound-processing-repo";
import { createInboundSenderRepo } from "../src/inbound-sender-repo";
import { createOutboundMessageRepo } from "../src/outbound-message-repo";
import { createSenderDirectory } from "../src/sender-directory";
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

const ingestDb = () => createDatabase(db.ingest);
const appDb = () => createDatabase(db.app);

/** Mensagem recebida ainda sem tenant, como o webhook a deixa. */
async function receive(raw: unknown = {}): Promise<{ id: string; waMessageId: string }> {
  const waMessageId = `wamid.${uuidv7()}`;
  const [stored] = await createInboundIngestRepo(ingestDb()).saveMessages([
    { waMessageId, waId: "551187654321", waUserId: null, type: "text", text: "oi", raw },
  ]);
  return { id: stored?.id ?? "", waMessageId };
}

describe("SenderDirectory", () => {
  const directory = () => createSenderDirectory(ingestDb());

  it("acha o usuário pelo telefone canônico, com papel, restaurante e unidades", async () => {
    const found = await directory().findMemberships([a.phone]);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      tenantId: a.tenantId,
      tenantName: "Restaurante A",
      userId: a.userId,
      role: "owner",
      status: "active",
      allUnits: true,
      unitIds: [],
      defaultUnitId: null,
      permissions: [],
      tenantUnitIds: [a.unitId],
      deactivatedAt: null,
    });
  });

  it("devolve nome, apelidos e situação das unidades e a empresa escolhida por trocar empresa", async () => {
    await db.admin.query("update units set aliases = array['centro'] where id = $1", [a.unitId]);
    const found = await directory().findMemberships([a.phone]);
    expect(found[0]?.tenantUnits).toEqual([
      { id: a.unitId, name: "Matriz", aliases: ["centro"], status: "active" },
    ]);
    expect(found[0]?.preferredAt).toBeNull();
    await db.admin.query("update units set aliases = '{}' where id = $1", [a.unitId]);
  });

  it("devolve a lista de unidades de acesso, a unidade padrão e as permissões do vínculo", async () => {
    const praia = uuidv7();
    const userId = uuidv7();
    const membershipId = uuidv7();
    await db.admin.query("insert into units (id, tenant_id, name) values ($1, $2, 'Praia')", [
      praia,
      a.tenantId,
    ]);
    await db.admin.query(
      "insert into users (id, name, phone_e164) values ($1, 'Gerente da Praia', '+5511900001234')",
      [userId],
    );
    await db.admin.query(
      `insert into memberships (id, tenant_id, user_id, role, default_unit_id, permissions, status)
       values ($1, $2, $3, 'manager', $4, '["VER_FOLHA"]', 'invited')`,
      [membershipId, a.tenantId, userId, praia],
    );
    await db.admin.query(
      "insert into membership_units (id, tenant_id, membership_id, unit_id) values ($1, $2, $3, $4)",
      [uuidv7(), a.tenantId, membershipId, praia],
    );
    const found = await directory().findMemberships(["+5511900001234"]);
    expect(found[0]).toMatchObject({
      status: "invited",
      allUnits: false,
      unitIds: [praia],
      defaultUnitId: praia,
      permissions: ["VER_FOLHA"],
    });
  });

  it("acha o usuário pelo telefone sem o 9º dígito, como o webhook entrega", async () => {
    const phone = normalizeBrazilianPhone("551187654321");
    if (!phone.ok) throw new Error("telefone inválido no teste");
    const userId = uuidv7();
    await db.admin.query("insert into users (id, name, phone_e164) values ($1, 'Com nove', $2)", [
      userId,
      phone.value.e164,
    ]);
    await db.admin.query(
      "insert into memberships (id, tenant_id, user_id, role) values ($1, $2, $3, 'staff')",
      [uuidv7(), a.tenantId, userId],
    );
    const found = await directory().findMemberships(phone.value.lookupCandidates);
    expect(found.map((m) => m.userId)).toEqual([userId]);
  });

  it("devolve um vínculo por restaurante quando o usuário está em dois", async () => {
    await db.admin.query(
      "insert into memberships (id, tenant_id, user_id, role) values ($1, $2, $3, 'manager')",
      [uuidv7(), b.tenantId, a.userId],
    );
    const found = await directory().findMemberships([a.phone]);
    expect(found.map((m) => m.tenantId).sort()).toEqual([a.tenantId, b.tenantId].sort());
    await db.admin.query(
      "delete from subscription_routing where tenant_id=$1 and membership_id in (select id from memberships where user_id=$2)",
      [b.tenantId, a.userId],
    );
    await db.admin.query("delete from memberships where tenant_id = $1 and user_id = $2", [
      b.tenantId,
      a.userId,
    ]);
  });

  it("devolve o vínculo desativado com a data, sem apagar nada", async () => {
    await db.admin.query(
      "update memberships set deactivated_at = '2026-10-01T12:00:00Z' where tenant_id = $1",
      [b.tenantId],
    );
    const found = await directory().findMemberships([b.phone]);
    expect(found[0]?.deactivatedAt).toEqual(new Date("2026-10-01T12:00:00Z"));
    expect(found[0]?.status).toBe("deactivated");
    await db.admin.query("update memberships set deactivated_at = null where tenant_id = $1", [
      b.tenantId,
    ]);
  });

  it("telefone sem cadastro e lista vazia devolvem vazio", async () => {
    expect(await directory().findMemberships(["+5511900000000"])).toEqual([]);
    expect(await directory().findMemberships([])).toEqual([]);
  });
});

describe("InboundSenderRepo", () => {
  const repo = () => createInboundSenderRepo(ingestDb());
  const owner = (f: TenantFixture) => ({ tenantId: f.tenantId, userId: f.userId });

  it("atribui tenant e usuário à mensagem, que passa a ser visível para o tenant", async () => {
    const { id } = await receive();
    expect(await repo().assignSender(id, owner(a))).toBe(true);
    const { rows } = await db.admin.query(
      "select tenant_id, user_id from inbound_messages where id = $1",
      [id],
    );
    expect(rows[0]).toEqual({ tenant_id: a.tenantId, user_id: a.userId });
  });

  it("repetir a atribuição (retry do job) continua funcionando", async () => {
    const { id } = await receive();
    expect(await repo().assignSender(id, owner(a))).toBe(true);
    expect(await repo().assignSender(id, owner(a))).toBe(true);
  });

  it("uma mensagem já atribuída nunca troca de tenant", async () => {
    const { id } = await receive();
    await repo().assignSender(id, owner(a));
    expect(await repo().assignSender(id, owner(b))).toBe(false);
    const { rows } = await db.admin.query("select tenant_id from inbound_messages where id = $1", [
      id,
    ]);
    expect(rows[0].tenant_id).toBe(a.tenantId);
  });

  it("mensagem inexistente não é atribuída", async () => {
    expect(await repo().assignSender(uuidv7(), owner(a))).toBe(false);
  });
});

describe("claim devolve a mensagem citada no reply", () => {
  const claim = (id: string) => createInboundProcessingRepo(ingestDb()).claim(id);

  it("lê context.id do payload bruto", async () => {
    const { id } = await receive({ message: { context: { id: "wamid.CONFIRMACAO1" } } });
    expect((await claim(id))?.replyToWaMessageId).toBe("wamid.CONFIRMACAO1");
  });

  it("é nulo quando a mensagem não cita nada", async () => {
    const { id } = await receive({ message: { id: "x" } });
    expect((await claim(id))?.replyToWaMessageId).toBeNull();
  });
});

describe("TenantConversationRepo", () => {
  const repo = () => createTenantConversationRepo(appDb());

  describe("opt-in", () => {
    it("registra na primeira mensagem e não duplica nas seguintes", async () => {
      const user = uuidv7();
      await db.admin.query("insert into users (id, name, phone_e164) values ($1, 'Novo', $2)", [
        user,
        "+5511911112222",
      ]);
      const first = await receive();
      await createInboundSenderRepo(ingestDb()).assignSender(first.id, {
        tenantId: a.tenantId,
        userId: user,
      });
      const input = { tenantId: a.tenantId, userId: user, inboundMessageId: first.id };
      expect(await repo().recordOptIn(input)).toBe(true);
      expect(await repo().recordOptIn(input)).toBe(false);
      const { rows } = await db.admin.query(
        "select source, inbound_message_id from whatsapp_opt_ins where user_id = $1",
        [user],
      );
      expect(rows).toEqual([{ source: "first_message", inbound_message_id: first.id }]);
    });

    it("a primeira mensagem ativa o vínculo convidado e registra o consentimento (RF05.CA07)", async () => {
      const user = uuidv7();
      await db.admin.query(
        "insert into users (id, name, phone_e164) values ($1, 'Convidado', $2)",
        [user, "+5511911113333"],
      );
      await db.admin.query(
        "insert into memberships (id, tenant_id, user_id, role, status) values ($1, $2, $3, 'staff', 'invited')",
        [uuidv7(), a.tenantId, user],
      );
      const first = await receive();
      await createInboundSenderRepo(ingestDb()).assignSender(first.id, {
        tenantId: a.tenantId,
        userId: user,
      });
      await repo().recordOptIn({ tenantId: a.tenantId, userId: user, inboundMessageId: first.id });
      const { rows } = await db.admin.query(
        "select status from memberships where tenant_id = $1 and user_id = $2",
        [a.tenantId, user],
      );
      expect(rows).toEqual([{ status: "active" }]);
    });

    it("não reativa vínculo desativado", async () => {
      const user = uuidv7();
      await db.admin.query("insert into users (id, name, phone_e164) values ($1, 'Saiu', $2)", [
        user,
        "+5511911114444",
      ]);
      await db.admin.query(
        "insert into memberships (id, tenant_id, user_id, role, status, deactivated_at) values ($1, $2, $3, 'staff', 'deactivated', now())",
        [uuidv7(), a.tenantId, user],
      );
      const first = await receive();
      await createInboundSenderRepo(ingestDb()).assignSender(first.id, {
        tenantId: a.tenantId,
        userId: user,
      });
      await repo().recordOptIn({ tenantId: a.tenantId, userId: user, inboundMessageId: first.id });
      const { rows } = await db.admin.query(
        "select status from memberships where tenant_id = $1 and user_id = $2",
        [a.tenantId, user],
      );
      expect(rows).toEqual([{ status: "deactivated" }]);
    });

    it("exige que a mensagem de origem seja do mesmo tenant", async () => {
      const { id } = await receive();
      await createInboundSenderRepo(ingestDb()).assignSender(id, {
        tenantId: b.tenantId,
        userId: b.userId,
      });
      await expect(
        repo().recordOptIn({ tenantId: a.tenantId, userId: uuidv7(), inboundMessageId: id }),
      ).rejects.toThrow();
    });
  });

  describe("resposta a uma mensagem nossa", () => {
    /** Uma mensagem de origem nova por resposta: só pode haver uma confirmação por origem. */
    const saveOutbound = async (
      f: TenantFixture,
      waMessageId: string,
      purpose: "confirmation" | "help",
    ): Promise<string> => {
      const inboundMessageId = uuidv7();
      await db.admin.query(
        `insert into inbound_messages (id, tenant_id, user_id, wa_message_id, type, text, raw, status)
         values ($1, $2, $3, $4, 'text', 'x', '{}', 'processed')`,
        [inboundMessageId, f.tenantId, f.userId, `wamid.${uuidv7()}`],
      );
      await createOutboundMessageRepo({ ingest: ingestDb(), app: appDb() }).save({
        waMessageId,
        toWaId: f.phone.replace("+", ""),
        text: "Registrado",
        purpose,
        tenantId: f.tenantId,
        inboundMessageId,
        repliedToWaMessageId: null,
      });
      return inboundMessageId;
    };

    it("reconhece a confirmação do próprio tenant, com a mensagem que a originou", async () => {
      const origin = await saveOutbound(a, "dev.out.confirmacao-a", "confirmation");
      expect(await repo().findReplyTarget(a.tenantId, "dev.out.confirmacao-a")).toMatchObject({
        inboundMessageId: origin,
        purpose: "confirmation",
      });
    });

    it("distingue confirmação de mensagem de ajuda", async () => {
      await saveOutbound(a, "dev.out.ajuda-a", "help");
      expect((await repo().findReplyTarget(a.tenantId, "dev.out.ajuda-a"))?.purpose).toBe("help");
    });

    it("não reconhece a mensagem de outro tenant, nem uma id desconhecida", async () => {
      await saveOutbound(b, "dev.out.confirmacao-b", "confirmation");
      expect(await repo().findReplyTarget(a.tenantId, "dev.out.confirmacao-b")).toBeNull();
      expect(await repo().findReplyTarget(a.tenantId, "dev.out.nao-existe")).toBeNull();
    });
  });

  describe("pergunta pendente", () => {
    const now = new Date("2026-10-28T15:00:00Z");
    const ask = (f: TenantFixture, userId: string, expiresAt: string) =>
      db.admin.query(
        `insert into pending_questions (id, tenant_id, user_id, inbound_message_id, draft, question, expires_at)
         values ($1, $2, $3, $4, '{}', 'Qual o valor?', $5)`,
        [uuidv7(), f.tenantId, userId, f.inboundMessageId, expiresAt],
      );
    const deliver = (f: TenantFixture) =>
      db.admin.query(
        `insert into outbound_messages (id, tenant_id, inbound_message_id, wa_message_id, to_wa_id, purpose, text)
         values ($1, $2, $3, $4, '551187654321', 'question', 'Qual o valor?')
         on conflict do nothing`,
        [uuidv7(), f.tenantId, f.inboundMessageId, `out.${uuidv7()}`],
      );

    it("vê a pergunta ainda válida do usuário só depois de entregue", async () => {
      await db.admin.query("delete from pending_questions");
      await ask(a, a.userId, "2026-10-28T16:00:00Z");
      const input = {
        tenantId: a.tenantId,
        userId: a.userId,
        messageId: a.inboundMessageId,
        now,
      };
      expect(await repo().hasPendingQuestion(input)).toBe(false);
      await deliver(a);
      expect(
        await repo().hasPendingQuestion({
          tenantId: a.tenantId,
          userId: a.userId,
          messageId: a.inboundMessageId,
          now,
        }),
      ).toBe(true);
    });

    it("ignora a pergunta expirada", async () => {
      await db.admin.query("delete from pending_questions");
      await ask(a, a.userId, "2026-10-28T14:59:59Z");
      expect(
        await repo().hasPendingQuestion({
          tenantId: a.tenantId,
          userId: a.userId,
          messageId: a.inboundMessageId,
          now,
        }),
      ).toBe(false);
    });

    it("não mistura perguntas de outro usuário nem de outro tenant", async () => {
      await db.admin.query("delete from pending_questions");
      await ask(b, b.userId, "2026-10-28T16:00:00Z");
      expect(
        await repo().hasPendingQuestion({
          tenantId: a.tenantId,
          userId: a.userId,
          messageId: a.inboundMessageId,
          now,
        }),
      ).toBe(false);
      expect(
        await repo().hasPendingQuestion({
          tenantId: a.tenantId,
          userId: b.userId,
          messageId: a.inboundMessageId,
          now,
        }),
      ).toBe(false);
    });
  });
});

describe("OutboundMessageRepo", () => {
  const repo = () => createOutboundMessageRepo({ ingest: ingestDb(), app: appDb() });

  it("grava resposta a número desconhecido (sem tenant) e a lista para o destinatário", async () => {
    const { id } = await receive();
    const before = new Date(Date.now() - 1000);
    await repo().save({
      waMessageId: `dev.out.${uuidv7()}`,
      toWaId: "5511900001111",
      text: "Não encontrei este número",
      purpose: "notice",
      tenantId: null,
      inboundMessageId: id,
      repliedToWaMessageId: null,
    });
    const listed = await repo().listSince("5511900001111", before);
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ text: "Não encontrei este número", purpose: "notice" });
    expect(await repo().listSince("5511900001111", new Date(Date.now() + 60_000))).toEqual([]);
    expect(await repo().listSince("5511900009999", before)).toEqual([]);
  });

  it("a resposta sem tenant não aparece para nenhum tenant (papel app)", async () => {
    const { rows } = await db.app.query("select count(*)::int as n from outbound_messages");
    expect(rows[0].n).toBe(0);
  });

  it("recusa o mesmo wa_message_id duas vezes", async () => {
    const waMessageId = `dev.out.${uuidv7()}`;
    const message = {
      waMessageId,
      toWaId: "5511900001111",
      text: "x",
      purpose: "notice" as const,
      tenantId: null,
      inboundMessageId: null,
      repliedToWaMessageId: null,
    };
    await repo().save(message);
    await expect(repo().save(message)).rejects.toThrow();
  });
});

describe("última mensagem da pessoa (RF11.R10)", () => {
  const HOUR = 60 * 60 * 1000;
  const now = () => new Date();
  const ago = (ms: number) => new Date(Date.now() - ms);
  const seconds = (date: Date) => String(Math.floor(date.getTime() / 1000));
  const whole = (date: Date) => new Date(Math.floor(date.getTime() / 1000) * 1000);
  const last = (candidates: string[], at = now()) =>
    createInboundSenderRepo(ingestDb()).lastUserMessageAt(candidates, at);
  /** Cada teste usa um número só dele. */
  async function from(waId: string, type: string | null, timestamp: string | null) {
    const id = uuidv7();
    await db.admin.query(
      `insert into inbound_messages(id,wa_message_id,wa_id,type,raw)
       values ($1,$2,$3,'unsupported',$4)`,
      [id, `wamid.${id}`, waId, JSON.stringify({ message: { type, timestamp } })],
    );
    return id;
  }

  it("vale o envio pela pessoa, não a chegada de um webhook atrasado", async () => {
    await from("5511911110001", "text", seconds(ago(25 * HOUR)));
    expect(await last(["+5511911110001"])).toBeNull();
    const recent = ago(HOUR);
    await from("5511911110001", "text", seconds(recent));
    expect(await last(["+5511911110001"])).toEqual(whole(recent));
  });

  it("fora de ordem vale o evento mais recente", async () => {
    const recent = ago(HOUR);
    await from("5511911110002", "text", seconds(recent));
    await from("5511911110002", "audio", seconds(ago(5 * HOUR)));
    expect(await last(["+5511911110002"])).toEqual(whole(recent));
  });

  it("acha o número com e sem o nono dígito, e a mensagem de qualquer empresa", async () => {
    const sent = ago(HOUR);
    const id = await from("551191110003", "text", seconds(sent));
    await db.admin.query("update inbound_messages set tenant_id=$2 where id=$1", [id, b.tenantId]);
    expect(await last(["+5511991110003", "+551191110003"])).toEqual(whole(sent));
  });

  it.each([
    ["evento de sistema", "system", seconds(ago(HOUR))],
    ["sem tipo", null, seconds(ago(HOUR))],
    ["sem instante", "text", null],
    ["instante inválido", "text", "ontem"],
    ["instante futuro", "text", seconds(new Date(Date.now() + HOUR))],
  ])("%s não abre a janela", async (_, type, timestamp) => {
    const waId = `55119${uuidv7().replace(/\D/g, "").slice(-8)}`;
    await from(waId, "text", seconds(ago(25 * HOUR)));
    await from(waId, type, timestamp);
    expect(await last([`+${waId}`])).toBeNull();
  });

  it("conteúdo que o produto não suporta, mandado pela pessoa, conta", async () => {
    const sent = ago(HOUR);
    await from("5511911110004", "sticker", seconds(sent));
    expect(await last(["+5511911110004"])).toEqual(whole(sent));
  });

  it("status de entrega e número sem mensagem não abrem a janela", async () => {
    await createInboundIngestRepo(ingestDb()).saveStatuses([
      {
        waMessageId: `wamid.${uuidv7()}`,
        status: "read",
        recipientId: "5511911110005",
        errorCode: null,
        errorTitle: null,
        errorDetail: null,
        occurredAt: new Date(),
        raw: {},
      },
    ]);
    expect(await last(["+5511911110005"])).toBeNull();
    expect(await last([])).toBeNull();
  });
});

describe("descarte da pergunta nunca enviada (RF37.Obs3)", () => {
  const conversation = () => createTenantConversationRepo(appDb());
  async function question(
    fixture: TenantFixture,
    userId: string,
    { status = "open", draft = {} as object } = {},
  ) {
    const msg = await receive();
    await db.admin.query("update inbound_messages set tenant_id=$2,user_id=$3 where id=$1", [
      msg.id,
      fixture.tenantId,
      userId,
    ]);
    await db.admin.query(
      `insert into pending_questions(id,tenant_id,user_id,inbound_message_id,draft,question,status,expires_at)
       values ($1,$2,$3,$4,$5,'Qual o valor?',$6,now()+interval '1 hour')`,
      [uuidv7(), fixture.tenantId, userId, msg.id, JSON.stringify(draft), status],
    );
    return msg;
  }
  const statusOf = async (messageId: string) =>
    (
      await db.admin.query("select status from pending_questions where inbound_message_id=$1", [
        messageId,
      ])
    ).rows.map((row) => row.status);
  async function colleague() {
    const id = uuidv7();
    await db.admin.query("insert into users (id,name,phone_e164) values ($1,'Colega',$2)", [
      id,
      `+55119${id.replace(/\D/g, "").slice(-8)}`,
    ]);
    return id;
  }

  it("só atinge a empresa, a pessoa e a mensagem certas, e repetir não muda nada", async () => {
    await db.admin.query("delete from pending_questions");
    const target = await question(a, a.userId);
    const otherTenant = await question(b, b.userId);
    const otherUser = await question(a, await colleague());
    const receipt = await question(a, a.userId, { status: "answered", draft: { kind: "x" } });
    const discard = (messageId: string, userId = a.userId, tenantId = a.tenantId) =>
      conversation().discardUnsentQuestion({ tenantId, userId, messageId });

    // Identificadores cruzados não atingem nada.
    await discard(otherTenant.id, b.userId, a.tenantId);
    await discard(otherUser.id);
    await discard(receipt.id);
    for (const msg of [target, otherTenant, otherUser])
      expect(await statusOf(msg.id)).toEqual(["open"]);
    expect(await statusOf(receipt.id)).toEqual(["answered"]);

    await discard(target.id);
    await discard(target.id);
    expect(await statusOf(target.id)).toEqual(["cancelled"]);
    expect(await statusOf(otherTenant.id)).toEqual(["open"]);
    expect(await statusOf(otherUser.id)).toEqual(["open"]);
  });

  it("outra mensagem da mesma pessoa e pergunta já entregue ficam", async () => {
    await db.admin.query("delete from pending_questions");
    const sent = await question(a, a.userId);
    await createOutboundMessageRepo({ ingest: ingestDb(), app: appDb() }).save({
      waMessageId: `out.${uuidv7()}`,
      toWaId: "551187654321",
      text: "Qual o valor?",
      purpose: "question",
      tenantId: a.tenantId,
      inboundMessageId: sent.id,
      repliedToWaMessageId: null,
    });
    const other = await receive();
    await conversation().discardUnsentQuestion({
      tenantId: a.tenantId,
      userId: a.userId,
      messageId: other.id,
    });
    await conversation().discardUnsentQuestion({
      tenantId: a.tenantId,
      userId: a.userId,
      messageId: sent.id,
    });
    expect(await statusOf(sent.id)).toEqual(["open"]);
  });
});

describe("R18 conferência final da entrega (confirmDelivery)", () => {
  const conversation = () => createTenantConversationRepo(appDb());
  const clock = { now: () => new Date() };
  const sql = (text: string, params: unknown[] = []) => db.admin.query(text, params);

  /** Gerente de uma empresa nova, com duas unidades, e a mensagem que ele mandou. */
  async function manager() {
    const f = await createTenant(db.admin, "Restaurante Final");
    const praia = uuidv7();
    await sql("insert into units (id,tenant_id,name) values ($1,$2,'Praia')", [praia, f.tenantId]);
    const {
      rows: [link],
    } = await sql(
      `update memberships set permissions='["VER_FOLHA"]'::jsonb
       where tenant_id=$1 and role='manager' returning id,user_id`,
      [f.tenantId],
    );
    await sql(
      "insert into membership_units (id,tenant_id,membership_id,unit_id) values ($1,$2,$3,$4)",
      [uuidv7(), f.tenantId, link.id, praia],
    );
    const {
      rows: [{ phone_e164: phone }],
    } = await sql("select phone_e164 from users where id=$1", [link.user_id]);
    const { id: messageId } = await receive();
    await sql("update inbound_messages set tenant_id=$2,user_id=$3 where id=$1", [
      messageId,
      f.tenantId,
      link.user_id,
    ]);
    const request = async (extra: Partial<DeliveryRequest> = {}): Promise<DeliveryRequest> => {
      const found = await createSenderDirectory(ingestDb()).findMemberships([phone]);
      const sender = found.find((m) => m.tenantId === f.tenantId);
      if (!sender) throw new Error("vínculo do teste não encontrado");
      return { sender, messageId, phoneCandidates: [phone], clock, ...extra };
    };
    return { f, praia, messageId, membershipId: link.id, userId: link.user_id, phone, request };
  }
  type Manager = Awaited<ReturnType<typeof manager>>;

  const cases: [string, (m: Manager) => Promise<unknown>, [boolean, boolean, boolean]][] = [
    ["nada", async () => {}, [true, true, true]],
    [
      "VER_FOLHA retirada",
      (m) => sql("update memberships set permissions='[]'::jsonb where id=$1", [m.membershipId]),
      [true, false, false],
    ],
    [
      "papel mudado",
      (m) => sql("update memberships set role='staff' where id=$1", [m.membershipId]),
      [true, false, false],
    ],
    [
      "painel liberado",
      (m) =>
        sql("update memberships set panel_access=not panel_access where id=$1", [m.membershipId]),
      [true, false, false],
    ],
    [
      "todas as unidades",
      (m) => sql("update memberships set all_units=true where id=$1", [m.membershipId]),
      [true, false, false],
    ],
    [
      "unidade perdida",
      (m) => sql("delete from membership_units where unit_id=$1", [m.praia]),
      [true, false, false],
    ],
    [
      "unidade inativada",
      (m) => sql("update units set status='inactive' where id=$1", [m.praia]),
      [true, false, false],
    ],
    [
      "vínculo desativado",
      (m) => sql("update memberships set status='deactivated' where id=$1", [m.membershipId]),
      [false, false, false],
    ],
    [
      "data de desativação",
      (m) => sql("update memberships set deactivated_at=now() where id=$1", [m.membershipId]),
      [false, false, false],
    ],
    [
      "virou contador",
      (m) => sql("update memberships set role='accountant' where id=$1", [m.membershipId]),
      [false, false, false],
    ],
    [
      "telefone trocado",
      (m) => sql("update users set phone_e164=null where id=$1", [m.userId]),
      [false, false, false],
    ],
    [
      "conta cancelada",
      (m) => sql("update tenants set status='canceled' where id=$1", [m.f.tenantId]),
      [false, false, false],
    ],
    [
      "teste vencido",
      (m) =>
        sql(
          "update tenants set trial_started_at=now()-interval '32 days',trial_ends_at=now()-interval '1 day' where id=$1",
          [m.f.tenantId],
        ),
      [true, true, false],
    ],
  ];
  it.each(cases)("%s: relê acesso, recorte e escrita", async (_name, change, expected) => {
    const m = await manager();
    const request = await m.request();
    await change(m);
    const state = await conversation().confirmDelivery(request);
    expect([state?.active, state?.canRead, state?.canWrite]).toEqual(expected);
    expect(state?.question).toBeUndefined();
  });

  it("devolve o mesmo vínculo que o diretório, unidades inclusive", async () => {
    const m = await manager();
    const request = await m.request();
    const state = await conversation().confirmDelivery(request);
    const sorted = (ids: readonly string[] = []) => [...ids].sort();
    expect(state?.sender).toMatchObject({
      ...request.sender,
      unitIds: expect.any(Array),
      tenantUnitIds: expect.any(Array),
      tenantUnits: expect.arrayContaining([...request.sender.tenantUnits]),
    });
    expect(sorted(state?.sender.unitIds)).toEqual(sorted(request.sender.unitIds));
    expect(sorted(state?.sender.tenantUnitIds)).toEqual(sorted(request.sender.tenantUnitIds));
  });

  it("o prazo é conferido com o relógio de depois da leitura", async () => {
    const m = await manager();
    const later = { now: () => new Date(Date.now() + 40 * 24 * 60 * 60 * 1000) };
    const state = await conversation().confirmDelivery(await m.request({ clock: later }));
    expect([state?.canRead, state?.canWrite]).toEqual([true, false]);
  });

  const ask = async (
    m: Manager,
    set = "",
    kind = "clarify",
    draft: object = {},
    status = "open",
  ) => {
    const id = uuidv7();
    await sql(
      `insert into pending_questions(id,tenant_id,user_id,inbound_message_id,draft,question,kind,status,expires_at)
       values ($1,$2,$3,$4,$5,'Qual o valor?',$6,$7,now()+interval '1 hour')`,
      [id, m.f.tenantId, m.userId, m.messageId, JSON.stringify(draft), kind, status],
    );
    if (set) await sql(`update pending_questions set ${set} where id=$1`, [id]);
    return id;
  };

  it.each([
    ["aberta", "", true],
    ["vencida", "expires_at=now()-interval '1 second'", false],
    ["respondida", "status='answered'", false],
    ["cancelada", "status='cancelled'", false],
  ])("pergunta %s, pela mensagem e pelo id", async (_name, set, open) => {
    const m = await manager();
    const id = await ask(m, set);
    for (const question of ["own", { id }] as const) {
      const state = await conversation().confirmDelivery(await m.request({ question }));
      expect(state?.question).toEqual({ open, sent: false, needsWrite: true, applied: false });
      expect(state?.canRead).toBe(true);
    }
  });

  it("pergunta de consulta não exige escrita; lista com recibo aparece como aplicada", async () => {
    const m = await manager();
    await ask(m, "", "clarify", { kind: "query" });
    const own = await conversation().confirmDelivery(await m.request({ question: "own" }));
    expect(own?.question).toMatchObject({ open: true, needsWrite: false });
    await sql("update pending_questions set status='cancelled' where inbound_message_id=$1", [
      m.messageId,
    ]);
    const list = await ask(m, "", "choice");
    const receipt = { kind: "correction_delivery", choice: { questionId: list } };
    await ask(m, "", "clarify", receipt, "answered");
    const state = await conversation().confirmDelivery(await m.request({ question: { id: list } }));
    expect(state?.question).toMatchObject({ open: true, applied: true, needsWrite: false });
  });

  it("uma empresa não enxerga o vínculo nem a pergunta da outra", async () => {
    const m = await manager();
    const other = await manager();
    const id = await ask(other);
    const request = await m.request({ question: { id } });
    expect((await conversation().confirmDelivery(request))?.question?.open).toBe(false);
    // Pessoa de uma empresa apresentada como sendo da outra.
    const crossed = { ...request.sender, tenantId: other.f.tenantId };
    expect(await conversation().confirmDelivery({ ...request, sender: crossed })).toBeNull();
    // Empresa citada em que a pessoa não tem vínculo não aparece.
    const state = await conversation().confirmDelivery({
      ...request,
      companyIds: [other.f.tenantId, m.f.tenantId],
    });
    expect(state?.companies.map((c) => c.membership.tenantId)).toEqual([m.f.tenantId]);
  });

  const inOther = async (m: Manager) => {
    const other = await createTenant(db.admin, "Outra Empresa");
    await sql(
      "insert into memberships (id,tenant_id,user_id,role,all_units) values ($1,$2,$3,'owner',true)",
      [uuidv7(), other.tenantId, m.userId],
    );
    return other;
  };

  it("confere cada empresa citada e volta para a da mensagem", async () => {
    const m = await manager();
    const other = await inOther(m);
    const id = await ask(m, "", "choice");
    const request = await m.request({ companyIds: [other.tenantId], question: { id } });
    const read = async () => {
      const state = await conversation().confirmDelivery(request);
      expect(state?.question?.open).toBe(true);
      expect(state?.sender.tenantId).toBe(m.f.tenantId);
      return state?.companies.map((c) => [c.membership.tenantName, c.readable]);
    };
    expect(await read()).toEqual([
      ["Restaurante Final", true],
      ["Outra Empresa", true],
    ]);
    await sql("update tenants set status='canceled' where id=$1", [other.tenantId]);
    expect(await read()).toEqual([
      ["Restaurante Final", true],
      ["Outra Empresa", false],
    ]);
    await sql("update memberships set status='deactivated' where tenant_id=$1 and user_id=$2", [
      other.tenantId,
      m.userId,
    ]);
    expect(await read()).toEqual([["Restaurante Final", true]]);
  });

  it("não espera a trava da assinatura nem a do vínculo", async () => {
    const m = await manager();
    const request = await m.request();
    const blocker = await db.admin.connect();
    try {
      await blocker.query("begin");
      const held = await blocker.query(
        "select 1 from subscriptions where tenant_id=$1 for update",
        [m.f.tenantId],
      );
      expect(held.rowCount).toBe(1);
      await blocker.query("select 1 from memberships where id=$1 for update", [m.membershipId]);
      expect((await conversation().confirmDelivery(request))?.canRead).toBe(true);
    } finally {
      await blocker.query("rollback");
      blocker.release();
    }
  });

  it("lista encerrada enquanto as outras empresas são lidas já aparece encerrada", async () => {
    const m = await manager();
    const other = await inOther(m);
    const id = await ask(m, "", "choice");
    const request = await m.request({ companyIds: [other.tenantId], question: { id } });
    const blocker = await db.admin.connect();
    try {
      const {
        rows: [{ pid }],
      } = await blocker.query("select pg_backend_pid() pid");
      await blocker.query("begin");
      await blocker.query("lock table subscriptions in access exclusive mode");
      const checking = conversation().confirmDelivery(request);
      checking.catch(() => undefined);
      await expect
        .poll(
          async () =>
            (await sql("select 1 from pg_stat_activity where $1=any(pg_blocking_pids(pid))", [pid]))
              .rowCount,
        )
        .toBe(1);
      await blocker.query("update pending_questions set status='cancelled' where id=$1", [id]);
      await blocker.query("commit");
      expect((await checking)?.question?.open).toBe(false);
    } finally {
      await blocker.query("rollback");
      blocker.release();
    }
  });

  /**
   * Papel `app` que confirma `change` logo antes da `nth` leitura de vínculo que vem depois de o
   * histórico do lote ter sido lido: o ponto em que a conferência do lote já terminou.
   */
  function changingAfterBatch(change: () => Promise<unknown>, nth = 1) {
    const seen = { versions: false, links: 0, changed: false };
    const pool: typeof db.app = Object.create(db.app, {
      connect: {
        value: async () => {
          const client = await db.app.connect();
          const { query, release } = client;
          const run = query.bind(client) as (...args: unknown[]) => Promise<unknown>;
          Object.assign(client, {
            query: async (...args: unknown[]) => {
              const [config] = args as [string | { text: string }];
              const text = typeof config === "string" ? config : config.text;
              if (text.includes("v.entry_id = any(")) seen.versions = true;
              else if (seen.versions && text.includes("subscription_snapshot")) {
                seen.links++;
                if (seen.links === nth) {
                  seen.changed = true;
                  await change();
                }
              }
              return run(...args);
            },
            release: (error?: Error) => {
              Object.assign(client, { query, release });
              release.call(client, error);
            },
          });
          return client;
        },
      },
    });
    return { seen, conversation: createTenantConversationRepo(createDatabase(pool)) };
  }

  /** Gerente sem VER_FOLHA e o lote de outra mensagem dele, que a resposta cita. */
  async function citing(unit: "Matriz" | "Praia" = "Matriz") {
    const m = await manager();
    await sql("update memberships set permissions='[]'::jsonb where id=$1", [m.membershipId]);
    const lot = async (messageId: string) => {
      const entryId = uuidv7();
      await sql(
        `insert into entries (id,tenant_id,unit_id,type,occurred_on,paid_on,description,amount_cents,
           net_cents,category_id,inbound_message_id,created_by)
         values ($1,$2,$3,'expense','2026-10-27','2026-10-27','Gelo',5000,5000,$4,$5,$6)`,
        [
          entryId,
          m.f.tenantId,
          unit === "Praia" ? m.praia : m.f.unitId,
          m.f.categoryId,
          messageId,
          m.userId,
        ],
      );
      await addVersion(entryId, 1, m.f.categoryId);
      return entryId;
    };
    const addVersion = (entryId: string, version: number, categoryId: string) =>
      sql(
        `insert into entry_versions (id,tenant_id,entry_id,version,action,after,changed_by,channel)
         values ($1,$2,$3,$4,'create',$5,$6,'whatsapp')`,
        [uuidv7(), m.f.tenantId, entryId, version, JSON.stringify({ categoryId }), m.userId],
      );
    const secret = uuidv7();
    await sql(
      `insert into categories (id,tenant_id,name,kind,dre_group,is_sensitive)
       values ($1,$2,'Folha própria','expense','pessoal',true)`,
      [secret, m.f.tenantId],
    );
    const { id: sourceId } = await receive();
    await sql("update inbound_messages set tenant_id=$2,user_id=$3 where id=$1", [
      sourceId,
      m.f.tenantId,
      m.userId,
    ]);
    return { ...m, lot, secret, sourceId, addVersion, entryId: await lot(sourceId) };
  }
  type Citing = Awaited<ReturnType<typeof citing>>;
  const closedUnit = (m: Citing) =>
    sql("insert into units (id,tenant_id,name) values ($1,$2,'Fechada')", [
      m.sourceId,
      m.f.tenantId,
    ]);

  const batchChanges: Record<string, (m: Citing) => Promise<unknown>> = {
    "sem mudança": async () => {},
    "categoria sensível": (m) =>
      sql("update entries set category_id=$2 where id=$1", [m.entryId, m.secret]),
    "categoria que vira sensível": (m) =>
      sql("update categories set is_sensitive=true where id=$1", [m.f.categoryId]),
    "unidade fora do acesso": async (m) => {
      await closedUnit(m);
      await sql("update entries set unit_id=$2 where id=$1", [m.entryId, m.sourceId]);
    },
    "histórico com categoria sensível": (m) => m.addVersion(m.entryId, 2, m.secret),
  };
  it.each(Object.keys(batchChanges))(
    "R18 I1 lote citado, antes da conferência: %s",
    async (how) => {
      const m = await citing();
      const request = await m.request({ sourceId: m.sourceId });
      await batchChanges[how]?.(m);
      const state = await conversation().confirmDelivery(request);
      expect([state?.active, state?.canRead]).toEqual([true, how === "sem mudança"]);
    },
  );
  it.each(Object.keys(batchChanges))("R18 I1 lote citado, já conferido: %s", async (how) => {
    const m = await citing();
    const during = changingAfterBatch(async () => batchChanges[how]?.(m));
    const state = await during.conversation.confirmDelivery(
      await m.request({ sourceId: m.sourceId }),
    );
    expect(during.seen.changed).toBe(true);
    expect([state?.active, state?.canRead]).toEqual([true, how === "sem mudança"]);
  });

  it("R18 I1 mensagem citada sem lançamento nenhum não libera o texto", async () => {
    const m = await citing();
    await sql("update entries set inbound_message_id=$2,position=9 where id=$1", [
      m.entryId,
      m.f.inboundMessageId,
    ]);
    const request = await m.request({ sourceId: m.sourceId });
    expect((await conversation().confirmDelivery(request))?.canRead).toBe(false);
  });

  it("R18 I2 lote de unidade inativa: o citado vale, o da própria mensagem não", async () => {
    const m = await citing("Praia");
    await sql("update units set status='inactive' where id=$1", [m.praia]);
    const cited = await m.request({ sourceId: m.sourceId });
    expect((await conversation().confirmDelivery(cited))?.canRead).toBe(true);
    await m.lot(m.messageId);
    expect((await conversation().confirmDelivery(await m.request()))?.canRead).toBe(false);
  });

  it.each(["antes da conferência", "com o lote já conferido"])(
    "R18 I2 unidade inativa do lote citado sai do vínculo %s",
    async (when) => {
      const m = await citing("Praia");
      await sql("update units set status='inactive' where id=$1", [m.praia]);
      const request = await m.request({ sourceId: m.sourceId });
      const unlink = () => sql("delete from membership_units where unit_id=$1", [m.praia]);
      const during = changingAfterBatch(unlink);
      if (when === "antes da conferência") await unlink();
      const state = await during.conversation.confirmDelivery(request);
      expect([state?.active, state?.canRead]).toEqual([true, false]);
      if (when !== "antes da conferência") expect(during.seen.changed).toBe(true);
    },
  );

  it.each([
    ["enquanto o lote é conferido", 1],
    ["já lida, e o lote muda", 2],
  ])("R18 M1 outra empresa perdida %s não aparece", async (_when, nth) => {
    const m = await citing();
    const other = await inOther(m);
    const during = changingAfterBatch(async () => {
      await sql("update memberships set status='deactivated' where tenant_id=$1 and user_id=$2", [
        other.tenantId,
        m.userId,
      ]);
      if (nth === 2) await m.addVersion(m.entryId, 2, m.f.categoryId);
    }, nth);
    const state = await during.conversation.confirmDelivery(
      await m.request({ sourceId: m.sourceId, companyIds: [other.tenantId] }),
    );
    expect(during.seen.changed).toBe(true);
    expect(state?.canRead).toBe(true);
    expect(state?.companies.map((c) => c.membership.tenantName)).toEqual(["Restaurante Final"]);
  });
});
