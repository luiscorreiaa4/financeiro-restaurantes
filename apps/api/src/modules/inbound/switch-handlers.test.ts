import {
  accessibleUnitIds,
  availableChoices,
  type ChoiceDraft,
  type ChoiceStore,
  type ClaimedInboundMessage,
  choiceText,
  type OutboundPurpose,
  type PendingQuestionRecord,
  type SenderMembership,
} from "@app/core";
import { describe, expect, it } from "vitest";
import {
  CHOICE_FAILED_TEXT,
  CHOICE_INVALID_TEXT,
  CHOICE_SAVED_TEXT,
  CHOICE_SUPERSEDED_TEXT,
  companySwitchedText,
  onlyOneCompanyText,
  onlyOneUnitText,
  STALE_UNITS_TEXT,
  unitSwitchedInText,
  unitSwitchedText,
} from "./messages";
import type { RouteContext } from "./route-inbound";
import { createPendingAnswerRouter, createSwitchHandlers } from "./switch-handlers";

const TENANT_A = "0190a1b2-0000-7000-8000-00000000000a";
const TENANT_B = "0190a1b2-0000-7000-8000-00000000000b";
const NOW = new Date("2026-11-09T12:00:00Z");

const unit = (id: string, name: string, status: "active" | "inactive" = "active") => ({
  id,
  name,
  aliases: [],
  status,
});

function membership(overrides: Partial<SenderMembership> = {}): SenderMembership {
  return {
    membershipId: "m-a",
    tenantId: TENANT_A,
    tenantName: "Bistrô Centro",
    userId: "user-1",
    userName: "Dono",
    role: "owner",
    status: "active",
    allUnits: true,
    unitIds: [],
    defaultUnitId: null,
    permissions: [],
    panelAccess: true,
    tenantUnitIds: ["uA", "uB"],
    tenantUnits: [unit("uA", "Matriz"), unit("uB", "Praia")],
    preferredAt: null,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    deactivatedAt: null,
    ...overrides,
  };
}

function setup(
  options: {
    sender?: SenderMembership;
    active?: SenderMembership[];
    applies?: boolean;
    /** Quantos envios seguidos falham antes de um funcionar. */
  } = {},
) {
  const sender = options.sender ?? membership();
  const sent: { text: string; purpose: OutboundPurpose }[] = [];
  const opened: Parameters<ChoiceStore["open"]>[0][] = [];
  const applied: Parameters<ChoiceStore["apply"]>[0][] = [];
  const closed: { id: string; status: string }[] = [];
  const choices: ChoiceStore = {
    async open(input) {
      opened.push(input);
      return true;
    },
    async apply(input) {
      applied.push(input);
      return options.applies ?? true;
    },
  };
  const handlers = createSwitchHandlers({
    choices,
    store: {
      async closePendingQuestion(_tenantId, id, status) {
        closed.push({ id, status });
      },
      async closeUnsentQuestion(_tenantId, id) {
        closed.push({ id, status: "cancelled" });
        return true;
      },
      hasOutbound: async () => true,
    },
    clock: { now: () => NOW },
    newId: () => "q-new",
  });
  const context: RouteContext = {
    account: {
      tenantId: sender.tenantId,
      refusal: null,
      canRead: true,
      committed: false,
      noticePending: false,
    },
    refuse: async () => {},
    revalidateRead: async () => true,
    discardUnsentQuestion: async () => {},
    choiceApplied: async () => false,
    noticeDiscarded: async () => {},
    mediaAllowed: async () => true,
    aiAllowed: async () => true,
    async placesNow(target) {
      if (target === "tenant")
        return [...new Map(this.activeMemberships.map((m) => [m.tenantId, m.tenantName]))].map(
          ([id, label]) => ({ id, label }),
        );
      return sender.tenantUnits
        .filter((u) => u.status === "active" && accessibleUnitIds(sender).includes(u.id))
        .map((u) => ({ id: u.id, label: u.name }));
    },
    async replyChoices(_questionId, target, saved, intro) {
      const options = availableChoices(saved, (await this.placesNow(target)) ?? []);
      if (options.length === 0) return false;
      sent.push({ text: `${intro ?? ""}${choiceText(target, options)}`, purpose: "question" });
      return true;
    },
    message: { id: "in-1", type: "text", text: "2" } as ClaimedInboundMessage,
    sender,
    defaultUnitId: null,
    tenantCount: (options.active ?? [sender]).length,
    citedUnitId: null,
    activeMemberships: options.active ?? [sender],
    async conclude(text) {
      await this.reply(text, "notice");
    },
    async reply(text, purpose) {
      sent.push({ text, purpose });
      return "out-1";
    },
    async replyChange(_operation, text) {
      sent.push({ text, purpose: "notice" });
    },
    async ack() {},
  };
  return { handlers, context, sent, opened, applied, closed };
}

const pendingChoice = (draft: ChoiceDraft | unknown, id = "q-1"): PendingQuestionRecord => ({
  delivered: true,
  id,
  kind: "choice",
  inboundMessageId: "in-0",
  draft,
  question: "Qual unidade?",
  expiresAt: new Date("2026-11-10T12:00:00Z"),
});

