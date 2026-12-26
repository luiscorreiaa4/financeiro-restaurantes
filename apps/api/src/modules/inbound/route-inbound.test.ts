import {
  type ClaimedInboundMessage,
  type DeliveryRequest,
  type DeliveryState,
  err,
  type InboundSenderRepo,
  type MessageSender,
  ok,
  type ReplyTarget,
  type SenderDirectory,
  type SenderMembership,
  type TenantConversationRepo,
} from "@app/core";
import { describe, expect, it } from "vitest";
import { createLogger } from "../../infra/logger";
import { NOTHING_TO_UNDO_TEXT, UNSUPPORTED_TYPE_TEXT, unknownSenderText } from "./messages";
import {
  createRouteInbound,
  DeliveryChangedError,
  defaultHandlers,
  type RouteContext,
  type RouteHandlers,
  SenderConflictError,
  SendFailedError,
} from "./route-inbound";

const TENANT_A = "0190a1b2-0000-7000-8000-00000000000a";
const TENANT_B = "0190a1b2-0000-7000-8000-00000000000b";
const NOW = new Date("2026-10-28T15:00:00Z");
const SECRET_TEXT = "paguei 350 pro seu Zé do peixe";

function membership(overrides: Partial<SenderMembership> = {}): SenderMembership {
  return {
    membershipId: "m1",
    tenantId: TENANT_A,
    tenantName: "Restaurante A",
    userId: "user-1",
    userName: "Dono",
    role: "owner",
    status: "active",
    allUnits: true,
    unitIds: [],
    defaultUnitId: null,
    permissions: [],
    panelAccess: true,
    tenantUnitIds: ["unit-1"],
    tenantUnits: [],
    preferredAt: null,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    deactivatedAt: null,
    ...overrides,
  };
}

function inbound(overrides: Partial<ClaimedInboundMessage> = {}): ClaimedInboundMessage {
  return {
    id: "in-1",
    receivedAt: new Date(),
    arrivalUserId: "user-1",
    tenantId: null,
    userId: null,
    routedMembershipId: null,
    writeBlocked: false,
    processingCode: null,
    waMessageId: "dev.wamid.1",
    waId: "551187654321",
    waUserId: null,
    type: "text",
    text: SECRET_TEXT,
    replyToWaMessageId: null,
    media: null,
    ...overrides,
  };
}

interface Options {
  memberships?: SenderMembership[];
  replyTargets?: Record<string, ReplyTarget>;
  pending?: boolean;
  assignOk?: boolean;
  sendFails?: boolean;
  supportContact?: string;
  confirm?: (request: DeliveryRequest) => DeliveryState | null;
  /** Antes de cada busca do vínculo atual. */
  onLookup?: () => void;
}

/** Leitura final sem mudança desde o preparo. */
const confirmed = (request: DeliveryRequest): DeliveryState => ({
  sender: request.sender,
  active: true,
  canRead: true,
  canWrite: true,
  ...(request.question
    ? { question: { open: true, sent: false, needsWrite: false, applied: false } }
    : {}),
  companies: [{ membership: request.sender, readable: true }],
});

/** Anota cada chamada, na ordem em que começa. */
const tracked = <T extends object>(steps: string[], name: string, target: T): T =>
  new Proxy(target, {
    get(object, key) {
      const member = Reflect.get(object, key);
      if (typeof member !== "function") return member;
      return (...input: unknown[]) => {
        steps.push(`${name}.${String(key)}`);
        return member.apply(object, input);
      };
    },
  });