const UNIT_DRAFT: ChoiceDraft = {
  target: "unit",
  options: [
    { n: 1, id: "uA", label: "Matriz" },
    { n: 2, id: "uB", label: "Praia" },
  ],
};

describe("trocar unidade (RF19)", () => {
  it("com uma só unidade de acesso, avisa e não abre pergunta", async () => {
    const { handlers, context, sent, opened } = setup({
      sender: membership({ allUnits: false, unitIds: ["uA"] }),
    });
    await handlers.switchUnit(context);
    expect(sent).toEqual([{ text: onlyOneUnitText("Matriz"), purpose: "notice" }]);
    expect(opened).toEqual([]);
  });

  it("lista só as unidades de acesso e ativas, numeradas", async () => {
    const { handlers, context, sent, opened } = setup({
      sender: membership({
        tenantUnits: [unit("uA", "Matriz"), unit("uB", "Praia"), unit("uC", "Antiga", "inactive")],
        tenantUnitIds: ["uA", "uB", "uC"],
      }),
    });
    await handlers.switchUnit(context);
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatchObject({
      tenantId: TENANT_A,
      userId: "user-1",
      inboundMessageId: "in-1",
      id: "q-new",
      draft: UNIT_DRAFT,
      expiresAt: new Date("2026-11-10T12:00:00Z"),
    });
    expect(sent[0]).toMatchObject({ purpose: "question" });
    expect(sent[0]?.text).toContain("1. Matriz");
    expect(sent[0]?.text).toContain("2. Praia");
    expect(sent[0]?.text).not.toContain("Antiga");
  });

  it("vínculo restrito não vê unidade fora do acesso", async () => {
    const { handlers, context, opened } = setup({
      sender: membership({
        allUnits: false,
        unitIds: ["uA", "uB"],
        tenantUnits: [unit("uA", "Matriz"), unit("uB", "Praia"), unit("uC", "Cozinha")],
        tenantUnitIds: ["uA", "uB", "uC"],
      }),
    });
    await handlers.switchUnit(context);
    expect(opened[0]?.draft.options.map((o) => o.id)).toEqual(["uA", "uB"]);
  });
});

describe("trocar empresa (RF19)", () => {
  it("com uma só empresa, avisa e não abre pergunta", async () => {
    const { handlers, context, sent, opened } = setup();
    await handlers.switchTenant(context);
    expect(sent).toEqual([{ text: onlyOneCompanyText("Bistrô Centro"), purpose: "notice" }]);
    expect(opened).toEqual([]);
  });

  it("lista as empresas ativas, uma por restaurante, e abre a pergunta no restaurante atual", async () => {
    const other = membership({
      membershipId: "m-b",
      tenantId: TENANT_B,
      tenantName: "Bistrô Praia",
    });
    const duplicate = membership({ membershipId: "m-a2" });
    const { handlers, context, sent, opened } = setup({ active: [membership(), duplicate, other] });
    await handlers.switchTenant(context);
    expect(opened[0]).toMatchObject({
      tenantId: TENANT_A,
      draft: {
        target: "tenant",
        options: [
          { n: 1, id: TENANT_A, label: "Bistrô Centro" },
          { n: 2, id: TENANT_B, label: "Bistrô Praia" },
        ],
      },
    });
    expect(sent[0]?.text).toContain("2. Bistrô Praia");
  });
});

describe("resposta à lista numerada", () => {
  it("o número escolhe a unidade e confirma, sem IA", async () => {
    const { handlers, context, sent, applied, closed } = setup();
    await handlers.answerChoice(context, pendingChoice(UNIT_DRAFT));
    // Quem fecha a pergunta é a entrega do recibo, depois do envio (DE-26).
    expect(closed).toEqual([]);
    expect(applied).toEqual([
      {
        tenantId: TENANT_A,
        userId: "user-1",
        questionId: "q-1",
        target: "unit",
        chosenId: "uB",
        now: NOW,
        receipt: {
          inboundMessageId: "in-1",
          label: "Praia",
          texts: {
            chosen: unitSwitchedText("Praia"),
            scoped: unitSwitchedInText("Praia", "Bistrô Centro"),
            superseded: CHOICE_SUPERSEDED_TEXT,
            saved: CHOICE_SAVED_TEXT,
            fallback: STALE_UNITS_TEXT,
          },
        },
      },
    ]);
    expect(sent).toEqual([{ text: unitSwitchedText("Praia"), purpose: "notice" }]);
  });

  it("o número escolhe a empresa", async () => {
    const draft: ChoiceDraft = {
      target: "tenant",
      options: [
        { n: 1, id: TENANT_A, label: "Bistrô Centro" },
        { n: 2, id: TENANT_B, label: "Bistrô Praia" },
      ],
    };
    const other = membership({
      membershipId: "m-b",
      tenantId: TENANT_B,
      tenantName: "Bistrô Praia",
    });
    const { handlers, context, sent, applied } = setup({ active: [membership(), other] });
    await handlers.answerChoice(context, pendingChoice(draft));
    expect(applied[0]).toMatchObject({ target: "tenant", chosenId: TENANT_B });
    expect(sent[0]?.text).toBe(companySwitchedText("Bistrô Praia"));
  });

  it("lista que a pessoa não tinha recebido ao mandar o número não é aplicada", async () => {
    // Outro consumidor a entregou depois da leitura do roteador: o envio existe, a leitura não.
    const { handlers, context, applied, closed } = setup();
    await handlers.answerChoice(context, { ...pendingChoice(UNIT_DRAFT), delivered: false });
    expect(applied).toEqual([]);
    expect(closed).toEqual([{ id: "q-1", status: "cancelled" }]);
  });

  it.each(["9", "0", "praia", "1 2"])(
    "a resposta %j repete a lista e não grava nada",
    async (answer) => {
      const { handlers, context, sent, applied, closed } = setup();
      await handlers.answerChoice(
        { ...context, message: { ...context.message, text: answer } },
        pendingChoice(UNIT_DRAFT),
      );
      expect(applied).toEqual([]);
      expect(closed).toEqual([]);
      expect(sent[0]?.text).toContain(CHOICE_INVALID_TEXT);
      expect(sent[0]?.text).toContain("1. Matriz");
    },
  );

  it("quando o banco não grava, avisa e deixa a pergunta aberta", async () => {
    const { handlers, context, sent, closed } = setup({ applies: false });
    await handlers.answerChoice(context, pendingChoice(UNIT_DRAFT));
    expect(sent).toEqual([{ text: CHOICE_FAILED_TEXT, purpose: "notice" }]);
    expect(closed).toEqual([]);
  });

  it("rascunho corrompido cancela a pergunta em vez de travar a conversa", async () => {
    const { handlers, context, sent, closed, applied } = setup();
    await handlers.answerChoice(context, pendingChoice({ lixo: true }));
    expect(closed).toEqual([{ id: "q-1", status: "cancelled" }]);
    expect(applied).toEqual([]);
    expect(sent[0]?.text).toBe(CHOICE_FAILED_TEXT);
  });
});

describe("encaminhamento da resposta pendente", () => {
  const route = (
    pending: PendingQuestionRecord | null,
    { sent = false, displaced = "q-1" as string | null } = {},
  ) => {
    const calls: string[] = [];
    const closed: { id: string; status: string }[] = [];
    const router = createPendingAnswerRouter({
      store: {
        async findOpenPendingQuestion() {
          return pending;
        },
        async closePendingQuestion(_tenantId, id, status) {
          closed.push({ id, status });
        },
        async hasOutbound() {
          return sent;
        },
      },
      clock: { now: () => NOW },
      answerChoice: async () => {
        calls.push("choice");
        return undefined;
      },
      fallback: async () => {
        calls.push("clarify");
      },
      extract: async (context) => {
        calls.push("extract");
        expect(context.displacedChoiceId ?? null).toBe(displaced);
      },
    });
    return { router, calls, closed };
  };
  const withMessage = (message: Partial<ClaimedInboundMessage>) => {
    const { context, sent } = setup();
    return { context: { ...context, message: { ...context.message, ...message } }, sent };
  };

  it.each(["2", " 2. ", "9", "0"])(
    "o número %j vai para o tratamento da lista, não para a IA",
    async (text) => {
      const { router, calls } = route(pendingChoice(UNIT_DRAFT));
      await router(withMessage({ text }).context);
      expect(calls).toEqual(["choice"]);
    },
  );

  it.each(["paguei 80 de gás", "praia", "1 2"])(
    "o lançamento novo %j reserva o descarte da lista para a transação da extração (DN-09)",
    async (text) => {
      const { router, calls, closed } = route(pendingChoice(UNIT_DRAFT));
      const { context, sent } = withMessage({ text });
      await router(context);
      expect(closed).toEqual([]);
      expect(sent).toEqual([]);
      expect(calls).toEqual(["extract"]);
    },
  );

  it("lista que saiu depois de a pessoa mandar o número fica, e o texto segue sozinho", async () => {
    const late = { ...pendingChoice(UNIT_DRAFT), delivered: false };
    const { router, calls, closed } = route(late, { sent: true, displaced: null });
    await router(withMessage({ text: "2" }).context);
    expect(calls).toEqual(["extract"]);
    expect(closed).toEqual([]);
  });

  it.each(["audio", "image"] as const)(
    "%s com a lista aberta também aguarda a extração para descartar a lista",
    async (type) => {
      const { router, calls, closed } = route(pendingChoice(UNIT_DRAFT));
      await router(withMessage({ type, text: null }).context);
      expect(closed).toHaveLength(0);
      expect(calls).toEqual(["extract"]);
    },
  );

  it("pergunta de esclarecimento segue o caminho de sempre", async () => {
    const { router, calls, closed } = route({ ...pendingChoice(UNIT_DRAFT), kind: "clarify" });
    await router(setup().context);
    expect(calls).toEqual(["clarify"]);
    expect(closed).toEqual([]);
  });

  it("sem pergunta aberta (expirou no meio), segue o caminho de sempre", async () => {
    const { router, calls } = route(null);
    await router(setup().context);
    expect(calls).toEqual(["clarify"]);
  });
});