function setup(options: Options = {}) {
  const calls = {
    lookups: [] as (readonly string[])[],
    assigned: [] as { id: string; tenantId: string; userId: string }[],
    optIns: [] as { tenantId: string; userId: string; inboundMessageId: string }[],
    sent: [] as { to: string; text: string; tenantId: string | null; purpose: string }[],
    handlers: [] as string[],
    replyLookups: [] as string[],
    contexts: [] as RouteContext[],
    extracted: [] as RouteContext[],
    confirmed: [] as DeliveryRequest[],
    /** Toda leitura e gravação do roteador, em ordem. */
    steps: [] as string[],
  };
  const lines: string[] = [];
  const logger = createLogger("info", { write: (line) => lines.push(line) });

  const sender: MessageSender = {
    async sendText({ to, text, trace }) {
      if (options.sendFails) return err({ code: "SendFailed" as const, detail: "x" });
      calls.sent.push({
        to,
        text,
        tenantId: trace?.tenantId ?? null,
        purpose: trace?.purpose ?? "?",
      });
      return ok({ waMessageId: "dev.out.1" });
    },
    async markAsRead() {
      return ok(true as const);
    },
    async showTyping() {
      return ok(true as const);
    },
  };
  const senderRepo: InboundSenderRepo = {
    blockUnresolved: async () => true,
    lastUserMessageAt: async (_candidates, now) => now,
    async assignSender(id, who) {
      calls.assigned.push({ id, ...who });
      return options.assignOk ?? true;
    },
  };
  const optedIn = new Set<string>();
  /** Desfecho guardado e ainda não entregue, por mensagem. */
  const concluded = new Map<string, string>();
  const conversation: TenantConversationRepo = {
    confirmDelivery: async (request) => {
      calls.confirmed.push(request);
      return options.confirm ? options.confirm(request) : confirmed(request);
    },
    decideInboundAccount: async (message, sender) => {
      const notice = concluded.get(message.id);
      concluded.delete(message.id);
      return {
        tenantId: sender.tenantId,
        refusal: null,
        canRead: true,
        committed: false,
        noticePending: false,
        ...(notice === undefined ? {} : { correctionNotice: notice }),
      };
    },
    prepareRefusal: async () => true,
    prepareRateLimit: async () => {},
    closeUnattributable: async () => {},
    discardUnsentQuestion: async () => {},
    markQueryUnanswered: async () => undefined,
    hasNotice: async () => false,
    canReadCompany: async () => true,
    closeAnsweredChoice: async () => {},
    choiceApplied: async () => false,
    discardedQuestion: async () => null,
    questionOpen: async () => true,
    unitsAtArrival: async () => [],
    prepareCorrectionNotice: async ({ messageId, text }) => {
      concluded.set(messageId, text);
    },
    async recordOptIn(input) {
      calls.optIns.push(input);
      const key = `${input.tenantId}:${input.userId}`;
      if (optedIn.has(key)) return false;
      optedIn.add(key);
      return true;
    },
    membershipFactsWhenSent: async () => [],
    async findReplyTarget(_tenantId, waMessageId) {
      calls.replyLookups.push(waMessageId);
      return options.replyTargets?.[waMessageId] ?? null;
    },
    async hasPendingQuestion() {
      return options.pending ?? false;
    },
  };
  const handlers: RouteHandlers = {
    ...defaultHandlers(logger),
    correction: async (_context, target) => {
      calls.handlers.push(`correction:${target.outboundMessageId}`);
    },
    pendingAnswer: async () => {
      calls.handlers.push("pending_answer");
    },
    extract: async (context) => {
      calls.handlers.push("extract");
      calls.extracted.push(context);
    },
    switchUnit: async (context) => {
      calls.handlers.push("switch_unit");
      calls.contexts.push(context);
    },
    switchTenant: async (context) => {
      calls.handlers.push("switch_tenant");
      calls.contexts.push(context);
    },
    summaryShortcut: async (context, input) => {
      calls.handlers.push(`summary:${input.period}:${input.all}`);
      calls.contexts.push(context);
    },
  };

  const route = createRouteInbound({
    directory: tracked(calls.steps, "directory", {
      atArrival: async (message) => {
        const cited = message.replyToWaMessageId;
        const purpose = options.replyTargets?.[cited ?? ""]?.purpose;
        // Como o adaptador real: referência sem prova de autoria não resolve empresa nenhuma.
        if (cited && !purpose) return { memberships: [], reference: null };
        const choosesCompany = purpose === "confirmation" || purpose === "question";
        return {
          memberships: options.memberships ?? [],
          reference: choosesCompany
            ? { tenantId: TENANT_A, choosesCompany, proactiveMessageId: null }
            : null,
        };
      },
      async findMemberships(candidates) {
        options.onLookup?.();
        calls.lookups.push(candidates);
        return options.memberships ?? [];
      },
    } satisfies SenderDirectory),
    senderRepo: tracked(calls.steps, "senderRepo", senderRepo),
    conversation: tracked(calls.steps, "conversation", conversation),
    sender,
    clock: { now: () => NOW },
    handlers,
    supportContact: options.supportContact,
    logger,
  });
  return { route, calls, lines };
}

describe("roteamento da mensagem recebida", () => {
  describe("número desconhecido", () => {
    it("responde o texto padrão, sem tenant, sem atribuir a mensagem e sem chamar a IA", async () => {
      const { route, calls } = setup({ supportContact: "suporte@exemplo.com.br" });
      await route(inbound());
      expect(calls.sent).toHaveLength(1);
      expect(calls.sent[0]).toMatchObject({
        to: "+5511987654321",
        tenantId: null,
        purpose: "notice",
      });
      expect(calls.sent[0]?.text).toContain("Não encontrei este número cadastrado");
      expect(calls.sent[0]?.text).toContain("suporte@exemplo.com.br");
      expect(calls.assigned).toEqual([]);
      expect(calls.optIns).toEqual([]);
      expect(calls.handlers).toEqual([]);
    });

    it("não expõe nenhum dado: a resposta não traz nome de restaurante nem de pessoa", async () => {
      const { route, calls } = setup();
      await route(inbound());
      expect(calls.sent[0]?.text).not.toMatch(/Restaurante|Dono/);
    });

    it("sem contato de suporte configurado, manda falar com o suporte", async () => {
      const { route, calls } = setup();
      await route(inbound());
      expect(calls.sent[0]?.text).toContain("fale com o suporte");
    });

    it("usuário desativado recebe a mesma resposta de quem nunca foi cadastrado", async () => {
      const desconhecido = setup();
      await desconhecido.route(inbound());
      const desativado = setup({
        memberships: [membership({ deactivatedAt: new Date("2026-09-01T00:00:00Z") })],
      });
      await desativado.route(inbound());
      expect(desativado.calls.sent[0]).toEqual(desconhecido.calls.sent[0]);
      expect(desativado.calls.assigned).toEqual([]);
      expect(desativado.calls.optIns).toEqual([]);
    });

    it("comando de número desconhecido não é executado", async () => {
      const { route, calls } = setup();
      await route(inbound({ text: "desfazer" }));
      expect(calls.sent[0]?.text).toContain("Não encontrei este número");
    });

    it("telefone que não é brasileiro também recebe a resposta padrão", async () => {
      const { route, calls } = setup();
      await route(inbound({ waId: "14155550123" }));
      expect(calls.lookups[0]).toEqual([]);
      expect(calls.sent[0]).toMatchObject({ to: "+14155550123", tenantId: null });
    });

    it("mensagem sem remetente não gera resposta nem erro", async () => {
      const { route, calls, lines } = setup();
      await route(inbound({ waId: null }));
      expect(calls.sent).toEqual([]);
      expect(lines.join("")).toContain("mensagem sem remetente");
    });
  });

  describe("busca do telefone", () => {
    it.each([
      ["551187654321", ["+5511987654321", "+551187654321"]],
      ["5511987654321", ["+5511987654321", "+551187654321"]],
      ["551133334444", ["+551133334444"]],
    ])("wa_id %s procura o usuário nos formatos com e sem o 9º dígito", async (waId, expected) => {
      const { route, calls } = setup();
      await route(inbound({ waId }));
      expect(calls.lookups[0]).toEqual(expected);
    });

    it("responde sempre no formato com o 9º dígito, aceito no envio", async () => {
      const { route, calls } = setup({ memberships: [membership()] });
      await route(inbound({ waId: "551187654321", text: "ajuda" }));
      expect(calls.sent[0]?.to).toBe("+5511987654321");
    });
  });

  describe("usuário conhecido", () => {
    it("atribui a mensagem ao tenant e registra o opt-in", async () => {
      const { route, calls } = setup({ memberships: [membership()] });
      await route(inbound());
      expect(calls.assigned).toEqual([
        { id: "in-1", tenantId: TENANT_A, userId: "user-1", membershipId: "m1" },
      ]);
      expect(calls.optIns).toEqual([
        { tenantId: TENANT_A, userId: "user-1", inboundMessageId: "in-1" },
      ]);
    });

    it("em dois restaurantes usa o vínculo mais antigo", async () => {
      const { route, calls } = setup({
        memberships: [
          membership({
            membershipId: "novo",
            tenantId: TENANT_B,
            createdAt: new Date("2026-05-01"),
          }),
          membership({ membershipId: "antigo", tenantId: TENANT_A }),
        ],
      });
      await route(inbound({ text: "ajuda" }));
      expect(calls.assigned[0]?.tenantId).toBe(TENANT_A);
      expect(calls.sent[0]?.tenantId).toBe(TENANT_A);
    });

    it("falha de atribuição (mensagem de outro restaurante) é erro, sem resposta", async () => {
      const { route, calls } = setup({ memberships: [membership()], assignOk: false });
      await expect(route(inbound())).rejects.toBeInstanceOf(SenderConflictError);
      expect(calls.sent).toEqual([]);
    });
  });

  describe("empresa e unidade citadas no texto (RF11.R5, DE-25)", () => {
    const unit = (id: string, name: string, aliases: string[]) => ({
      id,
      name,
      aliases,
      status: "active" as const,
    });
    const centro = membership({
      membershipId: "m-centro",
      tenantId: TENANT_A,
      tenantName: "Bistrô Centro",
      tenantUnitIds: ["uA"],
      tenantUnits: [unit("uA", "Matriz", ["centro"])],
    });
    const praia = membership({
      membershipId: "m-praia",
      tenantId: TENANT_B,
      tenantName: "Bistrô Praia",
      createdAt: new Date("2026-05-01"),
      tenantUnitIds: ["uB"],
      tenantUnits: [unit("uB", "Praia", ["litoral"])],
    });

    it("a mensagem que cita a unidade da outra empresa é atribuída a ela", async () => {
      const { route, calls } = setup({ memberships: [centro, praia] });
      await route(inbound({ text: "gastei 50 de gelo no litoral" }));
      expect(calls.assigned[0]?.tenantId).toBe(TENANT_B);
      expect(calls.handlers).toEqual(["extract"]);
      expect(calls.contexts).toEqual([]);
    });

    it("trocar empresa recebe os vínculos ativos do telefone, na ordem de escolha", async () => {
      const seen: RouteContext[] = [];
      const { route, calls } = setup({ memberships: [centro, praia] });
      await route(inbound({ text: "trocar empresa" }));
      seen.push(...calls.contexts);
      expect(calls.handlers).toEqual(["switch_tenant"]);
      expect(seen[0]?.activeMemberships.map((m) => m.tenantId)).toEqual([TENANT_A, TENANT_B]);
    });

    it("resposta a uma confirmação nossa nunca troca de empresa pelo texto (corrige o lançamento de origem)", async () => {
      const { route, calls } = setup({
        memberships: [centro, praia],
        replyTargets: {
          "dev.wamid.conf": {
            outboundMessageId: "out-1",
            inboundMessageId: "in-0",
            purpose: "confirmation",
          },
        },
      });
      await route(
        inbound({ text: "não, foi 50 no litoral", replyToWaMessageId: "dev.wamid.conf" }),
      );
      expect(calls.assigned[0]?.tenantId).toBe(TENANT_A);
      expect(calls.handlers).toEqual(["correction:out-1"]);
    });

    it("áudio e foto ficam na empresa padrão, mesmo citando a outra", async () => {
      const { route, calls } = setup({ memberships: [centro, praia] });
      await route(inbound({ type: "audio", text: "gastei 50 no litoral", media: null }));
      expect(calls.assigned[0]?.tenantId).toBe(TENANT_A);
    });

    it("a empresa escolhida por trocar empresa vale mais que a mais antiga", async () => {
      const escolhida = { ...praia, preferredAt: new Date("2026-10-01T00:00:00Z") };
      const { route, calls } = setup({ memberships: [centro, escolhida] });
      await route(inbound({ text: "paguei 100 de gás" }));
      expect(calls.assigned[0]?.tenantId).toBe(TENANT_B);
    });

    it("trocar unidade e trocar empresa são comandos, sem IA", async () => {
      const { route, calls } = setup({ memberships: [centro, praia] });
      await route(inbound({ text: "Trocar Unidade" }));
      expect(calls.handlers).toEqual(["switch_unit"]);
      expect(calls.sent).toEqual([]);
    });
  });

  describe("atalho de resumo (E12a)", () => {
    it("'resumo mês geral' vai ao tratador do atalho, sem extração", async () => {
      const { route, calls } = setup({ memberships: [membership()] });
      await route(inbound({ text: "resumo mês geral" }));
      expect(calls.handlers).toEqual(["summary:this_month:true"]);
      expect(calls.sent).toEqual([]);
    });

    it("o padrão da E5 não responde nada", async () => {
      const handlers = defaultHandlers(createLogger("silent"));
      await expect(
        handlers.summaryShortcut({ message: { id: "m1" } } as never, {
          period: "today",
          all: false,
        }),
      ).resolves.toBeUndefined();
    });
  });

  describe("ajuda por permissão (E12a)", () => {
    it("dono e gerente veem os atalhos e o exemplo de consulta", async () => {
      for (const role of ["owner", "manager"] as const) {
        const { route, calls } = setup({ memberships: [membership({ role })] });
        await route(inbound({ text: "ajuda" }));
        expect(calls.sent[0]?.text).toContain("resumo hoje");
        expect(calls.sent[0]?.text).toContain("quanto vendi ontem?");
        expect(calls.sent[0]?.text).toContain("quanto gastei com bebidas este mês?");
      }
    });

    it("lançador sem a permissão vê só 'o que eu lancei hoje?'", async () => {
      const { route, calls } = setup({ memberships: [membership({ role: "staff" })] });
      await route(inbound({ text: "ajuda" }));
      expect(calls.sent[0]?.text).toContain("o que eu lancei hoje?");
      expect(calls.sent[0]?.text).not.toContain("resumo hoje");
      expect(calls.sent[0]?.text).not.toContain("quanto vendi ontem?");
      expect(calls.sent[0]?.text).not.toContain("quanto gastei com bebidas");
    });

    it("lançador com CONSULTAR_RELATORIOS_WHATSAPP vê os atalhos", async () => {
      const { route, calls } = setup({
        memberships: [
          membership({ role: "staff", permissions: ["CONSULTAR_RELATORIOS_WHATSAPP"] }),
        ],
      });
      await route(inbound({ text: "ajuda" }));
      expect(calls.sent[0]?.text).toContain("resumo hoje");
    });
  });

  describe("comandos", () => {
    it.each(["ajuda", "AJUDA!", " Ajúda? "])(
      "%j responde a ajuda sem chamar a IA",
      async (text) => {
        const { route, calls } = setup({
          memberships: [membership()],
          supportContact: "suporte@exemplo.com.br",
        });
        await route(inbound({ text }));
        expect(calls.sent).toHaveLength(1);
        expect(calls.sent[0]).toMatchObject({ tenantId: TENANT_A, purpose: "help" });
        expect(calls.sent[0]?.text).toContain("desfazer");
        expect(calls.sent[0]?.text).toContain("responda à minha confirmação");
        expect(calls.sent[0]?.text).toContain("suporte@exemplo.com.br");
        expect(calls.handlers).toEqual([]);
      },
    );

    it.each(["desfazer", "Desfazer!", "  DESFAZER "])(
      "%j responde o provisório até existirem lançamentos",
      async (text) => {
        const { route, calls } = setup({ memberships: [membership()] });
        await route(inbound({ text }));
        expect(calls.sent).toEqual([
          {
            to: "+5511987654321",
            text: NOTHING_TO_UNDO_TEXT,
            tenantId: TENANT_A,
            purpose: "notice",
          },
        ]);
        expect(calls.handlers).toEqual([]);
      },
    );

    it("frase que só começa com 'desfazer' vai para a extração", async () => {
      const { route, calls } = setup({ memberships: [membership()] });
      await route(inbound({ text: "desfazer o almoço de ontem" }));
      expect(calls.handlers).toEqual(["extract"]);
      expect(calls.sent).toEqual([]);
    });
  });

  describe("tipo de mensagem não suportado", () => {
    it.each([
      { type: "unsupported" as const, text: null },
      { type: "text" as const, text: "   " },
    ])("pede texto, áudio ou foto ($type)", async (overrides) => {
      const { route, calls } = setup({ memberships: [membership()] });
      await route(inbound(overrides));
      expect(calls.sent[0]?.text).toBe(UNSUPPORTED_TYPE_TEXT);
      expect(calls.handlers).toEqual([]);
    });
  });

  describe("resposta a uma mensagem nossa", () => {
    const confirmacao: ReplyTarget = {
      outboundMessageId: "out-atual",
      inboundMessageId: "in-0",
      purpose: "confirmation",
    };
    const antiga: ReplyTarget = { ...confirmacao, outboundMessageId: "out-antiga" };

    it("reply à confirmação certa chama a correção daquele lançamento", async () => {
      const { route, calls } = setup({
        memberships: [membership()],
        replyTargets: { "dev.out.atual": confirmacao },
      });
      await route(inbound({ text: "era 50", replyToWaMessageId: "dev.out.atual" }));
      expect(calls.handlers).toEqual(["correction:out-atual"]);
    });

    it("reply a uma confirmação antiga chama a correção dela, não da última", async () => {
      const { route, calls } = setup({
        memberships: [membership()],
        replyTargets: { "dev.out.atual": confirmacao, "dev.out.antiga": antiga },
      });
      await route(inbound({ text: "era 50", replyToWaMessageId: "dev.out.antiga" }));
      expect(calls.handlers).toEqual(["correction:out-antiga"]);
    });

    it("reply a uma referência sem prova não vira mensagem nova", async () => {
      const { route, calls } = setup({ memberships: [membership()] });
      await route(inbound({ text: "era 50", replyToWaMessageId: "wamid.OUTRA" }));
      expect(calls.replyLookups).toEqual([]);
      expect(calls.handlers).toEqual([]);
      expect(calls.sent[0]?.text).toBe(unknownSenderText(undefined));
    });

    it("reply a uma mensagem de ajuda não vira correção", async () => {
      const { route, calls } = setup({
        memberships: [membership()],
        replyTargets: { "dev.out.ajuda": { ...confirmacao, purpose: "help" } },
      });
      await route(inbound({ text: "era 50", replyToWaMessageId: "dev.out.ajuda" }));
      expect(calls.handlers).toEqual(["extract"]);
    });

    it("comando em reply continua sendo comando", async () => {
      const { route, calls } = setup({
        memberships: [membership()],
        replyTargets: { "dev.out.atual": confirmacao },
      });
      await route(inbound({ text: "ajuda", replyToWaMessageId: "dev.out.atual" }));
      expect(calls.sent[0]).toMatchObject({ purpose: "help" });
      expect(calls.handlers).toEqual([]);
    });

    it("sem reply, nem consulta a mensagem citada", async () => {
      const { route, calls } = setup({ memberships: [membership()] });
      await route(inbound());
      expect(calls.replyLookups).toEqual([]);
    });
  });

  describe("pergunta pendente e extração", () => {
    it("com pergunta em aberto, a mensagem é a resposta dela", async () => {
      const { route, calls } = setup({ memberships: [membership()], pending: true });
      await route(inbound({ text: "foi no pix" }));
      expect(calls.handlers).toEqual(["pending_answer"]);
    });

    it("mensagem comum vai para a extração", async () => {
      const { route, calls } = setup({ memberships: [membership()] });
      await route(inbound());
      expect(calls.handlers).toEqual(["extract"]);
    });

    it("áudio e foto vão para a extração", async () => {
      for (const type of ["audio", "image"] as const) {
        const { route, calls } = setup({ memberships: [membership()] });
        await route(inbound({ type, text: null }));
        expect(calls.handlers).toEqual(["extract"]);
      }
    });

    it("com os handlers padrão da E5, extração, correção e pergunta pendente não respondem nada", async () => {
      const sent: string[] = [];
      const logger = createLogger("silent");
      const route = createRouteInbound({
        directory: {
          findMemberships: async () => [membership()],
          atArrival: async () => ({ memberships: [membership()], reference: null }),
        },
        senderRepo: {
          assignSender: async () => true,
          blockUnresolved: async () => true,
          lastUserMessageAt: async (_candidates, now) => now,
        },
        conversation: {
          confirmDelivery: async (request) => confirmed(request),
          decideInboundAccount: async (_message, sender) => ({
            tenantId: sender.tenantId,
            refusal: null,
            canRead: true,
            committed: false,
            noticePending: false,
          }),
          prepareRefusal: async () => true,
          prepareRateLimit: async () => {},
          closeUnattributable: async () => {},
          discardUnsentQuestion: async () => {},
          markQueryUnanswered: async () => undefined,
          hasNotice: async () => false,
          canReadCompany: async () => true,
          closeAnsweredChoice: async () => {},
          choiceApplied: async () => false,
          discardedQuestion: async () => null,
          questionOpen: async () => true,
          prepareCorrectionNotice: async () => {},
          unitsAtArrival: async () => [],
          recordOptIn: async () => true,
          membershipFactsWhenSent: async () => [],
          findReplyTarget: async () => ({
            outboundMessageId: "out-1",
            inboundMessageId: "in-0",
            purpose: "confirmation",
          }),
          hasPendingQuestion: async () => false,
        },
        sender: {
          sendText: async ({ text }) => {
            sent.push(text);
            return ok({ waMessageId: "x" });
          },
          markAsRead: async () => ok(true as const),
          showTyping: async () => ok(true as const),
        },
        clock: { now: () => NOW },
        handlers: defaultHandlers(logger),
        supportContact: undefined,
        logger,
      });
      await route(inbound());
      await route(inbound({ replyToWaMessageId: "dev.out.1" }));
      expect(sent).toEqual([]);
    });
  });

  describe("R18 conferência final antes do envio", () => {
    it("texto sem dado da empresa sai sem conferência", async () => {
      const { route, calls } = setup({ memberships: [membership()] });
      await route(inbound({ text: "ajuda" }));
      await route(inbound({ text: "suporte" }));
      expect(calls.sent.map((s) => s.purpose)).toEqual(["help", "help"]);
      expect(calls.confirmed).toEqual([]);
    });

    it("aviso, recibo e pergunta conferem com o vínculo usado no preparo", async () => {
      const { route, calls } = setup({ memberships: [membership()] });
      await route(inbound({ text: "desfazer" }));
      await route(inbound({ text: "trocar unidade" }));
      const [context] = calls.contexts;
      await context?.reply("Aviso", "notice");
      await context?.reply("Confirmado", "confirmation");
      await context?.reply("Qual o valor?", "question");
      expect(calls.sent).toHaveLength(4);
      expect(calls.confirmed).toHaveLength(4);
      for (const request of calls.confirmed)
        expect(request).toMatchObject({
          sender: { membershipId: "m1", tenantId: TENANT_A },
          messageId: "in-1",
          phoneCandidates: ["+5511987654321", "+551187654321"],
        });
      expect(calls.confirmed.map((request) => request.question)).toEqual([
        undefined,
        undefined,
        undefined,
        "own",
      ]);
    });

    it.each(["sem vínculo", "sem leitura"])("acesso perdido (%s): nada sai", async (how) => {
      const { route, calls } = setup({
        memberships: [membership()],
        confirm: (request) =>
          how === "sem vínculo" ? null : { ...confirmed(request), active: false, canRead: false },
      });
      await route(inbound({ text: "desfazer" }));
      await route(inbound({ text: "trocar unidade" }));
      expect(await calls.contexts[0]?.reply("Aviso", "notice")).toBeNull();
      expect(calls.sent).toEqual([]);
      expect(calls.confirmed).toHaveLength(2);
    });

    it("pergunta que muda a cada tentativa para em três e sobe para o job repetir", async () => {
      const { route, calls } = setup({
        memberships: [membership()],
        confirm: (request) => ({
          ...confirmed(request),
          question: { open: false, sent: false, needsWrite: false, applied: false },
        }),
      });
      await route(inbound({ text: "trocar unidade" }));
      await expect(calls.contexts[0]?.reply("Qual o valor?", "question")).rejects.toBeInstanceOf(
        DeliveryChangedError,
      );
      expect(calls.confirmed).toHaveLength(3);
      expect(calls.sent).toEqual([]);
    });
  });

  describe("R18 F2 permissão de IA", () => {
    const image = () =>
      inbound({
        type: "image",
        text: null,
        media: { id: "m", mimeType: "image/jpeg", caption: null, fileName: null },
      });

    it("texto digitado não passa pela conferência de mídia", async () => {
      const { route, calls } = setup({ memberships: [membership()], confirm: () => null });
      await route(inbound());
      expect(await calls.extracted[0]?.aiAllowed()).toBe(true);
      expect(calls.confirmed).toEqual([]);
    });

    it("mídia com escrita permitida segue, com a leitura final por último", async () => {
      const { route, calls } = setup({ memberships: [membership()] });
      await route(image());
      const routed = calls.steps.length;
      expect(await calls.extracted[0]?.aiAllowed()).toBe(true);
      const steps = calls.steps.slice(routed);
      expect(steps.filter((step) => step === "directory.findMemberships")).toHaveLength(1);
      expect(steps.slice(-2)).toEqual([
        "conversation.decideInboundAccount",
        "conversation.confirmDelivery",
      ]);
      expect(calls.confirmed).toHaveLength(1);
      expect(calls.sent).toEqual([]);
    });

    it.each(["somente leitura", "sem vínculo"])(
      "%s: mede o que já foi gasto e avisa uma vez",
      async (how) => {
        const { route, calls } = setup({
          memberships: [membership()],
          confirm: (request) =>
            how === "sem vínculo" ? null : { ...confirmed(request), canWrite: false },
        });
        await route(image());
        const sentWhenMeasured: number[] = [];
        const allowed = await calls.extracted[0]?.aiAllowed(async () => {
          sentWhenMeasured.push(calls.sent.length);
        });
        expect(allowed).toBe(false);
        expect(sentWhenMeasured).toEqual([0]);
        expect(calls.sent.map((sent) => sent.purpose)).toEqual(["notice"]);
      },
    );

    /** Já dentro da guarda, a leitura indicada cai. */
    const failingRead = async (read: string) => {
      const outage = new Error("queda na leitura da autorização");
      let lookupsLeft = Number.POSITIVE_INFINITY;
      const { route, calls } = setup({
        memberships: [membership()],
        onLookup: () => {
          if (lookupsLeft-- === 0) throw outage;
        },
        confirm: () => {
          if (read === "confirmação") throw outage;
          return null;
        },
      });
      await route(image());
      if (read === "conta e vínculo") lookupsLeft = 0;
      if (read === "motivo da recusa") lookupsLeft = 1;
      const [context] = calls.extracted;
      if (!context) throw new Error("a foto não chegou ao tratador");
      return { context, calls, outage };
    };
    const reads = ["conta e vínculo", "confirmação", "motivo da recusa"];

    it.each(
      reads.flatMap((read) => [
        [read, "medição gravada"] as const,
        [read, "medição falha"] as const,
      ]),
    )(
      "R19 R18-05 leitura de %s cai, %s: tenta medir uma vez e sobe o erro original",
      async (read, measurement) => {
        const { context, calls, outage } = await failingRead(read);
        const measurements: string[] = [];
        const guard = context.aiAllowed(async () => {
          measurements.push("início");
          await new Promise((resolve) => setTimeout(resolve, 0));
          measurements.push("fim");
          if (measurement === "medição falha") throw new Error("queda na medição");
        });
        await expect(guard).rejects.toBe(outage);
        expect(measurements).toEqual(["início", "fim"]);
        expect(calls.sent).toEqual([]);
      },
    );

    it("R20 medição síncrona que lança não esconde o erro original da leitura", async () => {
      const { context, calls, outage } = await failingRead("conta e vínculo");
      let measurements = 0;
      // Sem async de propósito: lança antes de devolver a promessa.
      const guard = context.aiAllowed(() => {
        measurements += 1;
        throw new Error("queda síncrona na medição");
      });
      await expect(guard).rejects.toBe(outage);
      expect(measurements).toBe(1);
      expect(calls.sent).toEqual([]);
    });

    it("R19 R18-05 leitura que cai sem uso a medir só sobe o erro original", async () => {
      const { context, calls, outage } = await failingRead("conta e vínculo");
      await expect(context.aiAllowed()).rejects.toBe(outage);
      expect(calls.sent).toEqual([]);
    });

    it.each(["aviso", "medição"])(
      "R19 R18-05 recusa normal em que %s falha não repete a medição",
      async (failure) => {
        const lost = new Error("queda na medição");
        const { route, calls } = setup({
          memberships: [membership()],
          confirm: () => null,
          sendFails: failure === "aviso",
        });
        await route(image());
        let measurements = 0;
        const guard = calls.extracted[0]?.aiAllowed(async () => {
          measurements += 1;
          if (failure === "medição") throw lost;
        });
        if (failure === "aviso")
          await expect(guard).rejects.toMatchObject({ refusal: "InboundBlocked" });
        else await expect(guard).rejects.toBe(lost);
        expect(measurements).toBe(1);
        expect(calls.sent).toEqual([]);
      },
    );
  });

  describe("falhas e privacidade", () => {
    it("falha ao enviar a resposta sobe para o worker retentar", async () => {
      const { route } = setup({ memberships: [membership()], sendFails: true });
      await expect(route(inbound({ text: "ajuda" }))).rejects.toBeInstanceOf(SendFailedError);
    });

    it("o log do roteamento não contém o texto da mensagem nem o telefone", async () => {
      const { route, lines } = setup({ memberships: [membership()] });
      await route(inbound());
      const log = lines.join("");
      expect(log).toContain("mensagem roteada");
      expect(log).not.toContain("Zé do peixe");
      expect(log).not.toContain("551187654321");
      expect(log).not.toContain("5511987654321");
    });
  });
});
